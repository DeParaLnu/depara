import { ApiError, type PasswordChangeRequired, type PasswordLoginResult } from '../../api';
import { errorText } from '../../theme';

// F1, запасний вхід паролем: перевірки форми (ті самі правила, що на сервері, щоб помилку видно одразу) і тексти помилок.
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

export const isPasswordChangeRequired = (r: PasswordLoginResult): r is PasswordChangeRequired =>
  'passwordChangeRequired' in r && r.passwordChangeRequired === true;

/** Код помилки форми входу або null. */
export function validateLogin(email: string, password: string): string | null {
  return email.trim() && password ? null : 'CREDENTIALS_REQUIRED';
}

/** Код помилки нового пароля або null. Сервер перевіряє те саме (і ще список найпоширеніших паролів). */
export function validateNewPassword(password: string, confirm: string, email: string): string | null {
  if (!password) return 'PASSWORD_REQUIRED';
  if (password.length < PASSWORD_MIN) return 'PASSWORD_TOO_SHORT';
  if (password.length > PASSWORD_MAX) return 'PASSWORD_TOO_LONG';
  const lower = password.toLowerCase();
  const mail = email.trim().toLowerCase();
  const local = mail.split('@')[0];
  if (mail && (lower === mail || (local.length >= 3 && lower.includes(local)))) return 'PASSWORD_CONTAINS_EMAIL';
  if (password !== confirm) return 'PASSWORDS_DIFFER';
  return null;
}

const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

/** Текст помилки для екранів входу паролем: з часом очікування, якщо сервер його назвав. */
export function passwordErrorText(error: unknown): string {
  if (error instanceof ApiError && error.retryAfterSeconds && (error.code === 'ACCOUNT_LOCKED' || error.code === 'RATE_LIMITED')) {
    const wait = `Спробуйте через ${minutes(error.retryAfterSeconds)} хв.`;
    return error.code === 'ACCOUNT_LOCKED' ? `Забагато невдалих спроб. ${wait}` : `Забагато спроб входу. ${wait}`;
  }
  return errorText(error instanceof ApiError ? error.code : typeof error === 'string' ? error : 'UNKNOWN');
}
