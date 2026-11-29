-- F1: запасний вхід паролем, поки університет не відкрив SSO. Лише хеш argon2id, сам пароль ніде не зберігається.
-- Невдалі спроби й блокування рахуються в Redis (див. src/lib/passwordAuth.ts), тож лічильника тут немає.
-- Нові стовпці nullable або з константним DEFAULT: Postgres 11+ не переписує таблицю.
ALTER TABLE "app_user" ADD COLUMN "password_hash" TEXT;
ALTER TABLE "app_user" ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "app_user" ADD COLUMN "password_changed_at" TIMESTAMP(3);
