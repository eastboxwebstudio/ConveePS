import React, { useState } from 'react';
import { Download, Share, PlusSquare, Smartphone, CheckCircle2, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall.js';

interface PWAInstallButtonProps {
  variant?: 'header' | 'login' | 'card';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'header' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  const iosGuideModal = showIOSGuide && (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
      onClick={() => setShowIOSGuide(false)}
    >
      <div
        className="w-full max-w-sm rounded-3xl bg-white p-6 shadow-xl border border-emerald-950/10 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#0B3B2C] text-[#C5E875] flex items-center justify-center shrink-0">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">Install CarePulse on iOS</h3>
              <p className="text-[11px] text-slate-500">Add to your iPhone or iPad Home Screen</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowIOSGuide(false)}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-100 cursor-pointer"
            aria-label="Close installation guide"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ol className="space-y-3 text-xs text-slate-700 bg-[#F8FAF8] p-4 rounded-2xl border border-emerald-950/5">
          <li className="flex items-center gap-2.5">
            <span className="w-5 h-5 rounded-full bg-[#C5E875] text-[#0D382B] font-bold flex items-center justify-center text-[11px] shrink-0">
              1
            </span>
            <span>
              Tap the <strong className="inline-flex items-center gap-1 text-slate-900"><Share className="w-3.5 h-3.5 text-[#0B3B2C]" /> Share</strong> button in Safari&apos;s toolbar.
            </span>
          </li>
          <li className="flex items-center gap-2.5">
            <span className="w-5 h-5 rounded-full bg-[#C5E875] text-[#0D382B] font-bold flex items-center justify-center text-[11px] shrink-0">
              2
            </span>
            <span>
              Scroll down and tap <strong className="inline-flex items-center gap-1 text-slate-900"><PlusSquare className="w-3.5 h-3.5 text-[#0B3B2C]" /> Add to Home Screen</strong>.
            </span>
          </li>
          <li className="flex items-center gap-2.5">
            <span className="w-5 h-5 rounded-full bg-[#C5E875] text-[#0D382B] font-bold flex items-center justify-center text-[11px] shrink-0">
              3
            </span>
            <span>
              Tap <strong className="text-slate-900">Add</strong> to launch CarePulse full-screen.
            </span>
          </li>
        </ol>

        <button
          type="button"
          onClick={() => setShowIOSGuide(false)}
          className="w-full py-2.5 rounded-2xl bg-[#0B3B2C] hover:bg-[#07281E] text-white text-xs font-semibold transition-colors cursor-pointer"
        >
          Got It
        </button>
      </div>
    </div>
  );

  // Settings card variant
  if (variant === 'card') {
    if (isInstalled) {
      return (
        <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs flex items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-2xl bg-[#EAF5DC] text-[#0B3B2C] flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-slate-900 text-sm">CarePulse App Installed</h3>
              <p className="text-slate-500 mt-0.5">Running in standalone app mode on this device.</p>
            </div>
          </div>
          <span className="px-3 py-1 rounded-full bg-[#C5E875] text-[#0D382B] font-bold text-[11px] shrink-0">
            Active PWA
          </span>
        </div>
      );
    }

    if (isInstallable || isIOS) {
      return (
        <>
          <div className="p-6 bg-white rounded-3xl border border-emerald-950/5 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs">
            <div className="flex items-center gap-3.5">
              <div className="w-10 h-10 rounded-2xl bg-[#0B3B2C] text-[#C5E875] flex items-center justify-center shrink-0">
                <Smartphone className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 text-sm">Install CarePulse App</h3>
                <p className="text-slate-500 mt-0.5">
                  Install on your ward tablet, phone, or desktop for quick full-screen launch.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={isInstallable ? install : () => setShowIOSGuide(true)}
              className="px-4 py-2.5 rounded-2xl bg-[#0B3B2C] hover:bg-[#07281E] text-white font-semibold flex items-center justify-center gap-2 shadow-xs transition-colors shrink-0 cursor-pointer"
            >
              <Download className="w-4 h-4 text-[#C5E875]" />
              <span>{isIOS && !isInstallable ? 'How to Install' : 'Install App'}</span>
            </button>
          </div>
          {iosGuideModal}
        </>
      );
    }

    return null;
  }

  // Hide header/login install prompt when already running in standalone mode
  if (isInstalled) {
    return null;
  }

  // Login variant
  if (variant === 'login') {
    if (!isInstallable && !isIOS) return null;
    return (
      <>
        <button
          type="button"
          onClick={isInstallable ? install : () => setShowIOSGuide(true)}
          className="w-full py-2.5 px-4 rounded-2xl bg-white hover:bg-[#EAF5DC] text-[#0B3B2C] border border-emerald-950/10 font-semibold text-xs transition-colors shadow-2xs flex items-center justify-center gap-2 cursor-pointer"
        >
          <Download className="w-4 h-4 text-[#0B3B2C]" />
          <span>{isIOS && !isInstallable ? 'Install CarePulse on iPhone / iPad' : 'Install CarePulse App'}</span>
        </button>
        {iosGuideModal}
      </>
    );
  }

  // Default header variant
  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="flex items-center gap-1.5 px-3 py-2 rounded-2xl bg-[#0B3B2C] hover:bg-[#07281E] text-white text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
        title="Install Convee CarePulse App"
      >
        <Download className="w-3.5 h-3.5 text-[#C5E875]" />
        <span className="hidden sm:inline">Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="flex items-center gap-1.5 px-3 py-2 rounded-2xl bg-white hover:bg-[#EAF5DC] text-[#0B3B2C] border border-emerald-950/10 text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
          title="Install on iPhone / iPad"
        >
          <Download className="w-3.5 h-3.5 text-[#0B3B2C]" />
          <span className="hidden sm:inline">Install</span>
        </button>
        {iosGuideModal}
      </>
    );
  }

  return null;
};
