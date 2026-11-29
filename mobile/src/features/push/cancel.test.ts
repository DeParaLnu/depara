import { describe, expect, it, vi } from 'vitest';
import type { Lesson, WeekSchedule } from '../../api';
import { dismissStaleSubstitutions, dismissSubstitution, parseCancelledPush, pushData, shownSubstitutions, type PresentedNotificationsApi } from './cancel';

const cancelled = { type: 'substitution-cancelled', substitutionId: 's1', lessonId: 'l1', date: '2026-11-06' };
const shown = (identifier: string, data: unknown) => ({ request: { identifier, content: { data } } });
const subPush = (identifier: string, substitutionId: string, lessonId: string, date = '2026-11-06') =>
  shown(identifier, { type: 'substitution', substitutionId, lessonId, date });

function tray(items: ReturnType<typeof shown>[]): PresentedNotificationsApi & { dismissed: string[] } {
  const dismissed: string[] = [];
  return {
    dismissed,
    getPresentedNotificationsAsync: vi.fn(async () => items.filter((n) => !dismissed.includes(n.request.identifier))),
    dismissNotificationAsync: vi.fn(async (id: string) => void dismissed.push(id)),
  };
}

const lesson = (id: string, substitutionId: string | null): Lesson =>
  ({ id, substitution: substitutionId ? { id: substitutionId } : null }) as unknown as Lesson;
const week = (lessons: Lesson[]): WeekSchedule => ({ weekStart: '2026-11-02', published: true, lessons });

describe('parseCancelledPush', () => {
  it('бере substitutionId з content.data і з фонової задачі обох платформ', () => {
    expect(parseCancelledPush(cancelled)).toBe('s1');
    // фонова задача: Android і iOS кладуть наш data JSON-рядком у dataString
    expect(parseCancelledPush({ dataString: JSON.stringify(cancelled), experienceId: '@x/y' })).toBe('s1');
    // запасні форми: body рядком (сирий FCM) і обʼєктом (сирий APNs)
    expect(parseCancelledPush({ body: JSON.stringify(cancelled) })).toBe('s1');
    expect(parseCancelledPush({ body: cancelled, aps: { 'content-available': 1 } })).toBe('s1');
  });

  it('звичайний пуш, нагадування, сміття і неповні дані дають null', () => {
    expect(parseCancelledPush({ ...cancelled, type: 'substitution' })).toBeNull();
    expect(parseCancelledPush({ type: 'reminder' })).toBeNull();
    expect(parseCancelledPush({ ...cancelled, substitutionId: '' })).toBeNull();
    expect(parseCancelledPush({ dataString: '{broken' })).toBeNull();
    for (const bad of [null, undefined, 'text', 42, []]) expect(parseCancelledPush(bad)).toBeNull();
  });

  it('pushData не зациклюється на вкладених обʼєктах без type', () => {
    expect(pushData({ data: { data: { body: '{}' } } })).toBeNull();
  });
});

describe('shownSubstitutions', () => {
  it('лише пуші про заміни з повними даними', () => {
    const items = [
      subPush('a', 's1', 'l1'),
      shown('reminder', { type: 'reminder', lessonId: 'l1' }),
      shown('no-data', undefined),
      shown('bad-date', { type: 'substitution', substitutionId: 's2', lessonId: 'l2', date: '06.11.2026' }),
    ];
    expect(shownSubstitutions(items)).toEqual([{ identifier: 'a', substitutionId: 's1', lessonId: 'l1', date: '2026-11-06' }]);
  });
});

describe('dismissSubstitution', () => {
  it('прибирає лише сповіщення з тим самим substitutionId', async () => {
    const t = tray([subPush('a', 's1', 'l1'), subPush('b', 's2', 'l2'), subPush('c', 's1', 'l1'), shown('r', { type: 'reminder' })]);
    expect(await dismissSubstitution('s1', t)).toBe(2);
    expect(t.dismissed).toEqual(['a', 'c']);
  });

  it('нічого не показано: нічого не прибирає; збій нативного модуля не кидає помилку', async () => {
    expect(await dismissSubstitution('s1', tray([]))).toBe(0);
    const broken = tray([subPush('a', 's1', 'l1')]);
    broken.getPresentedNotificationsAsync = vi.fn(async () => {
      throw new Error('native');
    });
    expect(await dismissSubstitution('s1', broken)).toBe(0);
  });
});

describe('dismissStaleSubstitutions', () => {
  it('прибирає сповіщення про заміни, яких уже немає в розкладі, і лишає актуальні', async () => {
    const t = tray([
      subPush('kept', 's1', 'l1'),
      subPush('removed', 's2', 'l2'), // заміну скасовано: пара без заміни
      subPush('replaced', 's3', 'l3'), // на парі вже інша заміна
      subPush('gone', 's4', 'l4'), // пари в тижні немає
    ]);
    const loadWeek = vi.fn(async () => week([lesson('l1', 's1'), lesson('l2', null), lesson('l3', 's9')]));
    expect(await dismissStaleSubstitutions(t, loadWeek)).toBe(3);
    expect(t.dismissed).toEqual(['removed', 'replaced', 'gone']);
    // усі чотири в одному тижні: один запит, за понеділком
    expect(loadWeek).toHaveBeenCalledTimes(1);
    expect(loadWeek).toHaveBeenCalledWith('2026-11-02');
  });

  it('тиждень не завантажився (офлайн): нічого не прибирає', async () => {
    const t = tray([subPush('a', 's1', 'l1', '2026-11-06'), subPush('b', 's2', 'l2', '2026-11-13')]);
    const loadWeek = vi.fn(async (monday: string) => {
      if (monday === '2026-11-02') throw new Error('NETWORK_ERROR');
      return week([lesson('l2', null)]);
    });
    expect(await dismissStaleSubstitutions(t, loadWeek)).toBe(1);
    expect(t.dismissed).toEqual(['b']);
  });

  it('без показаних сповіщень про заміни розклад не запитується', async () => {
    const loadWeek = vi.fn();
    expect(await dismissStaleSubstitutions(tray([shown('r', { type: 'reminder' })]), loadWeek)).toBe(0);
    expect(loadWeek).not.toHaveBeenCalled();
  });
});
