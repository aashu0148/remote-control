import React from 'react';
import { Check, Moon, Smartphone, Sun } from 'lucide-react';
import { useAppRoute, useRouter } from '../router';
import { type ThemePreference, useTheme } from '../theme';
import { BottomSheet } from './BottomSheet';

const THEME_OPTIONS: Array<{
  id: ThemePreference;
  label: string;
  description: string;
  icon: typeof Sun;
}> = [
  {
    id: 'light',
    label: 'Light',
    description: 'High-contrast daylight appearance for outdoor readability',
    icon: Sun,
  },
  {
    id: 'dark',
    label: 'Dark',
    description: 'Low-glare dark canvas for dim rooms and night use',
    icon: Moon,
  },
  {
    id: 'system',
    label: 'System',
    description: 'Automatically matches your phone display setting',
    icon: Smartphone,
  },
];

export const ThemeSheet: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const { preference, resolved, setPreference } = useTheme();

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Appearance"
      subtitle={
        preference === 'system'
          ? `Following phone setting (currently ${resolved === 'light' ? 'Light' : 'Dark'})`
          : `Using ${preference === 'light' ? 'Light' : 'Dark'} mode`
      }
    >
      <div className="space-y-2.5">
        {THEME_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = preference === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setPreference(opt.id);
                onClose();
              }}
              aria-pressed={active}
              className={`w-full min-h-[60px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition active:scale-[0.985] ${
                active
                  ? 'bg-emerald-50 border-emerald-400/70 text-slate-950 dark:bg-emerald-500/14 dark:border-emerald-500/40 dark:text-white'
                  : 'bg-[#f5f6f8] border-slate-200/80 text-slate-800 active:bg-slate-200/70 dark:bg-[#181c26] dark:border-white/[0.07] dark:text-slate-200 dark:active:bg-[#222836]'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${
                    active
                      ? 'bg-emerald-600/12 border-emerald-500/35 text-emerald-700 dark:bg-emerald-500/20 dark:border-emerald-500/40 dark:text-emerald-300'
                      : 'bg-white border-slate-200/90 text-slate-600 dark:bg-[#0f131a] dark:border-white/[0.08] dark:text-slate-400'
                  }`}
                >
                  <Icon className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-[15px] font-semibold leading-tight">{opt.label}</div>
                  <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
                    {opt.description}
                  </div>
                </div>
              </div>
              {active && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
            </button>
          );
        })}
      </div>
    </BottomSheet>
  );
};

export const ThemeToggleButton: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { preference, resolved } = useTheme();
  const router = useRouter();
  const route = useAppRoute();
  const open = route.sheet?.kind === 'theme';

  const label =
    preference === 'system'
      ? `Theme: System (${resolved === 'light' ? 'Light' : 'Dark'})`
      : `Theme: ${preference === 'light' ? 'Light' : 'Dark'}`;

  return (
    <>
      <button
        type="button"
        onClick={() => router.openSheet({ kind: 'theme' })}
        aria-label={`${label}. Tap to change theme`}
        className={`w-11 h-11 rounded-xl border flex items-center justify-center shrink-0 transition active:scale-95 bg-slate-100 border-slate-200/90 text-slate-700 active:bg-slate-200 dark:bg-white/[0.06] dark:border-white/[0.09] dark:text-slate-200 dark:active:bg-white/[0.12] ${className}`}
      >
        {resolved === 'light' ? (
          <Sun className="w-5 h-5 text-amber-600" />
        ) : (
          <Moon className="w-5 h-5 text-slate-200" />
        )}
      </button>
      <ThemeSheet open={open} onClose={() => router.closeSheet()} />
    </>
  );
};

export const ThemeSegmentedControl: React.FC = () => {
  const { preference, resolved, setPreference } = useTheme();

  return (
    <div className="rounded-2xl bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-[15px] font-semibold text-slate-950 dark:text-white">Appearance</div>
          <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5">
            {preference === 'system'
              ? `Following system · currently ${resolved === 'light' ? 'Light' : 'Dark'}`
              : preference === 'light'
                ? 'High-contrast light mode for daylight'
                : 'Dark mode for low-light environments'}
          </div>
        </div>
      </div>

      <div
        role="radiogroup"
        aria-label="Color theme"
        className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#eef0f4] dark:bg-[#181c26]"
      >
        {THEME_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = preference === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setPreference(opt.id)}
              className={`min-h-[44px] px-2 rounded-xl text-[13px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-95 ${
                active
                  ? 'bg-white text-slate-950 shadow-xs dark:bg-[#252b3b] dark:text-white dark:shadow-none'
                  : 'text-slate-600 active:bg-black/[0.04] dark:text-slate-400 dark:active:bg-white/[0.06]'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
