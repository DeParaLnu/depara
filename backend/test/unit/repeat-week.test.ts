import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseIsoDate, repeatWeekly } from '../../src/lib/repeatWeek';
import { validateImport } from '../../src/lib/scheduleImport';

const d = (s: string) => parseIsoDate(s)!;

describe('parseIsoDate', () => {
  it('приймає справжню дату і відхиляє решту', () => {
    expect(parseIsoDate('2026-12-07')?.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(parseIsoDate('2026-02-30')).toBeNull();
    expect(parseIsoDate('7.12.2026')).toBeNull();
    expect(parseIsoDate('2026-12-07T10:00')).toBeNull();
  });
});

describe('repeatWeekly', () => {
  const lessons = [
    { date: '2026-10-09', pair: 1 }, // пʼятниця попереднього тижня: не входить у шаблон
    { date: '2026-10-12', pair: 2 }, // понеділок
    { date: '2026-10-14', pair: 3 }, // середа
    { date: '2026-10-16', pair: 4 }, // пʼятниця
  ];

  it('за замовчуванням бере тиждень найпізнішої пари і кладе той самий день тижня', () => {
    const r = repeatWeekly(lessons, { from: d('2026-12-07'), until: d('2026-12-20') });
    expect(r.map((l) => `${l.date}#${l.pair}`)).toEqual([
      '2026-12-07#2', '2026-12-09#3', '2026-12-11#4',
      '2026-12-14#2', '2026-12-16#3', '2026-12-18#4',
    ]);
  });

  it('обрізає перший і останній тиждень межами періоду', () => {
    const r = repeatWeekly(lessons, { from: d('2026-12-09'), until: d('2026-12-14') });
    expect(r.map((l) => l.date)).toEqual(['2026-12-09', '2026-12-11', '2026-12-14']);
  });

  it('шаблон можна задати явно', () => {
    const r = repeatWeekly(lessons, { template: d('2026-10-09'), from: d('2026-12-07'), until: d('2026-12-13') });
    expect(r).toEqual([{ date: '2026-12-11', pair: 1 }]);
  });

  it('не змінює вхідний масив', () => {
    const copy = structuredClone(lessons);
    repeatWeekly(lessons, { from: d('2026-12-07'), until: d('2026-12-13') });
    expect(lessons).toEqual(copy);
  });

  it('відмовляє, якщо кінець раніше за початок', () => {
    expect(() => repeatWeekly(lessons, { from: d('2026-12-14'), until: d('2026-12-07') })).toThrow();
  });

  it('seed ТЕСТ-31 до кінця семестру проходить валідацію імпорту без дублів', () => {
    const seed = JSON.parse(readFileSync(new URL('../../prisma/seed/schedule.seed.json', import.meta.url), 'utf8'));
    const repeated = repeatWeekly(seed.lessons, { from: d('2026-12-07'), until: d('2026-12-26') });
    expect(repeated).toHaveLength(20 * 3); // 20 пар тижня 12-16.10, три тижні
    expect(validateImport({ ...seed, lessons: repeated }).ok).toBe(true);
  });
});
