import { defineConfig } from 'vitest/config';
import base from './vitest.config';

// Покриття коду: `npm run test:coverage`. Потрібні ті самі база, seed і змінні, що й для `test:e2e` (див. README),
// але окремий сервер запускати не треба: для e2e його піднімає test/coverage-server.ts у процесі тестів.
// Юніт-тести йдуть окремим проєктом без нього: вони задають змінні середовища до першого імпорту config.
const shared = { testTimeout: base.test?.testTimeout, fileParallelism: false };

export default defineConfig({
  test: {
    ...shared,
    projects: [
      { test: { ...shared, name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      { test: { ...shared, name: 'e2e', include: ['test/e2e/**/*.test.ts'], setupFiles: ['test/coverage-server.ts'] } },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // server.ts у цьому режимі не запускається: його роль виконує test/coverage-server.ts
      exclude: ['src/server.ts'],
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      // Пороги поки не валять збірку: див. опис PR
    },
  },
});
