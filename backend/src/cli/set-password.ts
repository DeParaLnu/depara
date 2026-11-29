// Тимчасовий пароль для входу паролем (F1) з консолі сервера, без адміна в застосунку. Потрібен, щоб зʼявився перший
// адмін, поки немає SSO: пошта з ADMIN_EMAILS після входу отримає роль ADMIN, а далі користувачів створює вже він
// (POST /admin/users). Користувача без запису створює (STUDENT), наявному задає новий тимчасовий пароль.
//
//   npm run user:password -- someone@lnu.edu.ua                                     # локально
//   docker compose exec api node_modules/.bin/tsx src/cli/set-password.ts someone@lnu.edu.ua   # на сервері
//
// Пароль друкується один раз у stdout; у базі лише хеш. При першому вході його треба змінити.
import { config } from '../config';
import { prisma } from '../db';
import { clearFailures, generateTemporaryPassword, hashPassword, normalizeEmail } from '../lib/passwordAuth';
import { redis } from '../redis';

async function main() {
  const arg = process.argv[2];
  if (!arg || !/^[^@\s]+@[^@\s]+$/.test(arg)) {
    console.error('Вкажіть пошту: npm run user:password -- someone@lnu.edu.ua');
    process.exitCode = 1;
    return;
  }
  const email = normalizeEmail(arg);
  if (!email.endsWith(`@${config.allowedEmailDomain}`)) {
    console.error(`Пошта має бути з домену ${config.allowedEmailDomain}`);
    process.exitCode = 1;
    return;
  }
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const user = await prisma.user.upsert({
    where: { email },
    update: { passwordHash, mustChangePassword: true },
    create: { email, fullName: email.split('@')[0], passwordHash, mustChangePassword: true },
  });
  await clearFailures(email).catch(() => {});
  console.log(`Тимчасовий пароль для ${email} (id ${user.id}, роль ${user.role}): ${temporaryPassword}`);
  console.log('Передайте його людині напряму; при першому вході застосунок попросить новий пароль.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    redis.disconnect();
  });
