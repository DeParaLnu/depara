import { afterAll, beforeAll } from 'vitest';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { startPushWorker } from '../src/lib/push/queue';

// Лише для `npm run test:coverage`. Звичайний `test:e2e` запускає API окремим процесом, і покриття його коду
// vitest не бачить. Тут той самий API (як у src/server.ts: застосунок і воркер пушів) піднімається на порту 3000
// у процесі кожного тест-файлу, тож e2e-запити по HTTP рахуються в покриття бекенду.
const port = Number(new URL(process.env.API_URL ?? 'http://localhost:3000').port || 3000);
const app = buildApp({ logger: { level: 'error' } });
let worker: { stop: () => Promise<void> } | undefined;

beforeAll(async () => {
  if (config.pushEnabled) worker = startPushWorker(app.log);
  await app.listen({ port, host: '127.0.0.1' });
});

afterAll(async () => {
  await worker?.stop();
  await app.close();
});
