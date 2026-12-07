import { mondayOf } from './dates';

// Розклад, який деканат дає одним тижнем, розмножується на кожен тиждень періоду (скрипт src/cli/import-schedule.ts).
// Чисельник і знаменник тут не розрізняються: кожен тиждень періоду отримує ту саму сітку, що й тиждень-шаблон.

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Дата YYYY-MM-DD як північ UTC або null, якщо рядок не є справжньою датою. */
export function parseIsoDate(s: string): Date | null {
  if (!ISO_DATE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

export interface RepeatOptions {
  /** Будь-яка дата тижня-шаблону. За замовчуванням тиждень найпізнішої пари у файлі. */
  template?: Date;
  /** Перший день періоду, включно. */
  from: Date;
  /** Останній день періоду, включно. */
  until: Date;
}

/**
 * Пари тижня-шаблону, перенесені на кожен тиждень від from до until включно (з тим самим днем тижня).
 * Пари поза тижнем-шаблоном відкидаються. Повертає нові обʼєкти, вхідний масив не змінюється.
 */
export function repeatWeekly<T extends { date: string }>(lessons: T[], opts: RepeatOptions): T[] {
  if (opts.until < opts.from) throw new Error('Кінець періоду раніше за початок');
  const dates = lessons.map((l) => parseIsoDate(l.date)).filter((d): d is Date => d !== null);
  if (dates.length === 0) return [];

  const templateStart = mondayOf(opts.template ?? new Date(Math.max(...dates.map((d) => d.getTime()))));
  const templateEnd = templateStart.getTime() + 7 * DAY_MS;
  const template = lessons.filter((l) => {
    const t = parseIsoDate(l.date)?.getTime();
    return t !== undefined && t >= templateStart.getTime() && t < templateEnd;
  });

  const result: T[] = [];
  for (let week = mondayOf(opts.from).getTime(); week <= opts.until.getTime(); week += 7 * DAY_MS) {
    for (const l of template) {
      const day = week + (parseIsoDate(l.date)!.getTime() - templateStart.getTime());
      if (day >= opts.from.getTime() && day <= opts.until.getTime()) result.push({ ...l, date: iso(new Date(day)) });
    }
  }
  return result;
}
