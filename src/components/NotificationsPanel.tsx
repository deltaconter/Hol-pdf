import React, { useEffect, useRef } from 'react';
import {
  Info,
  Sparkles,
  Lightbulb,
  AlertTriangle,
  X,
  CheckCheck,
  ExternalLink,
  Bell,
} from 'lucide-react';
import type { NotificationItem } from '../types';

interface NotificationsPanelProps {
  isOpen: boolean;
  items: NotificationItem[];
  loading: boolean;
  onClose: () => void;
  onMarkRead: (ids: string[]) => void;
  onMarkAllRead: () => void;
}

function formatRelativeDate(dateStr: string): string {
  const ts = new Date(dateStr).getTime();
  if (Number.isNaN(ts)) return '';

  const diffMs = Date.now() - ts;
  if (diffMs < 60_000) return "à l'instant";

  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 60) return `il y a ${diffMin} min`;

  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `il y a ${diffHours} h`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'hier';
  if (diffDays < 7) return `il y a ${diffDays} j`;

  return new Date(ts).toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function getKindConfig(kind: NotificationItem['kind']) {
  switch (kind) {
    case 'update':
      return {
        Icon: Sparkles,
        iconBg:
          'bg-purple-100 text-purple-600 border-purple-200 dark:bg-rose-950/70 dark:text-rose-300 dark:border-rose-800/50',
      };
    case 'tip':
      return {
        Icon: Lightbulb,
        iconBg:
          'bg-amber-100 text-amber-600 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/50',
      };
    case 'alert':
      return {
        Icon: AlertTriangle,
        iconBg:
          'bg-red-100 text-red-600 border-red-200 dark:bg-red-950/70 dark:text-red-300 dark:border-red-800/60',
      };
    case 'info':
    default:
      return {
        Icon: Info,
        iconBg:
          'bg-sky-100 text-sky-600 border-sky-200 dark:bg-slate-800/90 dark:text-rose-200 dark:border-slate-700/80',
      };
  }
}

export const NotificationsPanel: React.FC<NotificationsPanelProps> = ({
  isOpen,
  items,
  loading,
  onClose,
  onMarkRead,
  onMarkAllRead,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const visibleUnreadRef = useRef<Set<string>>(new Set());

  const hasUnread = items.some((item) => !item.isRead);

  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Track visible unread notifications and mark them as read after 1.5 seconds
  useEffect(() => {
    if (!isOpen) {
      visibleUnreadRef.current.clear();
      return;
    }

    const unreadIds = new Set(items.filter((i) => !i.isRead).map((i) => i.id));
    if (unreadIds.size === 0) {
      visibleUnreadRef.current.clear();
      return;
    }

    let timerId: number | null = null;

    const scheduleMarkVisible = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      if (visibleUnreadRef.current.size === 0) return;

      timerId = window.setTimeout(() => {
        const idsToMark = Array.from(visibleUnreadRef.current);
        if (idsToMark.length > 0) {
          onMarkRead(idsToMark);
          visibleUnreadRef.current.clear();
        }
      }, 1500);
    };

    if (typeof IntersectionObserver !== 'undefined' && scrollContainerRef.current) {
      const observer = new IntersectionObserver(
        (entries) => {
          let updated = false;
          for (const entry of entries) {
            const id = entry.target.getAttribute('data-notif-id');
            if (!id || !unreadIds.has(id)) continue;

            if (entry.isIntersecting) {
              if (!visibleUnreadRef.current.has(id)) {
                visibleUnreadRef.current.add(id);
                updated = true;
              }
            } else if (visibleUnreadRef.current.has(id)) {
              visibleUnreadRef.current.delete(id);
              updated = true;
            }
          }
          if (updated) {
            scheduleMarkVisible();
          }
        },
        {
          root: scrollContainerRef.current,
          threshold: 0.25,
        }
      );

      cardRefs.current.forEach((el, id) => {
        if (unreadIds.has(id)) {
          observer.observe(el);
        }
      });

      return () => {
        if (timerId !== null) window.clearTimeout(timerId);
        observer.disconnect();
      };
    }

    // Fallback when IntersectionObserver is unavailable
    timerId = window.setTimeout(() => {
      onMarkRead(Array.from(unreadIds));
    }, 1500);

    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [isOpen, items, onMarkRead]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/50 dark:bg-black/75 backdrop-blur-xs flex items-start justify-center p-4 pt-12 sm:pt-16 animate-fadeIn"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
    >
      <div className="w-full max-w-[28rem] max-h-[82vh] rounded-2xl bg-white dark:bg-[#090e1f] border border-slate-200 dark:border-red-900/40 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800/80 bg-slate-50/90 dark:bg-[#060a18] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-purple-100 dark:bg-gradient-to-tr dark:from-red-600/30 dark:to-rose-600/30 border border-purple-200 dark:border-red-500/40 flex items-center justify-center text-purple-600 dark:text-rose-300 flex-shrink-0">
              <Bell size={16} />
            </div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
              Notifications
            </h2>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={onMarkAllRead}
              disabled={!hasUnread}
              className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-purple-700 dark:text-rose-300 hover:bg-purple-50 dark:hover:bg-red-950/50 disabled:opacity-40 disabled:pointer-events-none transition-colors flex items-center gap-1 cursor-pointer"
            >
              <CheckCheck size={13} />
              <span>Tout marquer comme lu</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Fermer les notifications"
              className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800/70 transition-colors cursor-pointer"
            >
              <X size={17} />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div
          ref={scrollContainerRef}
          className="flex-1 overflow-y-auto p-3 space-y-2.5 no-scrollbar"
        >
          {loading && items.length === 0 ? (
            <div className="space-y-2.5" aria-busy="true" aria-label="Chargement des notifications">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="p-3.5 rounded-xl bg-slate-100 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/50 animate-pulse space-y-2"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-xl bg-slate-200 dark:bg-slate-700/70" />
                    <div className="flex-1 space-y-1.5">
                      <div className="h-3 w-2/3 rounded bg-slate-200 dark:bg-slate-700/70" />
                      <div className="h-2.5 w-1/3 rounded bg-slate-200 dark:bg-slate-700/70" />
                    </div>
                  </div>
                  <div className="h-2.5 w-full rounded bg-slate-200 dark:bg-slate-700/70" />
                  <div className="h-2.5 w-4/5 rounded bg-slate-200 dark:bg-slate-700/70" />
                </div>
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="py-12 px-4 text-center space-y-2">
              <div className="w-11 h-11 mx-auto rounded-2xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-500">
                <Bell size={20} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Aucune notification pour le moment.
              </p>
            </div>
          ) : (
            items.map((item) => {
              const { Icon, iconBg } = getKindConfig(item.kind);
              const safeLink =
                item.linkUrl && item.linkUrl.startsWith('https://') ? item.linkUrl : null;
              const relativeDate = formatRelativeDate(item.createdAt);

              return (
                <div
                  key={item.id}
                  data-notif-id={item.id}
                  ref={(el) => {
                    if (el) {
                      cardRefs.current.set(item.id, el);
                    } else {
                      cardRefs.current.delete(item.id);
                    }
                  }}
                  onClick={() => {
                    if (!item.isRead) {
                      onMarkRead([item.id]);
                    }
                  }}
                  className={`p-3.5 rounded-xl border transition-all ${
                    !item.isRead
                      ? 'border-l-4 border-l-red-500 bg-rose-50/60 dark:bg-[#11152c] border-slate-200 dark:border-red-900/40'
                      : 'bg-slate-50/70 dark:bg-[#0d1224] border-slate-200/80 dark:border-slate-800/80'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <div
                      className={`w-8 h-8 rounded-xl border flex items-center justify-center flex-shrink-0 mt-0.5 ${iconBg}`}
                    >
                      <Icon size={15} />
                    </div>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-xs font-bold text-slate-900 dark:text-white leading-snug">
                          {item.title}
                        </h3>
                        {!item.isRead && (
                          <span
                            className="w-2 h-2 rounded-full bg-red-500 flex-shrink-0 mt-1"
                            aria-label="Non lue"
                          />
                        )}
                      </div>

                      {item.body && (
                        <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line break-words">
                          {item.body}
                        </p>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="text-[10px] text-slate-400 dark:text-slate-500">
                          {relativeDate}
                        </span>

                        {safeLink && (
                          <a
                            href={safeLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!item.isRead) {
                                onMarkRead([item.id]);
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-purple-600 hover:bg-purple-500 dark:bg-gradient-to-r dark:from-red-600 dark:to-rose-600 dark:hover:from-red-500 dark:hover:to-rose-500 text-white shadow-xs transition-all"
                          >
                            <span>Ouvrir</span>
                            <ExternalLink size={11} />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
