import { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { config } from '../config';
import { authRateLimit, passwordRateLimit } from '../plugins/rateLimit';
import { prisma } from '../db';
import { audit } from '../lib/audit';
import { checkIdentity, verifyIdToken } from '../lib/microsoft';
import {
  accountRateLimited,
  checkPasswordPolicy,
  clearFailures,
  hashPassword,
  lockedFor,
  normalizeEmail,
  PASSWORD_MAX,
  registerFailure,
  verifyPassword,
} from '../lib/passwordAuth';
import {
  issueRefreshToken,
  passwordVersion,
  revokeRefreshToken,
  rotateRefreshToken,
  signAccessToken,
  signPasswordChangeToken,
  verifyPasswordChangeToken,
} from '../lib/tokens';

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

async function startSession(userId: string, deviceId: string) {
  return {
    accessToken: signAccessToken(userId),
    refreshToken: await issueRefreshToken(userId, deviceId),
  };
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

function publicUser(u: { id: string; email: string; role: string; groupId: string | null }) {
  return { id: u.id, email: u.email, role: u.role, groupId: u.groupId };
}

// Відмова з часом до наступної спроби: і в тілі (як у загального 429), і в заголовку Retry-After
const retryLater = (reply: FastifyReply, status: number, error: string, retryAfterSeconds: number) =>
  reply.code(status).header('retry-after', String(retryAfterSeconds)).send({ error, retryAfterSeconds });

// F1: вхід через Microsoft Entra, запасний вхід паролем, оновлення і вихід
export async function authRoutes(app: FastifyInstance, opts: { authPerMinute?: number; passwordPerMinute?: number } = {}) {
  const limited = { config: { rateLimit: authRateLimit(opts.authPerMinute ?? config.rateLimitAuthPerMinute) } };
  const passwordLimited = { config: { rateLimit: passwordRateLimit(opts.passwordPerMinute ?? config.rateLimitPasswordPerMinute) } };

  app.post('/auth/microsoft', limited, async (req, reply: FastifyReply) => {
    const { idToken, deviceId } = (req.body ?? {}) as { idToken?: unknown; deviceId?: unknown };
    if (!isNonEmptyString(idToken)) return reply.code(400).send({ error: 'ID_TOKEN_REQUIRED' });
    if (!isNonEmptyString(deviceId)) return reply.code(400).send({ error: 'DEVICE_ID_REQUIRED' });
    if (!config.fakeAuth && !(config.microsoftClientId && config.microsoftTenantId)) {
      return reply.code(503).send({ error: 'AUTH_NOT_CONFIGURED' });
    }

    let identity;
    try {
      identity = await verifyIdToken(idToken);
    } catch {
      return reply.code(401).send({ error: 'INVALID_TOKEN' });
    }

    const denied = checkIdentity(identity);
    if (denied) return reply.code(403).send({ error: denied });

    // Пошти зі змінної ADMIN_EMAILS отримують роль ADMIN (так з'являється перший адмін)
    const isBootstrapAdmin = config.adminEmails.includes(identity.email);
    const adminRole = isBootstrapAdmin ? { role: 'ADMIN' as const } : {};
    // Основний ключ: oid (після зміни пошти/UPN в Entra акаунт лишається тим самим). Пошта лише знаходить
    // запис, який ще не прив'язаний до жодного oid (перший вхід після міграції). Запис, уже прив'язаний
    // до іншого oid, за поштою не перепризначаємо: claim email в Entra змінний, і інакше чужий акаунт
    // з тією самою поштою отримав би роль, групу й сесію попереднього власника.
    const byOid = await prisma.user.findUnique({ where: { microsoftOid: identity.oid } });
    const byEmail = byOid ? null : await prisma.user.findUnique({ where: { email: identity.email } });
    // (той самий oid тут можливий, якщо паралельний запит власника встиг прив'язати запис між двома пошуками)
    if (byEmail?.microsoftOid && byEmail.microsoftOid !== identity.oid) {
      return reply.code(409).send({ error: 'ACCOUNT_CONFLICT' });
    }

    let user;
    try {
      if (byOid) {
        user = await prisma.user.update({ where: { id: byOid.id }, data: { email: identity.email, ...adminRole } });
      } else if (byEmail) {
        // Прив'язуємо лише вільний запис і робимо це одним умовним UPDATE: якщо між перевіркою й записом
        // його встиг зайняти інший oid (два одночасні перші входи), цей вхід отримує 409. Якщо ж запис
        // зайняв той самий oid (подвійний тап, повтор запиту клієнта), це той самий власник: успіх.
        const claimed = await prisma.user.updateMany({
          where: { id: byEmail.id, microsoftOid: null },
          data: { microsoftOid: identity.oid, ...adminRole },
        });
        user = await prisma.user.findUniqueOrThrow({ where: { id: byEmail.id } });
        if (claimed.count === 0 && user.microsoftOid !== identity.oid) {
          return reply.code(409).send({ error: 'ACCOUNT_CONFLICT' });
        }
      } else {
        try {
          user = await prisma.user.create({
            data: {
              email: identity.email,
              microsoftOid: identity.oid,
              fullName: identity.name ?? identity.email.split('@')[0],
              role: isBootstrapAdmin ? 'ADMIN' : 'STUDENT',
            },
          });
        } catch (e) {
          // Паралельний перший вхід того самого oid (подвійний тап, повтор) уже створив запис: це той самий
          // власник, беремо його. Якщо запису з цим oid нема, пошту зайняв хтось інший: далі це 409.
          if (!isUniqueViolation(e)) throw e;
          const winner = await prisma.user.findUnique({ where: { microsoftOid: identity.oid } });
          if (!winner) throw e;
          user = winner;
        }
      }
    } catch (e) {
      // Нова пошта вже належить іншому запису: не вгадуємо, хто з них хто
      if (isUniqueViolation(e)) return reply.code(409).send({ error: 'ACCOUNT_CONFLICT' });
      throw e;
    }

    // Найчутливіша зміна ролі відбувається без адміна, тому її обовʼязково пишемо в audit.
    // Попередня роль це роль знайденого запису; для нового користувача її немає.
    const previousRole = (byOid ?? byEmail)?.role ?? null;
    if (isBootstrapAdmin && previousRole !== 'ADMIN') {
      audit(req, 'user.role.bootstrap', { actor: 'ADMIN_EMAILS', target: user.id, from: previousRole, to: 'ADMIN' });
    }

    return {
      ...(await startSession(user.id, deviceId)),
      user: publicUser(user),
      needsOnboarding: user.groupId === null,
    };
  });

  // Запасний вхід паролем (поки немає SSO). Самореєстрації немає: пароль задає адмін (POST /admin/users,
  // POST /admin/users/:id/password) або скрипт src/cli/set-password.ts. «Немає користувача», «немає пароля» і
  // «неправильний пароль» дають одну відповідь 401 INVALID_CREDENTIALS за той самий час.
  app.post('/auth/password', passwordLimited, async (req, reply) => {
    if (!config.passwordLoginEnabled) return reply.code(503).send({ error: 'PASSWORD_LOGIN_DISABLED' });
    const { email: rawEmail, password, deviceId } = (req.body ?? {}) as { email?: unknown; password?: unknown; deviceId?: unknown };
    if (!isNonEmptyString(rawEmail) || rawEmail.length > 254 || !isNonEmptyString(password)) {
      return reply.code(400).send({ error: 'CREDENTIALS_REQUIRED' });
    }
    if (!isNonEmptyString(deviceId)) return reply.code(400).send({ error: 'DEVICE_ID_REQUIRED' });
    const email = normalizeEmail(rawEmail);

    const wait = await accountRateLimited(email);
    if (wait > 0) return retryLater(reply, 429, 'RATE_LIMITED', wait);
    const locked = await lockedFor(email);
    if (locked > 0) {
      audit(req, 'auth.password.failed', { reason: 'locked' }, 'warn');
      return retryLater(reply, 423, 'ACCOUNT_LOCKED', locked);
    }

    const found = await prisma.user.findUnique({ where: { email } });
    // Задовгий пароль не хешуємо (навантаження), але відповідаємо так само, як на неправильний
    const ok = password.length <= PASSWORD_MAX && (await verifyPassword(found?.passwordHash ?? null, password));
    if (!ok || !found?.passwordHash) {
      const failure = await registerFailure(email);
      // target лише якщо такий користувач є; пошти в записі немає
      audit(req, 'auth.password.failed', { target: found?.id ?? null, reason: 'invalid', locked: failure.locked }, 'warn');
      if (failure.locked) return retryLater(reply, 423, 'ACCOUNT_LOCKED', failure.retryAfterSeconds);
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
    }
    await clearFailures(email);

    // Ролі як і при вході через Microsoft: пошти з ADMIN_EMAILS отримують ADMIN (так зʼявляється перший адмін)
    let user = found;
    if (config.adminEmails.includes(email) && user.role !== 'ADMIN') {
      user = await prisma.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } });
      audit(req, 'user.role.bootstrap', { actor: 'ADMIN_EMAILS', target: user.id, from: found.role, to: 'ADMIN' });
    }

    if (user.mustChangePassword) {
      audit(req, 'auth.password.login', { target: user.id, passwordChangeRequired: true });
      return { passwordChangeRequired: true, changeToken: signPasswordChangeToken(user.id, user.passwordHash!) };
    }
    audit(req, 'auth.password.login', { target: user.id });
    return {
      ...(await startSession(user.id, deviceId)),
      user: publicUser(user),
      needsOnboarding: user.groupId === null,
    };
  });

  // Обовʼязкова зміна тимчасового пароля. Токен одноразовий (привʼязаний до хешу тимчасового пароля), після зміни
  // видається звичайна сесія, як після входу.
  app.post('/auth/password/change', passwordLimited, async (req, reply) => {
    if (!config.passwordLoginEnabled) return reply.code(503).send({ error: 'PASSWORD_LOGIN_DISABLED' });
    const { changeToken, newPassword, deviceId } = (req.body ?? {}) as { changeToken?: unknown; newPassword?: unknown; deviceId?: unknown };
    if (!isNonEmptyString(deviceId)) return reply.code(400).send({ error: 'DEVICE_ID_REQUIRED' });
    const claims = isNonEmptyString(changeToken) ? verifyPasswordChangeToken(changeToken) : null;
    if (!claims) return reply.code(401).send({ error: 'INVALID_CHANGE_TOKEN' });

    const user = await prisma.user.findUnique({ where: { id: claims.userId } });
    if (!user?.passwordHash || !user.mustChangePassword || passwordVersion(user.passwordHash) !== claims.pwv) {
      return reply.code(401).send({ error: 'INVALID_CHANGE_TOKEN' });
    }
    const weak = checkPasswordPolicy(newPassword, user.email);
    if (weak) return reply.code(400).send({ error: weak });
    if (await verifyPassword(user.passwordHash, newPassword as string)) return reply.code(400).send({ error: 'PASSWORD_UNCHANGED' });

    // Умовне оновлення: два одночасні запити з тим самим токеном не змінять пароль двічі
    const changed = await prisma.user.updateMany({
      where: { id: user.id, passwordHash: user.passwordHash },
      data: { passwordHash: await hashPassword(newPassword as string), mustChangePassword: false, passwordChangedAt: new Date() },
    });
    if (changed.count === 0) return reply.code(401).send({ error: 'INVALID_CHANGE_TOKEN' });
    audit(req, 'auth.password.change', { target: user.id, reason: 'temporary' });
    return {
      ...(await startSession(user.id, deviceId)),
      user: publicUser(user),
      needsOnboarding: user.groupId === null,
    };
  });

  app.post('/auth/refresh', limited, async (req, reply) => {
    const { refreshToken, deviceId } = (req.body ?? {}) as {
      refreshToken?: unknown;
      deviceId?: unknown;
    };
    if (!isNonEmptyString(refreshToken) || !isNonEmptyString(deviceId)) {
      return reply.code(400).send({ error: 'REFRESH_TOKEN_AND_DEVICE_REQUIRED' });
    }
    const session = await rotateRefreshToken(refreshToken, deviceId);
    if (!session) return reply.code(401).send({ error: 'INVALID_REFRESH_TOKEN' });

    const user = await prisma.user.findUnique({ where: { id: session.userId } });
    if (!user) {
      await revokeRefreshToken(session.refreshToken);
      return reply.code(401).send({ error: 'INVALID_REFRESH_TOKEN' });
    }

    return { accessToken: signAccessToken(user.id), refreshToken: session.refreshToken };
  });

  app.post('/auth/logout', limited, async (req, reply) => {
    const { refreshToken } = (req.body ?? {}) as { refreshToken?: unknown };
    if (isNonEmptyString(refreshToken)) await revokeRefreshToken(refreshToken);
    return reply.code(204).send();
  });
}
