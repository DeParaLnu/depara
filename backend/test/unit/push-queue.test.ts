import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { redis } from '../../src/redis';
import type { SendResult } from '../../src/lib/push/expo';
import {
  cancelSubstitutionPush,
  enqueueSubstitutionPush,
  processJob,
  queueKeys,
  removePendingPushes,
  SENT_TTL_SECONDS,
  type PushDeps,
  type PushJob,
} from '../../src/lib/push/queue';
import type { SubstitutionRef } from '../../src/lib/push/substitutionPush';

// Справжній Redis, але власні ключі: у `test:e2e` поруч працює воркер сервера зі звичайними push:*
const keys = queueKeys(`test:push:${randomUUID()}:`);
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const result = (over: Partial<SendResult> = {}): SendResult => ({ sent: [], invalid: [], retry: [], failed: [], errors: [], ...over });
const refOf = (substitutionId: string): SubstitutionRef => ({ substitutionId, lessonId: randomUUID(), date: '2026-11-30' });
const job = (over: Partial<PushJob>): string => JSON.stringify({ id: randomUUID(), attempt: 0, ...over });
const queued = async () => (await redis.lrange(keys.queue, 0, -1)).map((raw) => JSON.parse(raw) as PushJob);
const delayed = async () => (await redis.zrange(keys.delayed, 0, '-1')).map((raw) => JSON.parse(raw) as PushJob);

function deps(over: Partial<PushDeps> = {}): PushDeps {
  return {
    deliver: vi.fn(async (id: string) => ({ ...result(), ref: refOf(id) })),
    deliverCancelled: vi.fn(async () => result()),
    exists: vi.fn(async () => true),
    keys,
    ...over,
  };
}

afterEach(async () => {
  const leftovers = await redis.keys(`${keys.queue.slice(0, -'queue'.length)}*`);
  if (leftovers.length > 0) await redis.del(...leftovers);
});
afterAll(() => redis.disconnect());

describe('removePendingPushes', () => {
  it('прибирає з черги й відкладених повторів лише пуші цієї заміни', async () => {
    const mine = randomUUID();
    const other = randomUUID();
    await enqueueSubstitutionPush(mine, keys);
    await enqueueSubstitutionPush(other, keys);
    await redis.lpush(keys.queue, job({ substitutionId: mine })); // задача старого формату без kind
    await redis.zadd(keys.delayed, Date.now() + 60_000, job({ kind: 'substitution', substitutionId: mine, attempt: 1, tokens: ['t1'] }));
    await redis.zadd(keys.delayed, Date.now() + 60_000, job({ kind: 'substitution', substitutionId: other, attempt: 1 }));
    // тихий пуш про скасування цієї ж заміни не чіпаємо: його й треба доставити
    await redis.lpush(keys.queue, job({ kind: 'cancelled', substitutionId: mine, tokens: ['t2'], ref: refOf(mine) }));

    expect(await removePendingPushes(mine, keys)).toBe(3);
    expect((await queued()).map((j) => [j.kind, j.substitutionId])).toEqual([['cancelled', mine], ['substitution', other]]);
    expect((await delayed()).map((j) => j.substitutionId)).toEqual([other]);
  });

  it('порожня черга і зіпсовані задачі не ламають прибирання', async () => {
    expect(await removePendingPushes(randomUUID(), keys)).toBe(0);
    await redis.lpush(keys.queue, '{broken');
    expect(await removePendingPushes(randomUUID(), keys)).toBe(0);
    expect(await redis.llen(keys.queue)).toBe(1);
  });
});

describe('cancelSubstitutionPush', () => {
  it('пуш ще не пішов: задача прибирається, тихого пушу немає', async () => {
    const id = randomUUID();
    await enqueueSubstitutionPush(id, keys);
    expect(await cancelSubstitutionPush(refOf(id), keys)).toEqual({ removed: 1, notified: 0 });
    expect(await queued()).toEqual([]);
  });

  it('пуш уже пішов: тихий пуш ставиться саме тим пристроям, і лише один раз', async () => {
    const id = randomUUID();
    const ref = refOf(id);
    await redis.sadd(keys.sent(id), 'tok-a', 'tok-b');
    expect(await cancelSubstitutionPush(ref, keys)).toEqual({ removed: 0, notified: 2 });
    const [cancel] = await queued();
    expect(cancel).toMatchObject({ kind: 'cancelled', substitutionId: id, attempt: 0, ref });
    expect(cancel.tokens?.sort()).toEqual(['tok-a', 'tok-b']);
    expect(await redis.exists(keys.sent(id))).toBe(0);
    // повторний виклик (DELETE і воркер у гонці) другого тихого пушу не ставить
    expect(await cancelSubstitutionPush(ref, keys)).toEqual({ removed: 0, notified: 0 });
    expect(await redis.llen(keys.queue)).toBe(1);
  });
});

describe('processJob: заміна ще існує?', () => {
  it('після відправки памʼятає, кому пішов пуш, і повторює невдалі токени', async () => {
    const id = randomUUID();
    const d = deps({ deliver: vi.fn(async () => ({ ...result({ sent: ['tok-a'], retry: ['tok-b'] }), ref: refOf(id) })) });
    await processJob(job({ kind: 'substitution', substitutionId: id }), log, d);

    expect(d.exists).toHaveBeenCalledWith(id);
    expect(await redis.smembers(keys.sent(id))).toEqual(['tok-a']);
    const ttl = await redis.ttl(keys.sent(id));
    expect(ttl).toBeGreaterThan(SENT_TTL_SECONDS - 60);
    expect((await delayed()).map((j) => [j.kind, j.attempt, j.tokens])).toEqual([['substitution', 1, ['tok-b']]]);
  });

  it('заміну скасували, поки пуш відправлявся: тихий пуш тим, кому встиг піти, і без повторів', async () => {
    const id = randomUUID();
    const ref = refOf(id);
    await enqueueSubstitutionPush(id, keys); // ще одна задача тієї ж заміни, яка вже не потрібна
    const d = deps({
      deliver: vi.fn(async () => ({ ...result({ sent: ['tok-a'], retry: ['tok-b'] }), ref })),
      exists: vi.fn(async () => false),
    });
    await processJob(job({ kind: 'substitution', substitutionId: id }), log, d);

    expect(await delayed()).toEqual([]);
    const jobs = await queued();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: 'cancelled', substitutionId: id, tokens: ['tok-a'], ref });
    expect(await redis.exists(keys.sent(id))).toBe(0);
  });

  it('заміни вже немає до відправки: нічого не пішло, нічого не ставиться', async () => {
    const id = randomUUID();
    const d = deps({ deliver: vi.fn(async () => null), exists: vi.fn(async () => false) });
    await processJob(job({ kind: 'substitution', substitutionId: id }), log, d);
    expect(d.exists).not.toHaveBeenCalled();
    expect(await queued()).toEqual([]);
    expect(await redis.exists(keys.sent(id))).toBe(0);
  });

  it('тихий пуш відправляється тим токенам, що в задачі, і повторюється як тихий', async () => {
    const id = randomUUID();
    const ref = refOf(id);
    const d = deps({ deliverCancelled: vi.fn(async () => result({ sent: ['tok-a'], retry: ['tok-b'] })) });
    await processJob(job({ kind: 'cancelled', substitutionId: id, tokens: ['tok-a', 'tok-b'], ref }), log, d);

    expect(d.deliverCancelled).toHaveBeenCalledWith(ref, ['tok-a', 'tok-b']);
    expect(d.deliver).not.toHaveBeenCalled();
    expect((await delayed()).map((j) => [j.kind, j.attempt, j.tokens, j.ref])).toEqual([['cancelled', 1, ['tok-b'], ref]]);
  });
});
