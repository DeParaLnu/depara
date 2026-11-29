import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({ config: { apiUrl: 'http://api.test', mock: false, e2e: false } }));
vi.mock('../../lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { ApiError } from '../../api';
import { isPasswordChangeRequired, passwordErrorText, validateLogin, validateNewPassword } from './password';

const mail = 'ivan.franko@lnu.edu.ua';

describe('validateLogin', () => {
  it('потрібні пошта і пароль', () => {
    expect(validateLogin('', 'x')).toBe('CREDENTIALS_REQUIRED');
    expect(validateLogin('  ', 'x')).toBe('CREDENTIALS_REQUIRED');
    expect(validateLogin(mail, '')).toBe('CREDENTIALS_REQUIRED');
    expect(validateLogin(mail, 'x')).toBeNull();
  });
});

describe('validateNewPassword', () => {
  it.each([
    ['', '', 'PASSWORD_REQUIRED'],
    ['short', 'short', 'PASSWORD_TOO_SHORT'],
    ['x'.repeat(129), 'x'.repeat(129), 'PASSWORD_TOO_LONG'],
    [mail, mail, 'PASSWORD_CONTAINS_EMAIL'],
    ['Ivan.Franko-2026', 'Ivan.Franko-2026', 'PASSWORD_CONTAINS_EMAIL'],
    ['лев-на-ратуші', 'лев-на-ратуши', 'PASSWORDS_DIFFER'],
  ])('%s / %s → %s', (password, confirm, code) => {
    expect(validateNewPassword(password, confirm, mail)).toBe(code);
  });

  it('хороший пароль, що збігається з повтором, проходить', () => {
    expect(validateNewPassword('лев-на-ратуші', 'лев-на-ратуші', mail)).toBeNull();
  });
});

describe('passwordErrorText', () => {
  it('блокування і ліміт називають, через скільки хвилин спробувати', () => {
    expect(passwordErrorText(new ApiError('ACCOUNT_LOCKED', 423, undefined, 840))).toBe('Забагато невдалих спроб. Спробуйте через 14 хв.');
    expect(passwordErrorText(new ApiError('RATE_LIMITED', 429, undefined, 20))).toBe('Забагато спроб входу. Спробуйте через 1 хв.');
  });

  it('неправильні дані, мережа, коди форми і невідоме', () => {
    expect(passwordErrorText(new ApiError('INVALID_CREDENTIALS', 401))).toBe('Неправильна пошта або пароль.');
    expect(passwordErrorText(new ApiError('NETWORK_ERROR'))).toContain('Немає зв’язку');
    expect(passwordErrorText(new ApiError('ACCOUNT_LOCKED', 423))).toBe('Забагато невдалих спроб. Вхід тимчасово заблоковано.');
    expect(passwordErrorText('PASSWORDS_DIFFER')).toBe('Паролі не збігаються.');
    expect(passwordErrorText(new Error('boom'))).toBe('Щось пішло не так. Спробуйте ще раз.');
  });
});

describe('isPasswordChangeRequired', () => {
  it('розрізняє сесію і вимогу змінити пароль', () => {
    expect(isPasswordChangeRequired({ passwordChangeRequired: true, changeToken: 't' })).toBe(true);
    expect(isPasswordChangeRequired({ accessToken: 'a', refreshToken: 'r', needsOnboarding: true })).toBe(false);
  });
});
