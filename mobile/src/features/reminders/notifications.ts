import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { log } from '../../lib/logger';
import { parseCancelledPush } from '../push/cancel';
import type { PlannedReminder } from './plan';

// F8: обгортка над expo-notifications для локальних нагадувань. У вебі планування сповіщень немає: усе no-op.
export const notificationsSupported = Platform.OS === 'android' || Platform.OS === 'ios';
const CHANNEL_ID = 'lesson-reminders';
const PREFIX = 'lesson-';

const warn = (message: string, error: unknown) =>
  log.warn('reminders', message, { reason: error instanceof Error ? error.message : String(error) });

// Нагадування, що спрацювало, коли застосунок відкритий, теж показуємо банером. Тихий пуш про скасування заміни (F8)
// не показуємо: на Android у відкритому застосунку він інакше став би порожнім сповіщенням
if (notificationsSupported) {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const show = !parseCancelledPush(notification.request.content.data);
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}

// На Android 8+ сповіщення мають належати каналу, а на Android 13+ без каналу не зʼявиться запит дозволу
export async function ensureChannels() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
    name: 'Нагадування про пари',
    importance: Notifications.AndroidImportance.HIGH,
  });
  // Пуші про заміни (F8) бекенд шле без channelId, тож вони йдуть у канал default
  await Notifications.setNotificationChannelAsync('default', {
    name: 'Зміни та скасування',
    importance: Notifications.AndroidImportance.HIGH,
  });
}

export type PermissionResult = 'granted' | 'denied' | 'unsupported';

/** Чи можна показувати сповіщення, без запиту користувачу. */
export async function hasPermission(): Promise<boolean> {
  if (!notificationsSupported) return false;
  try {
    return (await Notifications.getPermissionsAsync()).granted;
  } catch (error) {
    warn('не вдалося перевірити дозвіл', error);
    return false;
  }
}

/** Запитати дозвіл (лише коли користувач сам вмикає нагадування в профілі). */
export async function requestPermission(): Promise<PermissionResult> {
  if (!notificationsSupported) return 'unsupported';
  try {
    await ensureChannels();
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return 'granted';
    if (!current.canAskAgain) return 'denied';
    return (await Notifications.requestPermissionsAsync()).granted ? 'granted' : 'denied';
  } catch (error) {
    warn('не вдалося запитати дозвіл', error);
    return 'denied';
  }
}

/** Прибрати всі нагадування про пари (інших запланованих сповіщень застосунок не має, але чіпаємо лише свої). */
export async function cancelReminders(): Promise<void> {
  if (!notificationsSupported) return;
  try {
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    await Promise.all(
      scheduled
        .filter((n) => n.identifier.startsWith(PREFIX))
        .map((n) => Notifications.cancelScheduledNotificationAsync(n.identifier)),
    );
  } catch (error) {
    warn('не вдалося скасувати нагадування', error);
  }
}

/** Замінити заплановані нагадування новим планом. */
export async function scheduleReminders(plan: PlannedReminder[]): Promise<void> {
  if (!notificationsSupported) return;
  await cancelReminders();
  try {
    await ensureChannels();
  } catch (error) {
    warn('не вдалося створити канал сповіщень', error);
  }
  // Помилка одного нагадування не зупиняє решту: краще пропустити одну пару, ніж усі наступні
  let failed = 0;
  for (const r of plan) {
    try {
      await Notifications.scheduleNotificationAsync({
        identifier: r.id,
        content: { title: r.title, body: r.body },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: r.at,
          ...(Platform.OS === 'android' ? { channelId: CHANNEL_ID } : {}),
        },
      });
    } catch (error) {
      failed += 1;
      if (failed === 1) warn('не вдалося запланувати нагадування', error);
    }
  }
  if (failed > 1) log.warn('reminders', `не заплановано нагадувань: ${failed} з ${plan.length}`);
  if (__DEV__) log.debug('reminders', `заплановано нагадувань: ${plan.length - failed}`);
}
