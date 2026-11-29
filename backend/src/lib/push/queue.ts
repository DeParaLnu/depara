import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config';
import { prisma } from '../../db';
import { redis } from '../../redis';
import type { SendResult } from './expo';
import { deliverCancelledPush, deliverSubstitutionPush, type SubstitutionRef } from './substitutionPush';

// Невелика черга пушів у Redis (на проді з appendonly, тож переживає перезапуск). Розрахована на один екземпляр
// бекенду: задача на час обробки лежить у PROCESSING, а при старті все звідти повертається в чергу.
// Повтори з паузою лежать у DELAYED (sorted set, оцінка це час, коли повторити).
// Кому пуш про заміну вже пішов, лежить у SENT(substitutionId): після скасування заміни саме цим пристроям іде тихий
// пуш, за яким застосунок прибирає показане сповіщення.
export interface QueueKeys {
  queue: string;
  processing: string;
  delayed: string;
  sent: (substitutionId: string) => string;
}
// Тести беруть власний префікс, щоб не ділити чергу з воркером запущеного поруч сервера
export const queueKeys = (prefix = 'push:'): QueueKeys => ({
  queue: `${prefix}queue`,
  processing: `${prefix}processing`,
  delayed: `${prefix}delayed`,
  sent: (id) => `${prefix}sent:${id}`,
});
export const KEYS = queueKeys();
export const QUEUE = KEYS.queue;
export const PROCESSING = KEYS.processing;
export const DELAYED = KEYS.delayed;
export const MAX_ATTEMPTS = 4; // перша спроба і три повтори: 30 с, 1 хв, 2 хв
// Скільки памʼятати, кому пішов пуш. Сповіщення про заміну старше місяця навряд чи ще лежить у шторці
export const SENT_TTL_SECONDS = 30 * 24 * 60 * 60;
const POLL_MS = 1000;
const BATCH = 20;

export interface PushJob {
  id: string;
  /** substitution: звичайний пуш про заміну (задачі зі старих версій без поля теж); cancelled: тихий пуш про скасування */
  kind?: 'substitution' | 'cancelled';
  substitutionId: string;
  attempt: number;
  tokens?: string[]; // повтор лише для токенів, яким не вдалося відправити; для cancelled це всі отримувачі
  ref?: SubstitutionRef; // для cancelled: заміни в базі вже немає, тож пара береться звідси
}

export interface PushDeps {
  deliver: typeof deliverSubstitutionPush;
  deliverCancelled: typeof deliverCancelledPush;
  /** Чи заміна ще є в базі: перевіряється після відправки (гонка «скасували, поки задача в обробці») */
  exists: (substitutionId: string) => Promise<boolean>;
  keys: QueueKeys;
}

export const defaultDeps: PushDeps = {
  deliver: deliverSubstitutionPush,
  deliverCancelled: deliverCancelledPush,
  exists: async (id) => (await prisma.substitution.count({ where: { id } })) > 0,
  keys: KEYS,
};

export async function enqueueSubstitutionPush(substitutionId: string, keys: QueueKeys = KEYS): Promise<void> {
  const job: PushJob = { id: randomUUID(), kind: 'substitution', substitutionId, attempt: 0 };
  await redis.lpush(keys.queue, JSON.stringify(job));
}

const parse = (raw: string): PushJob | null => {
  try {
    return JSON.parse(raw) as PushJob;
  } catch {
    return null;
  }
};
const isPendingPushFor = (raw: string, substitutionId: string) => {
  const job = parse(raw);
  return job !== null && (job.kind ?? 'substitution') === 'substitution' && job.substitutionId === substitutionId;
};

/**
 * Прибрати з черги й відкладених повторів пуші про цю заміну, які ще не пішли. Задача, яку воркер уже взяв в обробку
 * (PROCESSING), тут не видаляється: воркер сам побачить, що заміни немає (до відправки або одразу після неї).
 * Повертає кількість прибраних задач.
 */
export async function removePendingPushes(substitutionId: string, keys: QueueKeys = KEYS): Promise<number> {
  let removed = 0;
  for (const raw of await redis.lrange(keys.queue, 0, -1)) {
    if (isPendingPushFor(raw, substitutionId)) removed += await redis.lrem(keys.queue, 0, raw);
  }
  for (const raw of await redis.zrange(keys.delayed, 0, '-1')) {
    if (isPendingPushFor(raw, substitutionId)) removed += await redis.zrem(keys.delayed, raw);
  }
  return removed;
}

async function recordSent(substitutionId: string, tokens: string[], keys: QueueKeys): Promise<void> {
  if (tokens.length === 0) return;
  const key = keys.sent(substitutionId);
  await redis.multi().sadd(key, ...tokens).expire(key, SENT_TTL_SECONDS).exec();
}

// Забрати список отримувачів одним атомарним кроком: і маршрут DELETE, і воркер (гонка) можуть прийти по нього
// одночасно, але тихий пуш кожному пристрою поставить лише той, хто забрав список першим.
async function takeSent(substitutionId: string, keys: QueueKeys): Promise<string[]> {
  const key = keys.sent(substitutionId);
  const res = await redis.multi().smembers(key).del(key).exec();
  const members = res?.[0]?.[1];
  return Array.isArray(members) ? (members as string[]) : [];
}

/**
 * Заміну скасовано: пуші, які ще не пішли, прибираються з черги, а пристроям, які вже отримали пуш, ставиться тихий
 * data-пуш `substitution-cancelled`. Повертає, скільки задач прибрано і скільки пристроїв отримає тихий пуш.
 */
export async function cancelSubstitutionPush(
  ref: SubstitutionRef,
  keys: QueueKeys = KEYS,
): Promise<{ removed: number; notified: number }> {
  const removed = await removePendingPushes(ref.substitutionId, keys);
  const tokens = await takeSent(ref.substitutionId, keys);
  if (tokens.length > 0) {
    const job: PushJob = { id: randomUUID(), kind: 'cancelled', substitutionId: ref.substitutionId, attempt: 0, tokens, ref };
    await redis.lpush(keys.queue, JSON.stringify(job));
  }
  return { removed, notified: tokens.length };
}

async function scheduleRetry(job: PushJob, tokens: string[] | undefined, log: FastifyBaseLogger, keys: QueueKeys): Promise<void> {
  const attempt = job.attempt + 1;
  if (attempt >= MAX_ATTEMPTS) {
    log.warn({ substitutionId: job.substitutionId, kind: job.kind, tokens: tokens?.length }, 'пуш не відправлено: вичерпано спроби');
    return;
  }
  // tokens: undefined (повтор цілком) у JSON не потрапляє
  const next: PushJob = { ...job, id: randomUUID(), attempt, tokens };
  await redis.zadd(keys.delayed, Date.now() + config.pushRetryDelayMs * 2 ** job.attempt, JSON.stringify(next));
}

function logResult(job: PushJob, result: SendResult, log: FastifyBaseLogger) {
  if (result.errors.length > 0) {
    log.warn({ substitutionId: job.substitutionId, kind: job.kind, errors: result.errors.slice(0, 5) }, 'помилки відправки пушу');
  }
  log.info(
    {
      substitutionId: job.substitutionId,
      kind: job.kind ?? 'substitution',
      sent: result.sent.length,
      invalid: result.invalid.length,
      retry: result.retry.length,
      failed: result.failed.length,
    },
    job.kind === 'cancelled' ? 'тихий пуш про скасування заміни' : 'пуш про заміну',
  );
}

export async function processJob(raw: string, log: FastifyBaseLogger, deps: PushDeps = defaultDeps): Promise<void> {
  const job = parse(raw);
  if (!job) {
    log.error('зіпсована задача в черзі пушів, пропущено');
    return;
  }
  const { keys } = deps;
  try {
    if (job.kind === 'cancelled') {
      if (!job.ref || !job.tokens?.length) return;
      const result = await deps.deliverCancelled(job.ref, job.tokens);
      logResult(job, result, log);
      if (result.retry.length > 0) await scheduleRetry(job, result.retry, log, keys);
      return;
    }

    const result = await deps.deliver(job.substitutionId, job.tokens);
    if (!result) return; // заміну скасували раніше, ніж черга дійшла до пушу: нічого не пішло
    logResult(job, result, log);
    await recordSent(job.substitutionId, result.sent, keys);
    // Заміну могли скасувати, поки пуш відправлявся: DELETE тоді вже не побачив цих отримувачів, тож тихий пуш
    // ставимо звідси. Повтори не потрібні: показувати скасовану заміну нікому не треба.
    if (!(await deps.exists(job.substitutionId))) {
      const { notified } = await cancelSubstitutionPush(result.ref, keys);
      if (notified > 0) log.info({ substitutionId: job.substitutionId, notified }, 'заміну скасовано під час відправки пушу');
      return;
    }
    if (result.retry.length > 0) await scheduleRetry(job, result.retry, log, keys);
  } catch (err) {
    // база чи мережа впали посеред обробки: повторюємо задачу цілком
    log.warn({ err, substitutionId: job.substitutionId, kind: job.kind }, 'пуш: збій, повторимо');
    await scheduleRetry(job, job.tokens, log, keys);
  }
}

// Повтори, час яких настав, повертаються в чергу
async function promoteDue(keys: QueueKeys): Promise<void> {
  const due = await redis.zrangebyscore(keys.delayed, 0, Date.now(), 'LIMIT', 0, BATCH);
  for (const raw of due) {
    if ((await redis.zrem(keys.delayed, raw)) === 1) await redis.lpush(keys.queue, raw);
  }
}

export function startPushWorker(log: FastifyBaseLogger, deps: PushDeps = defaultDeps): { stop: () => Promise<void> } {
  const { keys } = deps;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  let lastError = 0;

  const tick = async () => {
    try {
      await promoteDue(keys);
      for (let i = 0; i < BATCH && !stopped; i++) {
        const raw = await redis.lmove(keys.queue, keys.processing, 'RIGHT', 'LEFT');
        if (!raw) break;
        await processJob(raw, log, deps);
        await redis.lrem(keys.processing, 1, raw);
      }
    } catch (err) {
      // Redis недоступний: пробуємо далі, у журнал не частіше ніж раз на хвилину
      if (Date.now() - lastError > 60_000) {
        lastError = Date.now();
        log.warn({ err }, 'черга пушів недоступна');
      }
    }
  };
  const loop = () => {
    if (stopped) return;
    running = tick().finally(() => {
      if (!stopped) timer = setTimeout(loop, POLL_MS);
    });
  };

  // Задачі, які оброблялись під час минулої зупинки, повертаються в чергу (можливий повторний пуш, але не втрачений)
  const recover = async () => {
    try {
      while (await redis.lmove(keys.processing, keys.queue, 'LEFT', 'RIGHT'));
    } catch (err) {
      log.warn({ err }, 'черга пушів: не вдалося повернути незавершені задачі');
    }
  };
  running = recover().then(loop);

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
