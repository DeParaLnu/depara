import { createHash, randomInt, randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { config } from '../config';
import { redis } from '../redis';

// F1, запасний вхід паролем (поки університет не відкрив SSO). Самореєстрації немає: пароль (тимчасовий) задає адмін,
// а користувач мусить змінити його при першому вході.
//
// Хеш: argon2id через @node-rs/argon2 (готові бінарники для linux x64/arm64, glibc і musl, без компіляції й install-скриптів,
// тож ставиться в node:22-bookworm-slim без build-essential). Параметри: мінімум OWASP для argon2id (19 МіБ, 2 проходи, 1 потік).
const ARGON2 = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128; // довший пароль лише навантажує сервер хешуванням

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const hashPassword = (password: string): Promise<string> => hash(password, ARGON2);

// Хеш-заглушка: «немає такого користувача» перевіряється стільки ж часу, скільки «неправильний пароль»
let dummyHash: Promise<string> | null = null;

/** true, якщо пароль підходить. Для користувача без пароля (hash = null) теж витрачає час на перевірку. */
export async function verifyPassword(passwordHash: string | null, password: string): Promise<boolean> {
  if (!passwordHash) {
    dummyHash ??= hashPassword(randomUUID());
    await verify(await dummyHash, password).catch(() => false);
    return false;
  }
  try {
    return await verify(passwordHash, password);
  } catch {
    return false; // зіпсований хеш у базі не має валити вхід 500-ю
  }
}

// Найпоширеніші паролі, які не рятує довжина. Короткий список: головний захист це довжина, ліміт і блокування
const COMMON = new Set([
  '1234567890', '0987654321', '1111111111', '0000000000', '1234512345', 'qwertyuiop', 'password12', 'password123',
  'passw0rd123', 'qwerty1234', 'qwerty12345', '1q2w3e4r5t', 'zaq12wsx34', 'iloveyou12', 'abcdefghij', 'lnu.edu.ua',
  'lnu12345678', 'lviv123456', 'ukraine123', 'parol12345', 'student123', 'depara1234',
]);

/** Перевірка нового пароля. Повертає код помилки для клієнта або null. */
export function checkPasswordPolicy(password: unknown, email: string): string | null {
  if (typeof password !== 'string' || password.length === 0) return 'PASSWORD_REQUIRED';
  if (password.length < PASSWORD_MIN) return 'PASSWORD_TOO_SHORT';
  if (password.length > PASSWORD_MAX) return 'PASSWORD_TOO_LONG';
  const lower = password.toLowerCase();
  const local = normalizeEmail(email).split('@')[0];
  if (lower === normalizeEmail(email) || (local.length >= 3 && lower.includes(local))) return 'PASSWORD_CONTAINS_EMAIL';
  if (COMMON.has(lower) || new Set(lower).size <= 2) return 'PASSWORD_TOO_COMMON';
  return null;
}

// Без схожих символів (0/O, 1/l/I): тимчасовий пароль адмін передає студенту вголос чи на папірці
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Випадковий тимчасовий пароль: 16 символів, близько 92 біт ентропії. */
export function generateTemporaryPassword(): string {
  return Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}

// Ліміт і блокування в Redis за хешем пошти: пошти в ключах немає, а «чужа» адреса (якої немає в базі) блокується так
// само, як справжня. Інакше за різницею відповідей можна було б дізнатися, чи є такий акаунт.
const accountId = (email: string) => createHash('sha256').update(normalizeEmail(email)).digest('hex');
const failKey = (email: string) => `pwd:fail:${accountId(email)}`;
const lockKey = (email: string) => `pwd:lock:${accountId(email)}`;
const rateKey = (email: string) => `pwd:rate:${accountId(email)}`;

export interface LockoutOptions {
  maxFailures: number; // скільки невдалих спроб поспіль до блокування
  windowSeconds: number; // за який час рахуються спроби
  lockSeconds: number; // на скільки блокується
}
const lockoutDefaults = (): LockoutOptions => ({
  maxFailures: config.passwordMaxFailures,
  windowSeconds: config.passwordFailureWindowSeconds,
  lockSeconds: config.passwordLockSeconds,
});

/** Скільки секунд ще діє блокування цього акаунта (0 = не заблокований). */
export async function lockedFor(email: string): Promise<number> {
  const ttl = await redis.ttl(lockKey(email));
  return ttl > 0 ? ttl : 0;
}

// Атомарно: +1 невдала спроба; на maxFailures акаунт блокується, а лічильник обнуляється
const FAIL_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
if n >= tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`;

/** Записати невдалу спробу. locked = ця спроба заблокувала акаунт. */
export async function registerFailure(email: string, opts: LockoutOptions = lockoutDefaults()): Promise<{ locked: boolean; retryAfterSeconds: number }> {
  const locked =
    (await redis.eval(FAIL_SCRIPT, 2, failKey(email), lockKey(email), opts.windowSeconds, opts.maxFailures, opts.lockSeconds)) === 1;
  return { locked, retryAfterSeconds: locked ? opts.lockSeconds : 0 };
}

/** Успішний вхід (або адмін видав новий пароль): лічильник і блокування скидаються. */
export async function clearFailures(email: string): Promise<void> {
  await redis.del(failKey(email), lockKey(email));
}

/** Ліміт спроб на акаунт за хвилину, незалежно від IP. Повертає, через скільки секунд можна знову (0 = можна). */
export async function accountRateLimited(email: string, perMinute = config.rateLimitPasswordAccountPerMinute): Promise<number> {
  const key = rateKey(email);
  const [[, count], [, ttl]] = (await redis.multi().incr(key).expire(key, 60, 'NX').ttl(key).exec()) as [[null, number], [null, number], [null, number]];
  return count > perMinute ? Math.max(ttl, 1) : 0;
}
