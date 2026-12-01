import { useState, useEffect, useCallback, useRef } from 'react';
import { AppNotification } from '../types/index.js';
import {
  apiGetNotifications,
  apiMarkNotificationRead,
  apiMarkAllNotificationsRead,
  apiGetVapidPublicKey,
  apiGetPushStatus,
  apiSubscribePush,
  apiUnsubscribePush,
  apiSendTestNotification,
} from '../lib/api.js';
import { useAuth } from '../context/AuthContext.js';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function useNotifications(onNavigateFromNotification?: (data: { patientId?: string | null; targetTab?: string | null }) => void) {
  const { user } = useAuth();
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);

  const [isPushSupported, setIsPushSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isIOSNotInstalled, setIsIOSNotInstalled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState<string | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushStats, setPushStats] = useState<{ subscribedDevicesCount: number; userSubscribedCount: number }>({
    subscribedDevicesCount: 0,
    userSubscribedCount: 0,
  });

  const seenIdsRef = useRef<Set<string>>(new Set());
  const initialLoadedRef = useRef(false);

  const refreshNotifications = useCallback(async () => {
    if (!user) return;
    try {
      setLoading(true);
      const res = await apiGetNotifications();
      const list = res.notifications || [];
      setNotifications(list);
      setUnreadCount(res.unread_count || 0);

      if (!initialLoadedRef.current) {
        list.forEach((n) => seenIdsRef.current.add(n.id));
        initialLoadedRef.current = true;
      } else {
        for (const n of list) {
          if (!seenIdsRef.current.has(n.id)) {
            seenIdsRef.current.add(n.id);
            // If notification permission granted & page visible, show subtle native alert only for critical/warning when not subscribed to push (avoid double alert)
            if (
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' &&
              !isSubscribed &&
              n.severity !== 'info'
            ) {
              try {
                new Notification(n.title, {
                  body: n.body,
                  icon: '/pwa-192x192.png',
                  tag: `carepulse-fg-${n.id}`,
                });
              } catch {
                // Mobile browsers may restrict window.Notification constructor
              }
            }
          }
        }
      }
    } catch {
      // Ignore transient offline errors
    } finally {
      setLoading(false);
    }
  }, [user, isSubscribed]);

  const checkPushSubscription = useCallback(async () => {
    if (typeof window === 'undefined') return;
    const ua = window.navigator.userAgent.toLowerCase();
    const isIOS =
      /iphone|ipad|ipod/.test(ua) ||
      (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;

    setIsIOSNotInstalled(isIOS && !isStandalone);

    const supported =
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window;
    setIsPushSupported(supported);

    if ('Notification' in window) {
      setPermission(Notification.permission);
    }

    if (supported && user) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        setIsSubscribed(!!sub);
        const status = await apiGetPushStatus().catch(() => ({
          subscribedDevicesCount: 0,
          userSubscribedCount: 0,
        }));
        setPushStats(status);
      } catch {
        setIsSubscribed(false);
      }
    }
  }, [user]);

  useEffect(() => {
    if (!user) {
      setNotifications([]);
      setUnreadCount(0);
      initialLoadedRef.current = false;
      seenIdsRef.current.clear();
      return;
    }

    refreshNotifications();
    checkPushSubscription();

    const interval = window.setInterval(refreshNotifications, 20000);
    const onFocus = () => refreshNotifications();
    window.addEventListener('focus', onFocus);

    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NOTIFICATION_CLICK' && onNavigateFromNotification) {
        onNavigateFromNotification(event.data.data || {});
        refreshNotifications();
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, [user, refreshNotifications, checkPushSubscription, onNavigateFromNotification]);

  const markAsRead = async (id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, is_read: true } : n))
    );
    setUnreadCount((prev) => Math.max(0, prev - 1));
    await apiMarkNotificationRead(id).catch(() => {});
  };

  const markAllAsRead = async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    setUnreadCount(0);
    await apiMarkAllNotificationsRead().catch(() => {});
  };

  const subscribePush = async () => {
    setPushError(null);
    setPushMessage(null);
    if (!isPushSupported) {
      setPushError(
        isIOSNotInstalled
          ? 'Pada iPhone/iPad, sila pasang aplikasi ke Home Screen dahulu sebelum mengaktifkan notifikasi.'
          : 'Pelayar ini tidak menyokong Web Push.'
      );
      return false;
    }

    try {
      setPushBusy(true);
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== 'granted') {
        setPushError('Kebenaran notifikasi ditolak. Sila benarkan dalam tetapan pelayar.');
        return false;
      }

      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await apiGetVapidPublicKey();
      const applicationServerKey = urlBase64ToUint8Array(publicKey);

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey.buffer as ArrayBuffer,
        });
      }

      await apiSubscribePush(sub.toJSON());
      setIsSubscribed(true);
      setPushMessage('Notifikasi push diaktifkan untuk peranti ini.');
      const status = await apiGetPushStatus().catch(() => pushStats);
      setPushStats(status);
      return true;
    } catch (err: any) {
      setPushError(err?.message || 'Gagal mengaktifkan notifikasi push.');
      return false;
    } finally {
      setPushBusy(false);
    }
  };

  const unsubscribePush = async () => {
    setPushError(null);
    setPushMessage(null);
    try {
      setPushBusy(true);
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await apiUnsubscribePush(sub.endpoint);
        await sub.unsubscribe();
      }
      setIsSubscribed(false);
      setPushMessage('Notifikasi push dimatikan pada peranti ini.');
      const status = await apiGetPushStatus().catch(() => pushStats);
      setPushStats(status);
      return true;
    } catch (err: any) {
      setPushError(err?.message || 'Gagal mematikan notifikasi push.');
      return false;
    } finally {
      setPushBusy(false);
    }
  };

  const sendTestPush = async (scope: 'self' | 'all' = 'self') => {
    setPushError(null);
    setPushMessage(null);
    try {
      setPushBusy(true);
      const res = await apiSendTestNotification(scope);
      await refreshNotifications();
      setPushMessage(
        res.sent > 0
          ? `Notifikasi ujian dihantar (${res.sent} peranti menerima push).`
          : 'Notifikasi ujian ditambah ke Pusat Notifikasi (tiada peranti push dilanggan lagi).'
      );
      return true;
    } catch (err: any) {
      setPushError(err?.message || 'Gagal menghantar notifikasi ujian.');
      return false;
    } finally {
      setPushBusy(false);
    }
  };

  return {
    notifications,
    unreadCount,
    loading,
    refreshNotifications,
    markAsRead,
    markAllAsRead,
    isPushSupported,
    permission,
    isSubscribed,
    isIOSNotInstalled,
    pushBusy,
    pushMessage,
    pushError,
    pushStats,
    subscribePush,
    unsubscribePush,
    sendTestPush,
  };
}
