// Підсумок покриття коду для $GITHUB_STEP_SUMMARY: таблиця з coverage-summary.json (репортер json-summary vitest).
// Використання: node coverage-summary.mjs "Backend=path/coverage-summary.json" "Mobile=path/coverage-summary.json"
// Відсутній файл (тести впали раніше, ніж записали звіт) дає рядок «немає звіту», а не помилку кроку.
import { existsSync, readFileSync } from 'node:fs';

const metrics = ['lines', 'statements', 'functions', 'branches'];
const rows = process.argv.slice(2).map((arg) => {
  const [name, file] = arg.split('=');
  if (!existsSync(file)) return `| ${name} | ${metrics.map(() => 'немає звіту').join(' | ')} |`;
  const total = JSON.parse(readFileSync(file, 'utf8')).total;
  return `| ${name} | ${metrics.map((m) => `${total[m].pct}% (${total[m].covered}/${total[m].total})`).join(' | ')} |`;
});

console.log(
  [
    '## Покриття коду',
    '',
    '| Частина | Lines | Statements | Functions | Branches |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    'HTML-звіти: артефакти `coverage-backend` і `coverage-mobile` цього запуску (відкрити `index.html`).',
  ].join('\n'),
);
