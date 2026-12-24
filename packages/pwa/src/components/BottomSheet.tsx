import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}

export const BottomSheet: React.FC<BottomSheetProps> = ({
  open,
  onClose,
  title,
  subtitle,
  children,
}) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;

  const sheet = (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end bg-slate-950/45 dark:bg-black/75 backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[430px] mx-auto rounded-t-[28px] bg-white border-t border-x border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] shadow-2xl animate-sheet-up max-h-[88dvh] flex flex-col overflow-hidden">
        {/* Grab handle */}
        <div className="pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1 rounded-full bg-slate-300 dark:bg-white/20" />
        </div>

        {/* Header */}
        <div className="px-5 pt-2 pb-3 flex items-start justify-between gap-3 border-b border-slate-200/60 dark:border-white/[0.06] shrink-0">
          <div className="min-w-0">
            <h3 className="text-[17px] font-semibold text-slate-950 dark:text-white tracking-tight">{title}</h3>
            {subtitle && <p className="text-[13px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-11 h-11 -mr-1.5 -mt-1 rounded-full bg-slate-100 active:bg-slate-200 text-slate-600 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-300 flex items-center justify-center shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 pt-4 pb-6 safe-bottom scroll-y-touch">{children}</div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheet, document.body) : sheet;
};

interface ConfirmSheetProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
}

export const ConfirmSheet: React.FC<ConfirmSheetProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
}) => {
  return (
    <BottomSheet open={open} onClose={onClose} title={title}>
      <p className="text-[14px] text-slate-700 dark:text-slate-300 leading-relaxed mb-5">{description}</p>
      <div className="space-y-2.5">
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={`w-full h-12 rounded-2xl font-semibold text-[15px] transition active:scale-[0.98] disabled:opacity-50 ${
            destructive
              ? 'bg-rose-600 active:bg-rose-700 dark:bg-rose-500 dark:active:bg-rose-600 text-white'
              : 'bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950'
          }`}
        >
          {busy ? 'Working…' : confirmLabel}
        </button>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="w-full h-12 rounded-2xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.07] dark:active:bg-white/[0.12] dark:text-slate-200 font-medium text-[15px] transition"
        >
          {cancelLabel}
        </button>
      </div>
    </BottomSheet>
  );
};
