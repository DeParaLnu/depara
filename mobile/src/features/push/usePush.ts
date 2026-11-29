import { useQueryClient } from '@tanstack/react-query';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { api } from '../../api';
import { useSession } from '../auth/session';
import { notificationsSupported } from '../reminders/notifications';
import { dismissStaleSubstitutions, dismissSubstitution, parseCancelledPush } from './cancel';
import { syncPushToken } from './registration';
import { parsePushTarget } from './target';

/**
 * F8: пуші про заміни, поки користувач у застосунку (монтується у вкладках, тобто він увійшов і має групу).
 * Реєструє токен пристрою, оновлює розклад, коли пуш прийшов, і відкриває пару, коли на пуш натиснули.
 * Тихий пуш про скасування заміни прибирає її сповіщення зі шторки (у фоні це робить background.ts), а коли
 * застосунок стає активним, прибираються й сповіщення про заміни, яких уже немає в розкладі (тихий пуш міг не дійти).
 */
export function usePush() {
  const queryClient = useQueryClient();

  useEffect(() => {
    const sync = () => {
      const token = useSession.getState().session?.accessToken;
      if (!token) return;
      void syncPushToken(token);
      if (notificationsSupported) {
        void dismissStaleSubstitutions(Notifications, (date) => api.week(token, date)).then((n) => {
          if (n > 0) void queryClient.invalidateQueries({ queryKey: ['week'] });
        });
      }
    };
    sync();
    // Дозвіл могли дати в налаштуваннях телефону, а минула спроба могла не вдатись через мережу
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') sync();
    });
    return () => sub.remove();
  }, [queryClient]);

  useEffect(() => {
    if (!notificationsSupported) return;
    const refreshSchedule = () => queryClient.invalidateQueries({ queryKey: ['week'] });

    const open = (response: Notifications.NotificationResponse) => {
      const target = parsePushTarget(response.notification.request.content.data);
      if (!target) return;
      Notifications.clearLastNotificationResponse();
      void refreshSchedule();
      // openedAt: другий пуш про ту саму пару теж має відкрити її, хоча дата і пара ті самі
      router.navigate({ pathname: '/week', params: { ...target, openedAt: String(Date.now()) } });
    };

    // Застосунок запустився з натискання на пуш: подія вже минула, відповідь лежить у «останній»
    const last = Notifications.getLastNotificationResponse();
    if (last) open(last);

    const tapped = Notifications.addNotificationResponseReceivedListener(open);
    const received = Notifications.addNotificationReceivedListener((notification) => {
      const { data } = notification.request.content;
      const cancelled = parseCancelledPush(data);
      if (cancelled) {
        void dismissSubstitution(cancelled, Notifications);
        void refreshSchedule();
      } else if (parsePushTarget(data)) {
        void refreshSchedule();
      }
    });
    return () => {
      tapped.remove();
      received.remove();
    };
  }, [queryClient]);
}
