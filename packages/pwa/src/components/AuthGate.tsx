import React, { useState } from 'react';
import { Fingerprint, KeyRound, Smartphone } from 'lucide-react';
import { api } from '../api';
import type { AuthStatus } from '../types';

interface Props {
  authStatus: AuthStatus;
  onAuthenticated: () => void;
}

export const AuthGate: React.FC<Props> = ({ authStatus, onAuthenticated }) => {
  const [pairingCode, setPairingCode] = useState('');
  const [passcode, setPasscode] = useState('');
  const [pairedOfferPasskey, setPairedOfferPasskey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.pair(pairingCode, passcode);
      if (typeof PublicKeyCredential !== 'undefined') {
        setPairedOfferPasskey(true);
      } else {
        onAuthenticated();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed');
    } finally {
      setBusy(false);
    }
  };

  const handleEnrollPasskeyAfterPair = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.registerPasskey();
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey setup skipped or failed');
    } finally {
      setBusy(false);
    }
  };

  const handlePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.loginPasscode(passcode);
      onAuthenticated();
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
      setError(err instanceof Error ? err.message : 'Passkey authentication cancelled or failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-full flex flex-col items-center justify-center px-5 py-8 bg-[#0b0f17]">
      <div className="w-full max-w-sm rounded-2xl bg-[#111827] border border-slate-800 p-6 shadow-2xl">
        <div className="flex items-center gap-3 mb-5">
          <div className="h-11 w-11 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <svg viewBox="0 0 18 18" className="w-6 h-6" fill="none" aria-hidden="true">
              <path d="M4.5 11.8 C7.5 13.8, 10.5 4.2, 13.5 6.2" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.25" strokeLinecap="round" />
              <path d="M3 5.8 C7.5 2.2, 10.5 15.8, 15 12.2" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" />
            </svg>
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">Steward</h1>
            <p className="text-xs text-slate-400">
              {authStatus.hostname} · {authStatus.platform}
            </p>
          </div>
        </div>

        {pairedOfferPasskey ? (
          <div className="space-y-3">
            <div className="rounded-xl bg-emerald-950/40 border border-emerald-500/40 p-3 text-xs text-emerald-200">
              Paired with <strong>{authStatus.hostname}</strong>! Enable Face ID / Passkey for instant one-tap unlock?
            </div>
            {error && <p className="text-xs text-rose-400">{error}</p>}
            <button
              type="button"
              onClick={handleEnrollPasskeyAfterPair}
              disabled={busy}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold text-sm flex items-center justify-center gap-2"
            >
              <Fingerprint className="w-5 h-5" />
              {busy ? 'Setting up…' : 'Enable Face ID / Passkey'}
            </button>
            <button
              type="button"
              onClick={onAuthenticated}
              className="w-full py-2.5 rounded-xl bg-slate-800 text-slate-300 text-xs font-medium"
            >
              Skip for now
            </button>
          </div>
        ) : !authStatus.paired ? (
          <form onSubmit={handlePair} className="space-y-4">
            <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 text-xs text-slate-300 flex gap-2.5">
              <Smartphone className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>Enter the 6-digit pairing code printed on your host terminal and set a backup passcode.</span>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Host Pairing Code</label>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={pairingCode}
                onChange={(e) => setPairingCode(e.target.value)}
                placeholder="6-digit code"
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2.5 text-base tracking-widest text-white placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
                required
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Set Passcode</label>
              <input
                type="password"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                placeholder="At least 4 characters"
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2.5 text-base text-white placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
                required
              />
            </div>
            {error && <p className="text-xs text-rose-400">{error}</p>}
            <button
              type="submit"
              disabled={busy}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold text-sm transition"
            >
              {busy ? 'Pairing…' : 'Pair & Connect'}
            </button>
          </form>
        ) : (
          <div className="space-y-4">
            {authStatus.hasPasskey && (
              <button
                type="button"
                onClick={handlePasskey}
                disabled={busy}
                className="w-full py-3.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold text-sm flex items-center justify-center gap-2 transition"
              >
                <Fingerprint className="w-5 h-5" />
                Unlock with Face ID / Passkey
              </button>
            )}

            <form onSubmit={handlePasscode} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-400 mb-1.5">
                  {authStatus.hasPasskey ? 'Or enter passcode' : 'Enter Passcode to Connect'}
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-500 absolute left-3.5 top-3.5" />
                  <input
                    type="password"
                    value={passcode}
                    onChange={(e) => setPasscode(e.target.value)}
                    placeholder="Passcode"
                    className="w-full rounded-xl bg-slate-950 border border-slate-700 pl-10 pr-3.5 py-2.5 text-base text-white placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
                    required
                  />
                </div>
              </div>
              {error && <p className="text-xs text-rose-400">{error}</p>}
              <button
                type="submit"
                disabled={busy}
                className={`w-full py-3 rounded-xl font-semibold text-sm transition ${
                  authStatus.hasPasskey
                    ? 'bg-slate-800 hover:bg-slate-700 text-slate-100'
                    : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                }`}
              >
                {busy ? 'Connecting…' : 'Connect'}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
