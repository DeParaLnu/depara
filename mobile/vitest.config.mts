import { defineConfig } from 'vitest/config';

// Юніт-тести чистої логіки (api.ts, політика кешу) у Node. Екрани перевіряють E2E (e2e/), нативні модулі тут мокаються.
export default defineConfig({
  define: { __DEV__: false },
  test: {
    include: ['src/**/*.test.ts'],
    // `npm run test:coverage`. Рахуємо весь код застосунку, зокрема екрани (.tsx), яких юніт-тести не торкаються:
    // так цифра чесна, а не лише по файлах, що випадково потрапили в тести. Екрани перевіряють мобільні E2E (Appium).
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      // Пороги поки не валять збірку: див. опис PR
    },
  },
});
