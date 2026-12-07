// Імпорт розкладу з файлу з консолі сервера, без токена адміна (те саме, що POST /admin/schedule/import).
// Формат файлу такий самий: JSON як prisma/seed/schedule.seed.json або CSV (див. README). Без файлу береться schedule.seed.json.
//
// З --until розклад одного тижня повторюється щотижня: шаблон це тиждень найпізнішої пари у файлі (або --template),
// а копії лягають на кожен тиждень від --from (за замовчуванням понеділок поточного тижня) до --until включно.
//
//   npm run schedule:import -- --until 2026-12-26 --dry-run                                  # локально, без запису
//   docker compose exec api node_modules/.bin/tsx src/cli/import-schedule.ts --until 2026-12-26   # на сервері
//
// Повторний запуск оновлює пари, а не дублює. Імпорт атомарний: при помилці в базу не потрапляє нічого.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { prisma } from '../db';
import { mondayOf } from '../lib/dates';
import { csvToLessons } from '../lib/csv';
import { parseIsoDate, repeatWeekly } from '../lib/repeatWeek';
import { ImportError, importSchedule, validateImport } from '../lib/scheduleImport';

const DEFAULT_FILE = 'prisma/seed/schedule.seed.json';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function dateArg(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  return parseIsoDate(value) ?? fail(`--${name}: потрібна дата у форматі YYYY-MM-DD, отримано «${value}»`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      until: { type: 'string' },
      template: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const file = positionals[0] ?? DEFAULT_FILE;
  const until = dateArg('until', values.until);
  const from = dateArg('from', values.from);
  const template = dateArg('template', values.template);
  if (!until && (from || template)) fail('--from і --template працюють лише разом з --until');

  const text = readFileSync(file, 'utf8');
  let raw: Record<string, unknown>;
  if (file.toLowerCase().endsWith('.csv')) {
    const { lessons, errors } = csvToLessons(text);
    if (errors.length > 0) fail(errors.join('\n'));
    raw = { lessons };
  } else {
    raw = JSON.parse(text);
  }

  if (until) {
    const start = from ?? mondayOf(new Date());
    if (until < start) fail('--until раніше за початок періоду');
    raw = { ...raw, lessons: repeatWeekly(raw.lessons as { date: string }[], { from: start, until, template }) };
  }

  const checked = validateImport(raw);
  if (!checked.ok) fail(checked.errors.join('\n'));

  const lessons = checked.data.lessons;
  const dates = lessons.map((l) => l.date).sort();
  const groups = [...new Set(lessons.map((l) => l.group))].join(', ');
  console.log(`${file}: ${lessons.length} пар для ${groups}, ${dates[0]} — ${dates[dates.length - 1]}`);
  if (values['dry-run']) {
    console.log('--dry-run: у базу нічого не записано');
    return;
  }

  const result = await importSchedule(prisma, checked.data);
  for (const w of result.warnings) console.warn(w);
  console.log(`Імпортовано ${result.imported} пар, груп: ${result.groupIds.length}`);
}

main()
  .catch((e) => {
    console.error(e instanceof ImportError ? e.errors.join('\n') : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
