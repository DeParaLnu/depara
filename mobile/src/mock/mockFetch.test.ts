import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeekSchedule } from '../api';
import { mockFetch } from './mockFetch';

// Мок-бекенд MOCK=1 для F6: заміна створюється, видна в розкладі і скасовується
const auth = { headers: { Authorization: 'Bearer mock-access' } };
const call = async (path: string, init: RequestInit = {}) => {
  const p = mockFetch(path, { ...auth, ...init });
  await vi.runAllTimersAsync();
  const res = await p;
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const week = async () => (await call('/schedule/week?date=2026-11-04')).body as WeekSchedule;

beforeEach(async () => {
  vi.useFakeTimers();
  await call('/auth/microsoft', { method: 'POST', body: '{}' });
  await call('/me', { method: 'PATCH', body: JSON.stringify({ groupId: 'mock-g-test-31', subgroup: 0 }) });
});

describe('мок: аудиторії', () => {
  it('кожна аудиторія у фікстурах розкладу є в довіднику', async () => {
    const { MOCK_LESSONS } = await import('./fixtures');
    const { lessons } = await week();
    expect(lessons.filter((l) => l.room).length).toBe(MOCK_LESSONS.filter((l) => l.room).length);
    for (const l of lessons.filter((x) => x.room)) expect(l.room!.label).toBe(`${l.room!.number}/${l.room!.building.code}`);
  });

  it('пошук приймає № і формат «номер/корпус», як бекенд', async () => {
    const labels = async (q: string) =>
      ((await call(`/classrooms?q=${encodeURIComponent(q)}`)).body as { label: string }[]).map((r) => r.label);
    expect(await labels('№9')).toEqual(['N9/Б']);
    expect(await labels('218/т')).toEqual(['218/Т']);
  });
});

describe('мок: заміни (F6)', () => {
  it('скасування пари видно в розкладі, повторна заміна дає 409, після DELETE пара звичайна', async () => {
    const lesson = (await week()).lessons.find((l) => !l.substitution)!;

    const created = await call('/substitutions', {
      method: 'POST',
      body: JSON.stringify({ lessonId: lesson.id, kind: 'CANCELLED', comment: 'Хворіє' }),
    });
    expect(created.status).toBe(201);
    const after = (await week()).lessons.find((l) => l.id === lesson.id)!;
    expect(after.substitution).toMatchObject({ kind: 'CANCELLED', comment: 'Хворіє' });

    const again = await call('/substitutions', { method: 'POST', body: JSON.stringify({ lessonId: lesson.id, kind: 'CANCELLED' }) });
    expect(again).toMatchObject({ status: 409, body: { error: 'SUBSTITUTION_EXISTS' } });

    expect((await call(`/substitutions/${after.substitution!.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await week()).lessons.find((l) => l.id === lesson.id)!.substitution).toBeNull();
  });

  it('інший викладач і аудиторія беруться з довідників мока', async () => {
    const lesson = (await week()).lessons.find((l) => !l.substitution)!;
    const teachers = (await call('/teachers?q=бойко')).body as { id: string; fullName: string }[];
    expect(teachers.map((t) => t.fullName)).toEqual(['Бойко Ярослав Васильович']);

    await call('/substitutions', {
      method: 'POST',
      body: JSON.stringify({ lessonId: lesson.id, kind: 'REPLACED', newTeacherId: teachers[0].id }),
    });
    expect((await week()).lessons.find((l) => l.id === lesson.id)!.substitution).toMatchObject({
      kind: 'REPLACED',
      newTeacher: 'Бойко Ярослав Васильович',
    });
  });

  it('заміну з фікстур можна скасувати', async () => {
    const withSub = (await week()).lessons.find((l) => l.substitution)!;
    expect((await call(`/substitutions/${withSub.substitution!.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await week()).lessons.find((l) => l.id === withSub.id)!.substitution).toBeNull();
  });

  it('невідома пара дає 404, обовʼязкові поля перевіряються', async () => {
    expect((await call('/substitutions', { method: 'POST', body: JSON.stringify({ lessonId: 'x', kind: 'CANCELLED' }) })).status).toBe(404);
    const lesson = (await week()).lessons.find((l) => !l.substitution)!;
    const res = await call('/substitutions', { method: 'POST', body: JSON.stringify({ lessonId: lesson.id, kind: 'ROOM_CHANGED' }) });
    expect(res).toMatchObject({ status: 400, body: { error: 'NEW_CLASSROOM_REQUIRED' } });
  });

  it('налаштування змінюються без групи, токен пристрою приймається (F8, F9)', async () => {
    const before = await call('/me');
    const patch = await call('/me', { method: 'PATCH', body: JSON.stringify({ notifySubstitutions: false }) });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({ notifySubstitutions: false, groupId: before.body.groupId });
    expect((await call('/me')).body.notifySubstitutions).toBe(false);
    await call('/me', { method: 'PATCH', body: JSON.stringify({ notifySubstitutions: true }) });

    const token = JSON.stringify({ token: 'ExponentPushToken[abc]' });
    expect((await call('/me/push-token', { method: 'POST', body: token })).status).toBe(204);
    expect((await call('/me/push-token', { method: 'DELETE', body: token })).status).toBe(204);
  });
});

describe('мок: вхід паролем (F1)', () => {
  const post = (path: string, body: unknown) => call(path, { method: 'POST', body: JSON.stringify(body) });
  const device = { deviceId: 'mock-device' };

  it('тимчасовий пароль веде на зміну, після зміни сесія; звичайний пароль входить одразу', async () => {
    const first = await post('/auth/password', { email: 'a@lnu.edu.ua', password: 'mock-temporary', ...device });
    expect(first).toEqual({ status: 200, body: { passwordChangeRequired: true, changeToken: 'mock-change' } });
    expect((await post('/auth/password/change', { changeToken: 'mock-change', newPassword: 'short', ...device })).body).toEqual({
      error: 'PASSWORD_TOO_SHORT',
    });
    expect((await post('/auth/password/change', { changeToken: 'mock-change', newPassword: 'mock-temporary', ...device })).body).toEqual({
      error: 'PASSWORD_UNCHANGED',
    });
    const done = await post('/auth/password/change', { changeToken: 'mock-change', newPassword: 'новий-пароль-1', ...device });
    expect(done.body).toMatchObject({ accessToken: 'mock-access', needsOnboarding: true });
    expect((await post('/auth/password', { email: 'a@lnu.edu.ua', password: 'будь-який-пароль', ...device })).status).toBe(200);
  });

  it('помилки: неправильні дані, чужий домен, блокування, поганий токен зміни', async () => {
    expect((await post('/auth/password', { email: 'a@lnu.edu.ua', password: 'wrong-password', ...device })).body).toEqual({
      error: 'INVALID_CREDENTIALS',
    });
    expect((await post('/auth/password', { email: 'a@gmail.com', password: 'будь-який-пароль', ...device })).status).toBe(401);
    expect(await post('/auth/password', { email: 'a@lnu.edu.ua', password: 'locked-account', ...device })).toEqual({
      status: 423,
      body: { error: 'ACCOUNT_LOCKED', retryAfterSeconds: 840 },
    });
    expect((await post('/auth/password/change', { changeToken: 'nope', newPassword: 'новий-пароль-1', ...device })).status).toBe(401);
  });
});
