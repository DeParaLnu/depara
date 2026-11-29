import { Prisma, Role } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { config } from '../config';
import { prisma } from '../db';
import { audit } from '../lib/audit';
import { csvToLessons } from '../lib/csv';
import { clearFailures, generateTemporaryPassword, hashPassword, normalizeEmail } from '../lib/passwordAuth';
import { ImportError, importSchedule, validateImport } from '../lib/scheduleImport';
import { isSubgroup, isUuid } from '../lib/validation';
import { requireRole } from '../plugins/roles';

const ROLES = Object.values(Role) as string[];
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

// F7: адміністрування (лише ADMIN)
export async function adminRoutes(app: FastifyInstance) {
  app.addContentTypeParser('text/csv', { parseAs: 'string', bodyLimit: MAX_IMPORT_BYTES }, (_req, body, done) =>
    done(null, body),
  );

  // Пошук користувачів за поштою або ім'ям: потрібен, щоб знайти id для призначення ролі
  app.get('/admin/users', { preHandler: requireRole('ADMIN') }, async (req) => {
    const { q } = req.query as { q?: string };
    const users = await prisma.user.findMany({
      where: q
        ? { OR: [{ email: { contains: q, mode: 'insensitive' } }, { fullName: { contains: q, mode: 'insensitive' } }] }
        : {},
      take: 20,
      orderBy: { createdAt: 'desc' },
    });
    return users.map((u) => ({
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      role: u.role,
      groupId: u.groupId,
      hasPassword: u.passwordHash !== null,
      mustChangePassword: u.mustChangePassword,
    }));
  });

  // F1, запасний вхід паролем. Самореєстрації немає: користувача з паролем створює адмін. Тимчасовий пароль генерує
  // сервер і віддає лише в цій відповіді (у базі тільки хеш, у логах нічого); при першому вході його треба змінити.
  app.post('/admin/users', { preHandler: requireRole('ADMIN') }, async (req, reply) => {
    const { email: rawEmail, fullName } = (req.body ?? {}) as { email?: unknown; fullName?: unknown };
    if (typeof rawEmail !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(rawEmail.trim()) || rawEmail.length > 254) {
      return reply.code(400).send({ error: 'INVALID_EMAIL' });
    }
    const email = normalizeEmail(rawEmail);
    // Той самий домен, що й для входу через Microsoft
    if (!email.endsWith(`@${config.allowedEmailDomain}`)) return reply.code(400).send({ error: 'NON_LNU_EMAIL' });
    if (fullName != null && (typeof fullName !== 'string' || fullName.trim().length === 0 || fullName.length > 200)) {
      return reply.code(400).send({ error: 'INVALID_FULL_NAME' });
    }
    if (await prisma.user.findUnique({ where: { email } })) return reply.code(409).send({ error: 'USER_EXISTS' });

    const temporaryPassword = generateTemporaryPassword();
    let user;
    try {
      user = await prisma.user.create({
        data: {
          email,
          fullName: (fullName as string | undefined)?.trim() || email.split('@')[0],
          passwordHash: await hashPassword(temporaryPassword),
          mustChangePassword: true,
        },
      });
    } catch (e) {
      // паралельний запит створив того самого користувача
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return reply.code(409).send({ error: 'USER_EXISTS' });
      throw e;
    }
    audit(req, 'admin.user.create', { target: user.id, role: user.role });
    return reply.code(201).send({ id: user.id, email: user.email, role: user.role, mustChangePassword: true, temporaryPassword });
  });

  // Новий тимчасовий пароль (забув пароль, або користувачу з Microsoft-входом потрібен запасний). Старий пароль перестає
  // діяти одразу, блокування після невдалих спроб знімається.
  app.post('/admin/users/:id/password', { preHandler: requireRole('ADMIN') }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: 'INVALID_ID' });
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) return reply.code(404).send({ error: 'USER_NOT_FOUND' });

    const temporaryPassword = generateTemporaryPassword();
    await prisma.user.update({
      where: { id },
      data: { passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true },
    });
    await clearFailures(target.email);
    audit(req, 'admin.user.password.reset', { target: id });
    return { id, mustChangePassword: true, temporaryPassword };
  });

  app.patch('/admin/users/:id/role', { preHandler: requireRole('ADMIN') }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { role } = (req.body ?? {}) as { role?: unknown };

    if (!isUuid(id)) return reply.code(400).send({ error: 'INVALID_ID' });
    if (typeof role !== 'string' || !ROLES.includes(role)) {
      return reply.code(400).send({ error: 'INVALID_ROLE', allowed: ROLES });
    }
    // Захист від випадкового блокування: адмін не може змінити роль собі
    if (id === req.currentUser!.id) return reply.code(400).send({ error: 'CANNOT_CHANGE_OWN_ROLE' });

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) return reply.code(404).send({ error: 'USER_NOT_FOUND' });

    const user = await prisma.user.update({ where: { id }, data: { role: role as Role } });
    audit(req, 'user.role.change', { target: id, from: target.role, to: user.role });
    return { id: user.id, email: user.email, role: user.role };
  });

  // Призначити групу (і підгрупу) користувачу: так само, як PATCH /me, але для іншої людини.
  // Без підгрупи ставиться 0 (бачити всі), бо підгрупа старої групи для нової не має сенсу.
  app.patch('/admin/users/:id/group', { preHandler: requireRole('ADMIN') }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { groupId, subgroup } = (req.body ?? {}) as { groupId?: unknown; subgroup?: unknown };

    if (!isUuid(id)) return reply.code(400).send({ error: 'INVALID_ID' });
    if (!groupId) return reply.code(400).send({ error: 'GROUP_REQUIRED' });
    if (!isUuid(groupId)) return reply.code(400).send({ error: 'INVALID_GROUP_ID' });
    if (subgroup !== undefined && !isSubgroup(subgroup)) return reply.code(400).send({ error: 'INVALID_SUBGROUP' });

    if (!(await prisma.user.findUnique({ where: { id } }))) return reply.code(404).send({ error: 'USER_NOT_FOUND' });
    if (!(await prisma.studyGroup.findUnique({ where: { id: groupId } }))) {
      return reply.code(404).send({ error: 'GROUP_NOT_FOUND' });
    }

    const user = await prisma.user.update({ where: { id }, data: { groupId, subgroup: subgroup ?? 0 } });
    return { id: user.id, email: user.email, groupId: user.groupId, subgroup: user.subgroup };
  });

  // Імпорт розкладу: JSON (Content-Type: application/json) або CSV (text/csv)
  app.post(
    '/admin/schedule/import',
    {
      preHandler: requireRole('ADMIN'),
      bodyLimit: MAX_IMPORT_BYTES,
      // Імпорт важкий (одна довга транзакція), тож окремий, нижчий ліміт на адміна
      config: { rateLimit: { max: config.rateLimitImportPerMinute, timeWindow: '1 minute', groupId: 'import' } },
    },
    async (req, reply) => {
      let payload: unknown = req.body;
      if (req.headers['content-type']?.startsWith('text/csv')) {
        const { lessons, errors } = csvToLessons(String(req.body ?? ''));
        if (errors.length > 0) return reply.code(422).send({ error: 'INVALID_IMPORT', details: errors });
        payload = { lessons };
      }

      const checked = validateImport(payload);
      if (!checked.ok) return reply.code(422).send({ error: 'INVALID_IMPORT', details: checked.errors });

      try {
        const result = await importSchedule(prisma, checked.data);
        audit(req, 'schedule.import', {
          format: req.headers['content-type']?.startsWith('text/csv') ? 'csv' : 'json',
          imported: result.imported,
          groups: result.groupIds.length,
          warnings: result.warnings.length,
        });
        return { imported: result.imported, groups: result.groupIds.length, warnings: result.warnings };
      } catch (e) {
        if (e instanceof ImportError) return reply.code(422).send({ error: 'INVALID_IMPORT', details: e.errors });
        throw e;
      }
    },
  );
}
