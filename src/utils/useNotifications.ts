import { useState, useEffect, useCallback, useRef } from 'react';
import type { NotificationItem } from '../types';
import { getStorageUserId } from './documentStore';
import { fetchNotifications, markNotificationsRead } from './supabaseClient';

const CACHE_KEY_PREFIX = 'holpdf_notifications_cache:';
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

function readCachedNotifications(userId: string | null): NotificationItem[] {
  if (!userId || typeof window === 'undefined' || !window.localStorage) {
    return [];
  }

  try {
    const raw = window.localStorage.getItem(`${CACHE_KEY_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as NotificationItem[]) : [];
  } catch {
    return [];
  }
}

function writeCachedNotifications(userId: string | null, items: NotificationItem[]): void {
  if (!userId || typeof window === 'undefined' || !window.localStorage) {
    return;
  }

  try {
    window.localStorage.setItem(`${CACHE_KEY_PREFIX}${userId}`, JSON.stringify(items));
  } catch {
    // Ignore localStorage quota or access errors
  }
}

export function useNotifications() {
  const [items, setItems] = useState<NotificationItem[]>(() =>
    readCachedNotifications(getStorageUserId())
  );
  const [loading, setLoading] = useState<boolean>(() => {
    const userId = getStorageUserId();
    if (!userId) return false;
    return readCachedNotifications(userId).length === 0;
  });

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const userId = getStorageUserId();
    if (!userId) {
      if (isMountedRef.current) {
        setItems([]);
        setLoading(false);
      }
      return;
    }

    const cached = readCachedNotifications(userId);
    if (isMountedRef.current && cached.length === 0) {
      setLoading(true);
    }

    const fetched = await fetchNotifications();
    if (!isMountedRef.current) return;

    if (fetched !== null) {
      setItems(fetched);
      writeCachedNotifications(userId, fetched);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const userId = getStorageUserId();
    if (!userId) return;

    void refresh();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    const intervalId = window.setInterval(() => {
      void refresh();
    }, REFRESH_INTERVAL_MS);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.clearInterval(intervalId);
    };
  }, [refresh]);

  const markRead = useCallback((ids: string[]) => {
    const userId = getStorageUserId();
    if (!userId || ids.length === 0) return;

    const idSet = new Set(ids);
    setItems((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (idSet.has(item.id) && !item.isRead) {
          changed = true;
          return { ...item, isRead: true };
        }
        return item;
      });
      if (changed) {
        writeCachedNotifications(userId, next);
      }
      return changed ? next : prev;
    });

    void markNotificationsRead(ids);
  }, []);

  const markAllRead = useCallback(() => {
    const userId = getStorageUserId();
    if (!userId) return;

    setItems((prev) => {
      const unreadIds = prev.filter((item) => !item.isRead).map((item) => item.id);
      if (unreadIds.length === 0) return prev;

      const next = prev.map((item) => (item.isRead ? item : { ...item, isRead: true }));
      writeCachedNotifications(userId, next);
      void markNotificationsRead(unreadIds);
      return next;
    });
  }, []);

  const unreadCount = items.reduce((count, item) => (item.isRead ? count : count + 1), 0);

  return {
    items,
    unreadCount,
    loading,
    refresh,
    markRead,
    markAllRead,
  };
}
