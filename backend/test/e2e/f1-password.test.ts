import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { prisma } from '../../src/db';
import { adminToken, API, authHeaders, DEVICE, loginRaw, loginToken, postJson, send } from './helpers';

// F1: запасний вхід паролем. Сервер E2E запущено з RATE_LIMIT_PASSWORD_PER_MINUTE з запасом (див. ci.yml): тут багато
// входів з одного IP. Ліміт на IP перевіряє unit app-errors.test.ts, ліміт на акаунт і блокування діють як на проді.
const run = Date.now();
const mail = (name: string) => `f1.pwd.${name}.${run}@lnu.edu.ua`;
type Json = Record<string, unknown>;

const login = (email: string, password: string) => postJson('/auth/password', { email, password, deviceId: DEVICE });
const change = (changeToken: string, newPassword: string) => postJson('/auth/password/change', { changeToken, newPassword, deviceId: DEVICE });

async function createUser(admin: string, name: string): Promise<{ id: string; email: string; temporaryPassword: string }> {
  const res = await send('POST', '/admin/users', admin, { email: mail(name), fullName: `Тест ${name}` });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; email: string; temporaryPassword: string };
}

// Створити користувача і пройти обовʼязкову зміну пароля: повертає пошту й постійний пароль
async function activeUser(admin: string, name: string) {
  const u = await createUser(admin, name);
  const first = (await (await login(u.email, u.temporaryPassword)).json()) as { changeToken: string };
  const password = `нове-гасло-${name}-${run}`;
  expect((await change(first.changeToken, password)).status).toBe(200);
  return { ...u, password };
}

let admin: string;
beforeAll(async () => {
  admin = await adminToken();
});

describe('F1: адмін створює користувача з паролем', () => {
  it('тимчасовий пароль лише у відповіді; повтор 409; чужий домен 400; не адмін 403', async () => {
    const u = await createUser(admin, 'create');
    expect(u.temporaryPassword).toMatch(/^[A-Za-z0-9]{16}$/);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect(row.passwordHash).not.toContain(u.temporaryPassword);
    expect(row.mustChangePassword).toBe(true);
    expect(row.role).toBe('STUDENT');

    expect((await send('POST', '/admin/users', admin, { email: mail('create').toUpperCase() })).status).toBe(409);
    const foreign = await send('POST', '/admin/users', admin, { email: `x.${run}@gmail.com` });
    expect([foreign.status, ((await foreign.json()) as Json).error]).toEqual([400, 'NON_LNU_EMAIL']);
    expect((await send('POST', '/admin/users', admin, { email: 'not-an-email' })).status).toBe(400);

    const student = await loginToken(mail('student-not-admin'));
    expect((await send('POST', '/admin/users', student, { email: mail('by-student') })).status).toBe(403);
    expect((await send('POST', `/admin/users/${u.id}/password`, student)).status).toBe(403);
  });

  it('самореєстрації немає: невідома пошта не створює користувача', async () => {
    const res = await login(mail('nobody'), 'any-password-123');
    expect(res.status).toBe(401);
    expect(await prisma.user.findUnique({ where: { email: mail('nobody') } })).toBeNull();
  });
});

describe('F1: обовʼязкова зміна тимчасового пароля', () => {
  it('тимчасовий пароль дає лише токен зміни; після зміни звичайна сесія, старий пароль і токен більше не діють', async () => {
    const u = await createUser(admin, 'change');
    const first = await login(u.email, u.temporaryPassword);
    expect(first.status).toBe(200);
    const body = (await first.json()) as Json;
    expect(body).toEqual({ passwordChangeRequired: true, changeToken: expect.any(String) });
    // токен зміни не є access-токеном
    expect((await fetch(`${API}/me`, { headers: authHeaders(body.changeToken as string) })).status).toBe(401);

    const token = body.changeToken as string;
    for (const [weak, code] of [
      ['short', 'PASSWORD_TOO_SHORT'],
      [u.email, 'PASSWORD_CONTAINS_EMAIL'],
      ['1234567890', 'PASSWORD_TOO_COMMON'],
      [u.temporaryPassword, 'PASSWORD_UNCHANGED'],
    ]) {
      const r = await change(token, weak);
      expect([r.status, ((await r.json()) as Json).error]).toEqual([400, code]);
    }

    const done = await change(token, 'зелена-ратуша-2026');
    expect(done.status).toBe(200);
    const session = (await done.json()) as { accessToken: string; refreshToken: string; user: Json; needsOnboarding: boolean };
    expect(session.user).toMatchObject({ id: u.id, email: u.email, role: 'STUDENT', groupId: null });
    expect(session.needsOnboarding).toBe(true);
    expect((await fetch(`${API}/me`, { headers: authHeaders(session.accessToken) })).status).toBe(200);
    // ті самі refresh-сесії, що й після Microsoft
    expect((await postJson('/auth/refresh', { refreshToken: session.refreshToken, deviceId: DEVICE })).status).toBe(200);

    const reused = await change(token, 'інше-довге-гасло-1');
    expect([reused.status, ((await reused.json()) as Json).error]).toEqual([401, 'INVALID_CHANGE_TOKEN']);
    expect((await login(u.email, u.temporaryPassword)).status).toBe(401);

    const again = await login(u.email.toUpperCase(), 'зелена-ратуша-2026');
    expect(again.status).toBe(200);
    expect((await again.json()) as Json).toMatchObject({ accessToken: expect.any(String), user: { id: u.id } });
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect([row.mustChangePassword, row.passwordChangedAt]).toEqual([false, expect.any(Date)]);
  });

  it('некоректний токен зміни: 401 INVALID_CHANGE_TOKEN', async () => {
    const r = await change('garbage', 'зелена-ратуша-2026');
    expect([r.status, ((await r.json()) as Json).error]).toEqual([401, 'INVALID_CHANGE_TOKEN']);
  });
});

describe('F1: захист від підбору', () => {
  it('немає користувача і неправильний пароль дають однакову відповідь', async () => {
    const u = await activeUser(admin, 'same-answer');
    const wrong = await login(u.email, 'wrong-password-123');
    const missing = await login(mail('missing'), 'wrong-password-123');
    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(await wrong.json()).toEqual(await missing.json());
  });

  it('після 5 невдач поспіль акаунт заблоковано навіть для правильного пароля; адмін знімає блокування новим паролем', async () => {
    const u = await activeUser(admin, 'lock');
    for (let i = 0; i < 4; i++) expect((await login(u.email, `wrong-${i}-password`)).status).toBe(401);
    const fifth = await login(u.email, 'wrong-5-password');
    expect(fifth.status).toBe(423);
    const body = (await fifth.json()) as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe('ACCOUNT_LOCKED');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await login(u.email, u.password)).status).toBe(423);

    const reset = await send('POST', `/admin/users/${u.id}/password`, admin);
    expect(reset.status).toBe(200);
    const { temporaryPassword } = (await reset.json()) as { temporaryPassword: string };
    expect((await login(u.email, u.password)).status).toBe(401); // старий пароль більше не діє
    const fresh = (await (await login(u.email, temporaryPassword)).json()) as Json;
    expect(fresh.passwordChangeRequired).toBe(true);
  });

  it('пошта без акаунта блокується так само (за відповідями не видно, чи існує акаунт)', async () => {
    const ghost = mail('ghost');
    for (let i = 0; i < 4; i++) expect((await login(ghost, `wrong-${i}-password`)).status).toBe(401);
    expect((await login(ghost, 'wrong-5-password')).status).toBe(423);
  });

  it('ліміт на акаунт: понад 10 спроб за хвилину дають 429 навіть з правильним паролем', async () => {
    const u = await activeUser(admin, 'rate');
    for (let i = 0; i < 9; i++) expect((await login(u.email, u.password)).status).toBe(200); // 10-та була в activeUser
    const limited = await login(u.email, u.password);
    expect(limited.status).toBe(429);
    expect((await limited.json()) as Json).toMatchObject({ error: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) });
  });

  it('без пошти, пароля чи пристрою 400', async () => {
    expect((await postJson('/auth/password', { password: 'x', deviceId: DEVICE })).status).toBe(400);
    expect((await postJson('/auth/password', { email: mail('x'), deviceId: DEVICE })).status).toBe(400);
    expect((await postJson('/auth/password', { email: mail('x'), password: 'x' })).status).toBe(400);
  });
});

describe('F1: пароль і Microsoft це той самий акаунт', () => {
  it('користувач з паролем, що увійшов через Microsoft, лишається тим самим записом', async () => {
    const u = await activeUser(admin, 'sso');
    const sso = (await (await loginRaw(u.email)).json()) as { user: { id: string } };
    expect(sso.user.id).toBe(u.id);
    expect((await login(u.email, u.password)).status).toBe(200);
  });
});

// Audit: запис у логах без пошти й паролів (застосунок у цьому процесі з власним потоком логів, як audit.test.ts)
describe('F1: audit входу паролем', () => {
  type Line = { audit?: Record<string, unknown> };
  const raw: string[] = [];
  const app = buildApp({ logger: { level: 'info', stream: { write: (s: string) => raw.push(s) } } });
  const lines = () => raw.map((s) => JSON.parse(s) as Line).filter((l) => l.audit);
  beforeAll(() => app.ready());
  afterAll(() => app.close());

  it('вхід, невдала спроба, зміна пароля, створення користувача і скидання пароля', async () => {
    const inject = (url: string, payload: Json, token?: string) =>
      app.inject({ method: 'POST', url, payload, headers: token ? authHeaders(token) : {} });
    const created = (await inject('/admin/users', { email: mail('audit') }, admin)).json() as { id: string; temporaryPassword: string };
    await inject('/auth/password', { email: mail('audit'), password: 'wrong-password-1', deviceId: DEVICE });
    const first = (await inject('/auth/password', { email: mail('audit'), password: created.temporaryPassword, deviceId: DEVICE })).json() as {
      changeToken: string;
    };
    await inject('/auth/password/change', { changeToken: first.changeToken, newPassword: 'аудит-гасло-2026', deviceId: DEVICE });
    await inject(`/admin/users/${created.id}/password`, {}, admin);

    const actions = lines().map((l) => l.audit!.action);
    for (const action of ['admin.user.create', 'auth.password.failed', 'auth.password.login', 'auth.password.change', 'admin.user.password.reset']) {
      expect(actions).toContain(action);
    }
    expect(lines().find((l) => l.audit!.action === 'auth.password.failed')!.audit).toMatchObject({ target: created.id, reason: 'invalid' });
    const all = raw.join('\n');
    for (const secret of [mail('audit'), 'wrong-password-1', created.temporaryPassword, 'аудит-гасло-2026', first.changeToken]) {
      expect(all).not.toContain(secret);
    }
  });
});
