import React, { useState, useRef, useEffect } from 'react';
import {
  Bell,
  BellRing,
  CheckCheck,
  AlertTriangle,
  Pill,
  Package,
  CalendarDays,
  Info,
  Send,
  X,
} from 'lucide-react';
import { AppNotification } from '../types/index.js';
import { NavTab } from './Sidebar.js';

interface NotificationBellProps {
  notifications: AppNotification[];
  unreadCount: number;
  isPushSupported: boolean;
  isSubscribed: boolean;
  isIOSNotInstalled: boolean;
  pushBusy: boolean;
  onMarkAsRead: (id: string) => void;
  onMarkAllRead: () => void;
  onSubscribePush: () => Promise<boolean>;
  onSendTest: () => Promise<boolean>;
  onSelectNotification: (notification: AppNotification) => void;
  onNavigateSettings?: () => void;
}

function formatRelativeTime(isoString: string): string {
  try {
    const normalized = isoString.includes('T') ? isoString : isoString.replace(' ', 'T') + 'Z';
    const d = new Date(normalized);
    if (isNaN(d.getTime())) return isoString;
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return 'Baru sebentar';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m lalu`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}j lalu`;
    return d.toLocaleDateString('ms-MY', { day: '2-digit', month: 'short' });
  } catch {
    return isoString;
  }
}

export const NotificationBell: React.FC<NotificationBellProps> = ({
  notifications,
  unreadCount,
  isPushSupported,
  isSubscribed,
  isIOSNotInstalled,
  pushBusy,
  onMarkAsRead,
  onMarkAllRead,
  onSubscribePush,
  onSendTest,
  onSelectNotification,
  onNavigateSettings,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open]);

  const hasCriticalUnread = notifications.some((n) => !n.is_read && n.severity === 'critical');

  const getCategoryIcon = (n: AppNotification) => {
    switch (n.category) {
      case 'red_alert':
        return <AlertTriangle className="w-4 h-4 text-rose-600" />;
      case 'medication_refuse':
        return <Pill className="w-4 h-4 text-amber-600" />;
      case 'inventory_restock':
        return <Package className="w-4 h-4 text-amber-700" />;
      case 'appointment':
        return <CalendarDays className="w-4 h-4 text-sky-600" />;
      default:
        return <Info className="w-4 h-4 text-[#0B3B2C]" />;
    }
  };

  const getBadgeBg = (n: AppNotification) => {
    if (n.severity === 'critical') return 'bg-rose-100';
    if (n.severity === 'warning') return 'bg-amber-100';
    return 'bg-[#EAF5DC]';
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={`relative p-2.5 rounded-2xl border shadow-2xs transition-colors cursor-pointer ${
          hasCriticalUnread
            ? 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100'
            : 'bg-white border-emerald-950/5 text-slate-600 hover:text-[#0B3B2C] hover:bg-[#F8FAF8]'
        }`}
        aria-label="Clinical Notifications"
        title="Notifikasi Klinikal & Amaran"
      >
        {hasCriticalUnread ? (
          <BellRing className="w-4 h-4 animate-pulse" />
        ) : (
          <Bell className="w-4 h-4" />
        )}
        {unreadCount > 0 && (
          <span
            className={`absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-extrabold flex items-center justify-center text-white shadow-xs ${
              hasCriticalUnread ? 'bg-rose-600' : 'bg-[#0B3B2C]'
            }`}
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="fixed inset-x-3 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-96 bg-white rounded-3xl border border-emerald-950/10 shadow-xl z-50 overflow-hidden">
          {/* Header */}
          <div className="px-4 py-3.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-[#F8FAF8]">
            <div>
              <h3 className="text-xs font-extrabold text-slate-900">Notifikasi Penting</h3>
              <p className="text-[11px] text-slate-500">
                {unreadCount > 0 ? `${unreadCount} amaran belum dibaca` : 'Semua amaran telah disemak'}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={onMarkAllRead}
                  className="px-2.5 py-1 rounded-xl bg-white hover:bg-[#EAF5DC] text-[#0B3B2C] border border-emerald-950/10 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <CheckCheck className="w-3.5 h-3.5" />
                  <span>Baca Semua</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1 rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-200/50 sm:hidden"
                aria-label="Close notifications"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Push Quick Activation Strip */}
          {!isSubscribed && (
            <div className="px-4 py-2.5 bg-[#EAF5DC]/80 border-b border-[#C5E875]/60 flex items-center justify-between gap-2">
              <div className="text-[11px] text-[#0D382B] font-medium leading-snug">
                {isIOSNotInstalled
                  ? 'Pasang PWA ke Home Screen iOS untuk terima Push Alert.'
                  : isPushSupported
                  ? 'Aktifkan Push Alert untuk terima amaran walaupun app ditutup.'
                  : 'Notifikasi dalam aplikasi aktif.'}
              </div>
              {isPushSupported && !isIOSNotInstalled && (
                <button
                  type="button"
                  disabled={pushBusy}
                  onClick={onSubscribePush}
                  className="px-2.5 py-1.5 rounded-xl bg-[#0B3B2C] hover:bg-[#07281E] text-white text-[11px] font-bold shrink-0 cursor-pointer disabled:opacity-60"
                >
                  {pushBusy ? '...' : 'Aktifkan'}
                </button>
              )}
            </div>
          )}

          {/* List */}
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
            {notifications.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Tiada notifikasi penting direkodkan setakat ini.
              </div>
            ) : (
              notifications.slice(0, 20).map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => {
                    if (!n.is_read) onMarkAsRead(n.id);
                    onSelectNotification(n);
                    setOpen(false);
                  }}
                  className={`w-full text-left px-4 py-3 hover:bg-[#F8FAF8] transition-colors flex items-start gap-3 cursor-pointer ${
                    !n.is_read ? 'bg-[#EAF5DC]/25' : ''
                  }`}
                >
                  <div className={`w-8 h-8 rounded-xl ${getBadgeBg(n)} flex items-center justify-center shrink-0 mt-0.5`}>
                    {getCategoryIcon(n)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-xs truncate ${
                          !n.is_read ? 'font-extrabold text-slate-900' : 'font-semibold text-slate-700'
                        }`}
                      >
                        {n.title}
                      </span>
                      {!n.is_read && (
                        <span className="w-2 h-2 rounded-full bg-rose-500 shrink-0" />
                      )}
                    </div>
                    <p className="text-[11px] text-slate-600 mt-0.5 line-clamp-2 leading-snug">
                      {n.body}
                    </p>
                    <span className="text-[10px] text-slate-400 font-medium mt-1 block">
                      {formatRelativeTime(n.created_at)}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>

          {/* Footer */}
          <div className="px-4 py-2.5 border-t border-slate-100 bg-[#F8FAF8] flex items-center justify-between gap-2 text-[11px]">
            <button
              type="button"
              disabled={pushBusy}
              onClick={onSendTest}
              className="text-[#0B3B2C] hover:underline font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3 h-3" />
              <span>Uji Notifikasi</span>
            </button>
            {onNavigateSettings && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onNavigateSettings();
                }}
                className="text-slate-500 hover:text-slate-900 font-semibold cursor-pointer"
              >
                Tetapan Push →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
