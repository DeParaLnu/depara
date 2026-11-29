import { config } from '../../config';
import { prisma } from '../../db';
import { toRoom } from '../rooms';
import { sendExpoPush, type PushMessage, type SendResult } from './expo';
import { substitutionMessage } from './substitutionMessage';

type Send = (messages: PushMessage[]) => Promise<SendResult>;
const sendDefault: Send = (m) => sendExpoPush(m, { url: config.expoPushUrl, accessToken: config.expoAccessToken });
const empty = (): SendResult => ({ sent: [], invalid: [], retry: [], failed: [], errors: [] });

/** Пара, про яку був пуш: знадобиться тихому пушу про скасування, коли самої заміни в базі вже немає. */
export interface SubstitutionRef {
  substitutionId: string;
  lessonId: string;
  date: string; // YYYY-MM-DD
}

export type DeliveryResult = SendResult & { ref: SubstitutionRef };

/** Тип data тихого пушу: застосунок за ним прибирає показане сповіщення з тим самим substitutionId. */
export const CANCELLED_TYPE = 'substitution-cancelled';

// Кому і що відправити про заміну. Отримувачі рахуються в момент відправки, а не створення заміни: якщо заміну
// вже скасовано, пуш не йде; хто встиг вимкнути сповіщення, теж не отримає.
export async function deliverSubstitutionPush(
  substitutionId: string,
  onlyTokens?: string[],
  send: Send = sendDefault,
): Promise<DeliveryResult | null> {
  const sub = await prisma.substitution.findUnique({
    where: { id: substitutionId },
    include: {
      lesson: { include: { pair: true } },
      newTeacher: true,
      newClassroom: { include: { building: true } },
      newPair: true,
    },
  });
  if (!sub) return null; // заміну скасували раніше, ніж черга дійшла до пушу

  const { lesson } = sub;
  const ref: SubstitutionRef = { substitutionId: sub.id, lessonId: lesson.id, date: lesson.date.toISOString().slice(0, 10) };
  const rows = await prisma.notificationToken.findMany({
    where: {
      ...(onlyTokens ? { pushToken: { in: onlyTokens } } : {}),
      user: {
        groupId: lesson.groupId,
        notifySubstitutions: true,
        // автор заміни (староста) знає про неї і без пушу
        ...(sub.createdById ? { id: { not: sub.createdById } } : {}),
        // як у розкладі: пара підгрупи N видна студентам підгрупи N і тим, хто бачить усі (0)
        ...(lesson.subgroup === 0 ? {} : { subgroup: { in: [0, lesson.subgroup] } }),
      },
    },
    select: { pushToken: true },
  });
  if (rows.length === 0) return { ...empty(), ref };

  const { title, body } = substitutionMessage({
    kind: sub.kind,
    subject: lesson.subject,
    date: lesson.date,
    pairNumber: lesson.pairNumber,
    startTime: lesson.pair.startTime,
    comment: sub.comment,
    newTeacherName: sub.newTeacher?.fullName,
    newRoom: sub.newClassroom ? toRoom(sub.newClassroom).label : null,
    newDate: sub.newDate,
    newPairNumber: sub.newPairNumber,
    newStartTime: sub.newPair?.startTime,
  });
  // Застосунок за data відкриває потрібну пару (дата тижня й id пари)
  const data = { type: 'substitution', ...ref };
  const result = await send(rows.map((r) => ({ to: r.pushToken, title, body, data })));
  await dropInvalid(result);
  return { ...result, ref };
}

// DeviceNotRegistered: пристрій більше не отримує пушів, токен видаляємо
async function dropInvalid(result: SendResult) {
  if (result.invalid.length > 0) {
    await prisma.notificationToken.deleteMany({ where: { pushToken: { in: result.invalid } } });
  }
}

/**
 * Тихий пуш про скасування заміни: лише на ті пристрої, яким звичайний пуш уже пішов. Отримувачів не перераховуємо
 * (заміни в базі вже немає, а хтось міг вимкнути сповіщення): прибрати показане сповіщення варто всім, хто його отримав.
 */
export async function deliverCancelledPush(ref: SubstitutionRef, tokens: string[], send: Send = sendDefault): Promise<SendResult> {
  if (tokens.length === 0) return empty();
  const data = { type: CANCELLED_TYPE, ...ref };
  const result = await send(tokens.map((to) => ({ to, silent: true as const, data })));
  await dropInvalid(result);
  return result;
}
