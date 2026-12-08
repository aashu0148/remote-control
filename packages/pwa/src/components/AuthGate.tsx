import React, { useState } from 'react';
import { Eye, EyeOff, Fingerprint, Info, KeyRound, Laptop, ShieldCheck } from 'lucide-react';
import { api, formatPasskeyError } from '../api';
import type { AuthStatus } from '../types';
import { ThemeToggleButton } from './ThemeControl';

interface Props {
  authStatus: AuthStatus;
  onAuthenticated: () => void;
}

const dismissKeyForHost = (host: string) => `steward.passkeyPromptDismissed.${host}`;

function isPromptDismissed(host: string): boolean {
  try {
    return Boolean(host && window.localStorage.getItem(dismissKeyForHost(host)) === '1');
  } catch {
    return false;
  }
}

function markPromptDismissed(host: string): void {
  try {
    if (host) window.localStorage.setItem(dismissKeyForHost(host), '1');
  } catch {
    // ignore storage errors
  }
}

export const AuthGate: React.FC<Props> = ({ authStatus, onAuthenticated }) => {
  const [pairingCode, setPairingCode] = useState('');
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [offerPasskeyMode, setOfferPasskeyMode] = useState<null | 'paired' | 'unlocked'>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const platformLabel = authStatus.platform === 'darwin' ? 'macOS' : 'Linux';
  const currentHost = authStatus.currentRpId || (typeof window !== 'undefined' ? window.location.hostname : '');
  const browserCanPasskey =
    typeof window !== 'undefined' && window.isSecureContext && typeof PublicKeyCredential !== 'undefined';
  const canUsePasskeyHere = browserCanPasskey && authStatus.passkeySupportedOrigin !== false;
  const hasOtherDomainPasskeys = !authStatus.hasPasskey && (authStatus.totalPasskeyCount ?? 0) > 0;

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pairingCode.replace(/\D/g, '').trim();
    if (cleaned.length < 4) {
      setError('Enter the 6-digit pairing code shown on your host.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await api.pair(cleaned, passcode);
      if (canUsePasskeyHere) {
        setOfferPasskeyMode('paired');
      } else {
        onAuthenticated();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed');
    } finally {
      setBusy(false);
    }
  };

  const handleEnrollPasskey = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.registerPasskey();
      onAuthenticated();
    } catch (err) {
      setError(formatPasskeyError(err, 'register', currentHost));
    } finally {
      setBusy(false);
    }
  };

  const handleSkipPasskeyOffer = () => {
    if (offerPasskeyMode === 'unlocked') {
      markPromptDismissed(currentHost);
    }
    onAuthenticated();
  };

  const handlePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.loginPasscode(passcode);
      if (
        canUsePasskeyHere &&
        !authStatus.hasPasskey &&
        !authStatus.isEphemeralOrigin &&
        !isPromptDismissed(currentHost)
      ) {
        setOfferPasskeyMode('unlocked');
      } else {
        onAuthenticated();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid passcode');
    } finally {
      setBusy(false);
    }
  };

  const handlePasskey = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.loginPasskey();
      onAuthenticated();
    } catch (err) {
      setError(formatPasskeyError(err, 'login', currentHost));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-[100dvh] w-full max-w-[430px] mx-auto bg-[#f5f6f8] dark:bg-[#090b0f] flex flex-col justify-between px-6 safe-top safe-bottom scroll-y-touch relative overflow-x-hidden">
      {/* Top-right theme switcher for outdoor daylight readability before unlock */}
      <div className="absolute right-4 safe-top top-2 z-20">
        <ThemeToggleButton className="bg-white border-slate-200/90 shadow-xs dark:bg-white/[0.06] dark:border-white/[0.09] dark:shadow-none" />
      </div>

      {/* Ambient subtle emerald glow */}
      <div
        className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-80 h-80 rounded-full opacity-15 dark:opacity-20 blur-3xl"
        style={{ background: 'radial-gradient(circle, #10b981 0%, transparent 70%)' }}
      />

      {/* Brand Hero */}
      <div className="pt-12 pb-6 flex flex-col items-center text-center relative z-10">
        <div className="w-16 h-16 rounded-[20px] bg-gradient-to-br from-emerald-500/15 to-emerald-500/5 border border-emerald-400/60 shadow-[0_8px_28px_rgba(16,185,129,0.14)] text-emerald-700 dark:from-emerald-500/20 dark:to-emerald-500/5 dark:border-emerald-500/30 dark:shadow-[0_0_40px_rgba(16,185,129,0.18)] dark:text-emerald-400 flex items-center justify-center mb-5">
          <svg viewBox="0 0 18 18" className="w-9 h-9" fill="none" aria-hidden="true">
            <path
              d="M4.5 11.8 C7.5 13.8, 10.5 4.2, 13.5 6.2"
              stroke="currentColor"
              strokeOpacity="0.55"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <path
              d="M3 5.8 C7.5 2.2, 10.5 15.8, 15 12.2"
              stroke="currentColor"
              strokeWidth="2.0"
              strokeLinecap="round"
            />
          </svg>
        </div>

        <h1 className="text-[28px] font-bold tracking-tight text-slate-950 dark:text-white">Steward</h1>
        <p className="text-[14px] text-slate-600 dark:text-slate-400 mt-1">Your personal home operator</p>

        <div className="mt-4 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white border border-slate-200/90 shadow-xs text-[13px] text-slate-700 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-300">
          <span className="w-2 h-2 rounded-full bg-emerald-500 dark:bg-emerald-400" />
          <Laptop className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
          <span className="font-medium truncate max-w-[180px]">{authStatus.hostname}</span>
          <span className="text-slate-400 dark:text-slate-500">·</span>
          <span className="text-slate-500 dark:text-slate-400">{platformLabel}</span>
        </div>
      </div>

      {/* Interactive Auth Area (thumb-zone) */}
      <div className="pb-6 relative z-10">
        {offerPasskeyMode ? (
          <div className="space-y-4">
            <div className="rounded-2xl bg-emerald-50 border border-emerald-300/80 dark:bg-emerald-500/10 dark:border-emerald-500/30 p-4 flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-[14px] text-emerald-950 dark:text-emerald-100 leading-snug space-y-1">
                <div>
                  {offerPasskeyMode === 'paired' ? (
                    <>
                      Paired with <strong className="font-semibold">{authStatus.hostname}</strong>. Turn on Face ID / Passkey for instant one-tap unlock.
                    </>
                  ) : (
                    <>
                      Save a Face ID / Passkey for <strong className="font-semibold break-all">{currentHost}</strong> so you can unlock in one tap next time.
                    </>
                  )}
                </div>
                {authStatus.isEphemeralOrigin && (
                  <p className="text-[12.5px] text-emerald-800/90 dark:text-emerald-200/80">
                    Note: Quick Tunnel URLs change when restarted. For a permanent passkey, use a Cloudflare Named Tunnel.
                  </p>
                )}
              </div>
            </div>

            {error && (
              <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px] leading-snug">
                {error}
              </div>
            )}

            <button
              type="button"
              onClick={handleEnrollPasskey}
              disabled={busy}
              className="w-full h-14 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-[0.98] disabled:opacity-50 font-semibold text-[16px] flex items-center justify-center gap-2.5 transition"
            >
              <Fingerprint className="w-5 h-5" />
              {busy ? 'Setting up…' : 'Enable Face ID / Passkey'}
            </button>

            <button
              type="button"
              onClick={handleSkipPasskeyOffer}
              className="w-full h-12 rounded-2xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-700 dark:bg-[#161b24] dark:border-transparent dark:active:bg-[#1e2532] dark:text-slate-300 text-[15px] font-medium transition"
            >
              Skip for now
            </button>
          </div>
        ) : !authStatus.paired ? (
          <form onSubmit={handlePair} className="space-y-4">
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs text-slate-700 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-300 p-4 text-[13px] leading-relaxed">
              Open <strong className="text-slate-950 dark:text-white font-medium">Steward</strong> in your Mac menu bar to copy your 6-digit pairing code, then choose a backup passcode.
            </div>

            <div>
              <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-2">
                6-Digit Pairing Code
              </label>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={pairingCode}
                onChange={(e) => setPairingCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full h-14 rounded-2xl bg-white border border-slate-300 px-4 text-center text-[24px] font-mono tracking-[0.4em] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#0f131a] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-600 dark:focus:border-emerald-500"
                required
              />
            </div>

            <div>
              <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-2">
                Backup Passcode
              </label>
              <div className="relative">
                <input
                  type={showPasscode ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="At least 4 characters"
                  className="w-full h-13 rounded-2xl bg-white border border-slate-300 pl-4 pr-12 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#0f131a] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPasscode((v) => !v)}
                  aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-xl flex items-center justify-center text-slate-500 active:text-slate-900 dark:text-slate-400 dark:active:text-white"
                >
                  {showPasscode ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>

            {error && (
              <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px] leading-snug">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full h-14 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-[0.98] disabled:opacity-50 font-semibold text-[16px] transition mt-2"
            >
              {busy ? 'Pairing…' : 'Pair & Connect'}
            </button>
          </form>
        ) : (
          <div className="space-y-4">
            {authStatus.hasPasskey && canUsePasskeyHere && (
              <>
                <button
                  type="button"
                  onClick={handlePasskey}
                  disabled={busy}
                  className="w-full h-14 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-[0.98] disabled:opacity-50 font-semibold text-[16px] flex items-center justify-center gap-2.5 transition shadow-[0_8px_24px_rgba(16,185,129,0.22)]"
                >
                  <Fingerprint className="w-5 h-5" />
                  Unlock with Face ID
                </button>

                <div className="flex items-center gap-3 py-1">
                  <div className="flex-1 h-px bg-slate-200 dark:bg-white/[0.08]" />
                  <span className="text-[12px] text-slate-500 font-medium">Or passcode</span>
                  <div className="flex-1 h-px bg-slate-200 dark:bg-white/[0.08]" />
                </div>
              </>
            )}

            {hasOtherDomainPasskeys && (
              <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs text-slate-700 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-300 px-3.5 py-3 text-[13px] leading-snug flex items-start gap-2.5">
                <Info className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  {authStatus.isEphemeralOrigin
                    ? 'Quick Tunnel URL changed — passkeys are tied to the domain. Unlock with your passcode (or switch to a Named Tunnel for permanent Face ID).'
                    : authStatus.passkeySupportedOrigin === false
                      ? 'Passkeys require HTTPS on a domain name. Unlock with your passcode here.'
                      : `No passkey is registered for ${currentHost} yet. Unlock with your passcode to add Face ID / Passkey for this address.`}
                </span>
              </div>
            )}

            <form onSubmit={handlePasscode} className="space-y-3.5">
              <div className="relative">
                <KeyRound className="w-5 h-5 text-slate-400 dark:text-slate-500 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type={showPasscode ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="Enter passcode"
                  className="w-full h-13 rounded-2xl bg-white border border-slate-300 pl-12 pr-12 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#0f131a] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPasscode((v) => !v)}
                  aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-xl flex items-center justify-center text-slate-500 active:text-slate-900 dark:text-slate-400 dark:active:text-white"
                >
                  {showPasscode ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>

              {error && (
                <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px] leading-snug">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className={`w-full h-13 rounded-2xl font-semibold text-[16px] transition active:scale-[0.98] disabled:opacity-50 ${
                  authStatus.hasPasskey && canUsePasskeyHere
                    ? 'bg-white active:bg-slate-100 border border-slate-300 text-slate-900 dark:bg-[#161b24] dark:active:bg-[#1e2532] dark:border-white/[0.08] dark:text-white'
                    : 'bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 shadow-[0_8px_24px_rgba(16,185,129,0.22)]'
                }`}
              >
                {busy ? 'Unlocking…' : 'Unlock Steward'}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
