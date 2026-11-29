import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { log } from '../../lib/logger';
import { notificationsSupported } from '../reminders/notifications';
import { dismissSubstitution, parseCancelledPush } from './cancel';

// F8: тихий пуш «заміну скасовано», коли застосунок згорнутий або закритий. Задача визначається в коді, який
// завантажується першим (index.ts), бо expo-task-manager запускає JS-бандл у фоні без екранів і без React.
// Тому тут лише прибирання сповіщення: розклад оновиться, коли застосунок відкриють (usePush).
export const PUSH_TASK = 'depara-push-background';

if (notificationsSupported) {
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(PUSH_TASK, async ({ data, error }) => {
    if (error || !data || 'actionIdentifier' in data) return Notifications.BackgroundNotificationTaskResult.NoData;
    const substitutionId = parseCancelledPush(data.data);
    if (!substitutionId) return Notifications.BackgroundNotificationTaskResult.NoData;
    const dismissed = await dismissSubstitution(substitutionId, Notifications);
    return dismissed > 0
      ? Notifications.BackgroundNotificationTaskResult.NewData
      : Notifications.BackgroundNotificationTaskResult.NoData;
  });

  // Expo Go на Android пушів не має: реєстрація там може впасти, застосунок це переживає
  Notifications.registerTaskAsync(PUSH_TASK).catch((error: unknown) =>
    log.warn('push', 'фонова задача пушів не зареєстрована', { reason: error instanceof Error ? error.message : String(error) }),
  );
}
