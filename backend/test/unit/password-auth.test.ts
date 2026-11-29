import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  accountRateLimited,
  checkPasswordPolicy,
  clearFailures,
  generateTemporaryPassword,
  hashPassword,
  lockedFor,
  PASSWORD_MAX,
  PASSWORD_MIN,
  registerFailure,
  verifyPassword,
} from '../../src/lib/passwordAuth';
import { passwordVersion, signAccessToken, signPasswordChangeToken, verifyAccessToken, verifyPasswordChangeToken } from '../../src/lib/tokens';
import { redis } from '../../src/redis';

afterAll(() => redis.disconnect());

const email = () => `unit.${randomUUID()}@lnu.edu.ua`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('хешування пароля', () => {
  it('argon2id з параметрами OWASP, сіль щоразу нова, перевірка розрізняє паролі', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct');
    expect(await verifyPassword(a, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(a, 'correct horse batterY')).toBe(false);
  });

  it('користувач без пароля і зіпсований хеш дають false, а не помилку', async () => {
    expect(await verifyPassword(null, 'anything-at-all')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'anything-at-all')).toBe(false);
  });

  it('немає пароля перевіряється не швидше за неправильний пароль (без підказки, чи є акаунт)', async () => {
    const real = await hashPassword('some long password');
    await verifyPassword(null, 'warm-up-dummy'); // перший виклик рахує хеш-заглушку
    const time = async (h: string | null) => {
      const t = performance.now();
      for (let i = 0; i < 5; i++) await verifyPassword(h, 'wrong password here');
      return performance.now() - t;
    };
    const missing = await time(null);
    const wrong = await time(real);
    expect(missing).toBeGreaterThan(wrong * 0.5);
  });
});

describe('політика пароля', () => {
  const mail = 'ivan.franko@lnu.edu.ua';
  it.each([
    [undefined, 'PASSWORD_REQUIRED'],
    ['', 'PASSWORD_REQUIRED'],
    ['short1', 'PASSWORD_TOO_SHORT'],
    ['x'.repeat(PASSWORD_MAX + 1), 'PASSWORD_TOO_LONG'],
    ['ivan.franko@lnu.edu.ua', 'PASSWORD_CONTAINS_EMAIL'],
    ['IVAN.FRANKO@LNU.EDU.UA', 'PASSWORD_CONTAINS_EMAIL'],
    ['my-ivan.franko-2026', 'PASSWORD_CONTAINS_EMAIL'],
    ['1234567890', 'PASSWORD_TOO_COMMON'],
    ['Qwerty1234', 'PASSWORD_TOO_COMMON'],
    ['aaaaaaaaaaaa', 'PASSWORD_TOO_COMMON'],
    ['ababababab', 'PASSWORD_TOO_COMMON'],
  ])('%s → %s', (password, code) => {
    expect(checkPasswordPolicy(password, mail)).toBe(code);
  });

  it('нормальний пароль проходить, мінімум рівно PASSWORD_MIN символів', () => {
    expect(checkPasswordPolicy('лев-на-ратуші', mail)).toBeNull();
    expect(checkPasswordPolicy('k'.repeat(PASSWORD_MIN - 3) + 'x7z', mail)).toBeNull();
  });

  it('тимчасовий пароль: 16 символів без схожих літер і сам проходить політику', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = generateTemporaryPassword();
      expect(p).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{16}$/);
      expect(checkPasswordPolicy(p, mail)).toBeNull();
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});

describe('блокування після невдалих спроб', () => {
  const opts = { maxFailures: 3, windowSeconds: 60, lockSeconds: 1 };

  it('третя невдача поспіль блокує, блокування спливає саме', async () => {
    const e = email();
    expect(await registerFailure(e, opts)).toEqual({ locked: false, retryAfterSeconds: 0 });
    expect(await registerFailure(e, opts)).toEqual({ locked: false, retryAfterSeconds: 0 });
    expect(await lockedFor(e)).toBe(0);
    expect(await registerFailure(e, opts)).toEqual({ locked: true, retryAfterSeconds: 1 });
    expect(await lockedFor(e)).toBeGreaterThan(0);
    await sleep(2100);
    expect(await lockedFor(e)).toBe(0);
    // після блокування лічильник почався знову
    expect((await registerFailure(e, opts)).locked).toBe(false);
  });

  it('успішний вхід скидає лічильник; пошта рахується без урахування регістру; акаунти незалежні', async () => {
    const e = email();
    await registerFailure(e, opts);
    await registerFailure(e.toUpperCase(), opts);
    await clearFailures(e);
    expect((await registerFailure(e, opts)).locked).toBe(false);
    expect((await registerFailure(e, opts)).locked).toBe(false);
    expect((await registerFailure(email(), opts)).locked).toBe(false);
  });

  it('ключі в Redis не містять пошти', async () => {
    const e = email();
    await registerFailure(e, opts);
    const keys = await redis.keys('pwd:*');
    expect(keys.some((k) => k.includes(e) || k.includes(e.split('@')[0]))).toBe(false);
  });
});

describe('ліміт спроб на акаунт', () => {
  it('понад ліміт за хвилину: скільки чекати; інший акаунт не зачеплено', async () => {
    const e = email();
    expect(await accountRateLimited(e, 2)).toBe(0);
    expect(await accountRateLimited(e, 2)).toBe(0);
    const wait = await accountRateLimited(e, 2);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    expect(await accountRateLimited(email(), 2)).toBe(0);
  });
});

describe('токен зміни пароля', () => {
  it('привʼязаний до хешу пароля і не працює як access', async () => {
    const userId = randomUUID();
    const hash = await hashPassword('temporary-pass-1');
    const token = signPasswordChangeToken(userId, hash);
    expect(verifyPasswordChangeToken(token)).toEqual({ userId, pwv: passwordVersion(hash) });
    expect(verifyAccessToken(token)).toEqual({ ok: false, error: 'UNAUTHORIZED' });
    expect(verifyPasswordChangeToken(signAccessToken(userId))).toBeNull();
    expect(verifyPasswordChangeToken('garbage')).toBeNull();
    expect(passwordVersion(await hashPassword('temporary-pass-1'))).not.toBe(passwordVersion(hash));
  });
});
