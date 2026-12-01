import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext.js';
import { apiChangePasscode } from '../lib/api.js';
import { Settings, KeyRound, Shield, Check, Building2, CheckCircle, BellRing, BellOff, Send, Smartphone } from 'lucide-react';
import { PWAInstallButton } from './PWAInstallButton.js';

export interface SettingsPushProps {
  isPushSupported: boolean;
  permission: NotificationPermission;
  isSubscribed: boolean;
  isIOSNotInstalled: boolean;
  pushBusy: boolean;
  pushMessage: string | null;
  pushError: string | null;
  pushStats: { subscribedDevicesCount: number; userSubscribedCount: number };
  onSubscribe: () => Promise<boolean>;
  onUnsubscribe: () => Promise<boolean>;
  onSendTest: (scope?: 'self' | 'all') => Promise<boolean>;
}

export const SettingsView: React.FC<{ pushProps?: SettingsPushProps }> = ({ pushProps }) => {
  const { user } = useAuth();
  const [currentPasscode, setCurrentPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleChangePasscode(e: React.FormEvent) {
    e.preventDefault();
    setMessage(null);
    setError(null);

    if (newPasscode !== confirmPasscode) {
      setError('New passcode and confirmation do not match.');
      return;
    }

    if (newPasscode.length < 6) {
      setError('Passcode must be at least 6 characters.');
      return;
    }

    try {
      setLoading(true);
      await apiChangePasscode(currentPasscode, newPasscode);
      setMessage('Passcode successfully updated.');
      setCurrentPasscode('');
      setNewPasscode('');
      setConfirmPasscode('');
    } catch (err: any) {
      setError(err.message || 'Failed to update passcode.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div className="p-5 bg-white rounded-3xl border border-emerald-950/5 shadow-xs flex items-center gap-3.5">
        <div className="w-10 h-10 rounded-2xl bg-[#EAF5DC] text-[#0B3B2C] flex items-center justify-center">
          <Settings className="w-5 h-5 stroke-[2.5]" />
        </div>
        <div>
          <h2 className="text-base font-bold text-slate-900 tracking-tight">Profile & Account Security Settings</h2>
          <p className="text-xs text-slate-500 mt-0.5">Staff account configuration and personal passcode management.</p>
        </div>
      </div>

      {/* Account Info Card */}
      <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs space-y-4 text-xs">
        <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
          <Shield className="w-4 h-4 text-[#0B3B2C]" />
          Current User Information
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
          <div className="p-3 bg-[#F8FAF8] rounded-2xl">
            <span className="text-slate-400 block text-[11px] font-semibold">Full Name:</span>
            <span className="font-bold text-slate-800 text-xs mt-0.5 block">{user?.full_name}</span>
          </div>

          <div className="p-3 bg-[#F8FAF8] rounded-2xl">
            <span className="text-slate-400 block text-[11px] font-semibold">Username:</span>
            <span className="font-mono font-bold text-slate-800 text-xs mt-0.5 block">{user?.username}</span>
          </div>

          <div className="p-3 bg-[#F8FAF8] rounded-2xl">
            <span className="text-slate-400 block text-[11px] font-semibold">System Role:</span>
            <span className="inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-[#EAF5DC] text-[#0B3B2C] mt-0.5">
              {user?.role === 'admin' ? 'Administrator' : 'Staff Nurse'}
            </span>
          </div>

          <div className="p-3 bg-[#F8FAF8] rounded-2xl">
            <span className="text-slate-400 block text-[11px] font-semibold">Care Facility:</span>
            <span className="font-bold text-slate-800 text-xs mt-0.5 block">Convee Care Centre</span>
          </div>
        </div>
      </div>

      {/* Change Passcode Form */}
      <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs space-y-4 text-xs">
        <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[#0B3B2C]" />
          Change Passcode
        </h3>

        {message && (
          <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-800 font-medium flex items-center gap-2">
            <CheckCircle className="w-4 h-4 text-emerald-600" />
            <span>{message}</span>
          </div>
        )}

        {error && (
          <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl text-rose-800 font-medium">
            {error}
          </div>
        )}

        <form onSubmit={handleChangePasscode} className="space-y-3.5 max-w-md">
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Current Passcode *</label>
            <input
              type="password"
              required
              value={currentPasscode}
              onChange={(e) => setCurrentPasscode(e.target.value)}
              className="w-full px-3.5 py-2 rounded-2xl border border-emerald-950/10 font-mono text-xs focus:outline-hidden focus:ring-1 focus:ring-[#0B3B2C] bg-[#F8FAF8]"
            />
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-700">New Passcode *</label>
            <input
              type="password"
              required
              minLength={6}
              value={newPasscode}
              onChange={(e) => setNewPasscode(e.target.value)}
              className="w-full px-3.5 py-2 rounded-2xl border border-emerald-950/10 font-mono text-xs focus:outline-hidden focus:ring-1 focus:ring-[#0B3B2C] bg-[#F8FAF8]"
            />
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-700">Confirm New Passcode *</label>
            <input
              type="password"
              required
              minLength={6}
              value={confirmPasscode}
              onChange={(e) => setConfirmPasscode(e.target.value)}
              className="w-full px-3.5 py-2 rounded-2xl border border-emerald-950/10 font-mono text-xs focus:outline-hidden focus:ring-1 focus:ring-[#0B3B2C] bg-[#F8FAF8]"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="mt-2 px-5 py-2.5 rounded-2xl bg-[#0B3B2C] hover:bg-[#07281E] text-white font-semibold flex items-center gap-2 shadow-xs transition-colors"
          >
            <Check className="w-4 h-4 text-[#C5E875]" />
            <span>{loading ? 'Updating...' : 'Update Passcode'}</span>
          </button>
        </form>
      </div>

      {/* Facility Configuration Info */}
      <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs space-y-4 text-xs">
        <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
          <Building2 className="w-4 h-4 text-[#0B3B2C]" />
          Ward Zones & Schedule Configuration
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-slate-600 pt-1">
          <div className="p-4 bg-[#F8FAF8] rounded-2xl border border-emerald-950/5">
            <div className="font-bold text-slate-900 mb-1.5">Capacity & Care Zones (30 Beds):</div>
            <ul className="list-disc list-inside space-y-1 text-slate-500">
              <li><strong className="text-slate-800">Male Ward</strong>: 15 Beds (Bed L-01 to L-15)</li>
              <li><strong className="text-slate-800">Female Ward</strong>: 15 Beds (Bed P-01 to P-15)</li>
            </ul>
          </div>

          <div className="p-4 bg-[#F8FAF8] rounded-2xl border border-emerald-950/5">
            <div className="font-bold text-slate-900 mb-1.5">Shift Timings:</div>
            <ul className="list-disc list-inside space-y-1 text-slate-500">
              <li><strong className="text-slate-800">Morning Shift</strong>: 7:00am – 5:00pm [Mandatory Vitals]</li>
              <li><strong className="text-slate-800">Afternoon Shift</strong>: 2:00pm – 12:00am [Care & Meds]</li>
              <li><strong className="text-slate-800">Night Shift</strong>: 9:00pm – 7:00am [Mandatory Vitals]</li>
            </ul>
          </div>
        </div>
      </div>

      <PWAInstallButton variant="card" />

      {/* Push Notifications & Clinical Alerts Card */}
      {pushProps && (
        <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs space-y-4 text-xs">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-[#EAF5DC] text-[#0B3B2C] flex items-center justify-center shrink-0">
                <BellRing className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 text-sm">Clinical Alerts &amp; Web Push Notifications</h3>
                <p className="text-slate-500 mt-0.5">
                  Terima amaran terus untuk kes Red Alert, penolakan ubat, stok inventori rendah, dan ketibaan pelawat.
                </p>
              </div>
            </div>
            <span
              className={`px-2.5 py-1 rounded-full text-[11px] font-bold shrink-0 ${
                pushProps.isSubscribed
                  ? 'bg-[#C5E875] text-[#0D382B]'
                  : 'bg-slate-100 text-slate-600'
              }`}
            >
              {pushProps.isSubscribed ? 'Push Aktif' : 'Belum Aktif'}
            </span>
          </div>

          {pushProps.isIOSNotInstalled && (
            <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2.5">
              <Smartphone className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <strong>Perhatian Pengguna iPhone / iPad:</strong> iOS hanya membenarkan Web Push selepas anda memasang aplikasi ini ke <em>Home Screen</em> (Share → Add to Home Screen) dan membukanya daripada ikon Home Screen.
              </div>
            </div>
          )}

          {pushProps.pushMessage && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-800 font-medium flex items-center gap-2">
              <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{pushProps.pushMessage}</span>
            </div>
          )}

          {pushProps.pushError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl text-rose-800 font-medium">
              {pushProps.pushError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            {pushProps.isSubscribed ? (
              <button
                type="button"
                disabled={pushProps.pushBusy}
                onClick={pushProps.onUnsubscribe}
                className="px-4 py-2.5 rounded-2xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
              >
                <BellOff className="w-4 h-4 text-slate-600" />
                <span>{pushProps.pushBusy ? 'Memproses...' : 'Matikan Push pada Peranti Ini'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={pushProps.pushBusy || !pushProps.isPushSupported || pushProps.isIOSNotInstalled}
                onClick={pushProps.onSubscribe}
                className="px-4 py-2.5 rounded-2xl bg-[#0B3B2C] hover:bg-[#07281E] text-white font-semibold flex items-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                <BellRing className="w-4 h-4 text-[#C5E875]" />
                <span>{pushProps.pushBusy ? 'Mengaktifkan...' : 'Aktifkan Push pada Peranti Ini'}</span>
              </button>
            )}

            <button
              type="button"
              disabled={pushProps.pushBusy}
              onClick={() => pushProps.onSendTest('self')}
              className="px-4 py-2.5 rounded-2xl bg-[#EAF5DC] hover:bg-[#d8eec0] text-[#0B3B2C] font-semibold flex items-center gap-2 border border-emerald-950/10 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
              <span>Hantar Notifikasi Ujian</span>
            </button>

            {user?.role === 'admin' && (
              <button
                type="button"
                disabled={pushProps.pushBusy}
                onClick={() => pushProps.onSendTest('all')}
                className="px-4 py-2.5 rounded-2xl bg-white hover:bg-slate-50 text-slate-700 font-semibold flex items-center gap-2 border border-slate-200 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Send className="w-4 h-4 text-[#0B3B2C]" />
                <span>Siar Ujian ke Semua Staf ({pushProps.pushStats.subscribedDevicesCount} peranti)</span>
              </button>
            )}
          </div>
        </div>
      )}

    </div>
  );
};

