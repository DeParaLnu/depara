// F8: заміну скасували, а сповіщення про неї вже лежить у шторці. Бекенд шле тихий data-пуш
// `{ type: "substitution-cancelled", substitutionId, lessonId, date }`, і застосунок прибирає сповіщення з тим самим
// substitutionId. Тут лише логіка без нативних модулів: expo-notifications передається параметром (так її видно в тестах).
import type { WeekSchedule } from '../../api';
import { fromIsoDate, mondayOf, toIsoDate } from '../../lib/date';

export const CANCELLED_TYPE = 'substitution-cancelled';

/** Те, що потрібно від expo-notifications: показані сповіщення і прибирання одного з них. */
export interface PresentedNotificationsApi {
  getPresentedNotificationsAsync: () => Promise<{ request: { identifier: string; content: { data?: unknown } } }[]>;
  dismissNotificationAsync: (identifier: string) => Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const parseJson = (s: unknown): unknown => {
  if (typeof s !== 'string') return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/**
 * Data пушу з того, що приходить у фонову задачу expo-notifications або в content.data сповіщення. Обидві платформи
 * кладуть наш data як JSON-рядок у `dataString` (Android бере його з поля `body` повідомлення FCM, iOS з `body` APNs),
 * у content.data він уже розібраний.
 */
export function pushData(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.type === 'string') return payload;
  for (const candidate of [payload.dataString, payload.body, payload.data]) {
    const value = isRecord(candidate) ? candidate : parseJson(candidate);
    if (isRecord(value)) {
      const nested = pushData(value);
      if (nested) return nested;
    }
  }
  return null;
}

/** substitutionId із тихого пушу про скасування заміни або null для всього іншого. */
export function parseCancelledPush(payload: unknown): string | null {
  const data = pushData(payload);
  if (data?.type !== CANCELLED_TYPE) return null;
  return typeof data.substitutionId === 'string' && data.substitutionId ? data.substitutionId : null;
}

type ShownSubstitution = { identifier: string; substitutionId: string; lessonId: string; date: string };

/** Показані зараз сповіщення про заміни (пуші `type: "substitution"`), без нагадувань і чужих сповіщень. */
export function shownSubstitutions(presented: Awaited<ReturnType<PresentedNotificationsApi['getPresentedNotificationsAsync']>>): ShownSubstitution[] {
  return presented.flatMap((n) => {
    const data = pushData(n.request.content.data);
    if (data?.type !== 'substitution') return [];
    const { substitutionId, lessonId, date } = data;
    if (typeof substitutionId !== 'string' || typeof lessonId !== 'string' || typeof date !== 'string') return [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    return [{ identifier: n.request.identifier, substitutionId, lessonId, date }];
  });
}

/** Прибрати показані сповіщення про цю заміну. Повертає, скільки прибрано. Не кидає помилок. */
export async function dismissSubstitution(substitutionId: string, notifications: PresentedNotificationsApi): Promise<number> {
  try {
    const targets = shownSubstitutions(await notifications.getPresentedNotificationsAsync()).filter(
      (n) => n.substitutionId === substitutionId,
    );
    await Promise.all(targets.map((n) => notifications.dismissNotificationAsync(n.identifier)));
    return targets.length;
  } catch {
    return 0;
  }
}

/**
 * Запасний шлях, коли тихий пуш не дійшов (iOS обмежує фонові пуші, Android у Doze, застосунок примусово зупинено):
 * сповіщення про заміну, якої вже немає в розкладі (пару повернуто, або на ній уже інша заміна), прибирається.
 * Тиждень, який не вдалося завантажити (офлайн), нічого не прибирає. Повертає, скільки прибрано.
 */
export async function dismissStaleSubstitutions(
  notifications: PresentedNotificationsApi,
  loadWeek: (date: string) => Promise<WeekSchedule>,
): Promise<number> {
  let shown: ShownSubstitution[];
  try {
    shown = shownSubstitutions(await notifications.getPresentedNotificationsAsync());
  } catch {
    return 0;
  }
  if (shown.length === 0) return 0;

  // Один запит на тиждень, навіть якщо сповіщень про цей тиждень кілька
  const weeks = new Map<string, Promise<WeekSchedule | null>>();
  const week = (date: string) => {
    const monday = toIsoDate(mondayOf(fromIsoDate(date)));
    if (!weeks.has(monday)) weeks.set(monday, loadWeek(monday).catch(() => null));
    return weeks.get(monday)!;
  };

  let dismissed = 0;
  for (const n of shown) {
    const schedule = await week(n.date);
    if (!schedule) continue;
    const lesson = schedule.lessons.find((l) => l.id === n.lessonId);
    if (lesson?.substitution?.id === n.substitutionId) continue;
    try {
      await notifications.dismissNotificationAsync(n.identifier);
      dismissed += 1;
    } catch {
      // сповіщення могли прибрати саме зараз: не страшно
    }
  }
  return dismissed;
}
