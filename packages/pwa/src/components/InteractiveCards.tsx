import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Info,
  ListChecks,
  MessageSquarePlus,
  Send,
  Sparkles,
} from 'lucide-react';
import { relativeTimeUntil } from '../api';
import type {
  InteractivePrompt,
  ProactiveAlert,
  SuggestedAction,
  TaskUpdateSummary,
} from '../types';

interface QuestionCardProps {
  prompt: InteractivePrompt;
  disabled?: boolean;
  onSubmitAnswer: (payload: {
    selectedOptionIds: string[];
    customAnswer?: string;
    displayText: string;
  }) => void;
}

export const InteractiveQuestionCard: React.FC<QuestionCardProps> = ({
  prompt,
  disabled = false,
  onSubmitAnswer,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(prompt.selectedOptionIds ?? []);
  const [showCustom, setShowCustom] = useState(false);
  const [customText, setCustomText] = useState('');

  if (prompt.answered) {
    const labels = (prompt.selectedOptionIds ?? [])
      .map((id) => prompt.options.find((o) => o.id === id)?.label)
      .filter((x): x is string => Boolean(x));
    const summary = [labels.join(', '), prompt.customAnswer].filter(Boolean).join(' — ') || 'Answered';

    return (
      <div className="mt-3 rounded-xl bg-emerald-50/80 border border-emerald-200/90 dark:bg-emerald-500/10 dark:border-emerald-500/25 px-3 py-2.5 flex items-start gap-2">
        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-semibold text-emerald-900 dark:text-emerald-200 leading-snug">
            {prompt.question}
          </div>
          <div className="text-[12px] text-emerald-800/90 dark:text-emerald-300/90 mt-0.5 leading-snug">
            Selected: <span className="font-medium">{summary}</span>
          </div>
        </div>
      </div>
    );
  }

  const handleOptionTap = (optId: string) => {
    if (disabled) return;
    if (!prompt.multiSelect) {
      const opt = prompt.options.find((o) => o.id === optId);
      if (!opt) return;
      onSubmitAnswer({
        selectedOptionIds: [opt.id],
        displayText: opt.value || opt.label,
      });
      return;
    }
    setSelectedIds((prev) => (prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId]));
  };

  const handleMultiSubmit = () => {
    if (disabled) return;
    const labels = selectedIds
      .map((id) => prompt.options.find((o) => o.id === id))
      .filter(Boolean)
      .map((o) => o!.value || o!.label);
    const trimmedCustom = customText.trim();
    const parts = [...labels, ...(trimmedCustom ? [trimmedCustom] : [])];
    if (parts.length === 0) return;
    onSubmitAnswer({
      selectedOptionIds: selectedIds,
      customAnswer: trimmedCustom || undefined,
      displayText: parts.join('; '),
    });
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customText.trim();
    if (!trimmed || disabled) return;
    if (prompt.multiSelect && selectedIds.length > 0) {
      handleMultiSubmit();
      return;
    }
    onSubmitAnswer({
      selectedOptionIds: [],
      customAnswer: trimmed,
      displayText: trimmed,
    });
  };

  return (
    <div className="mt-3 pt-3 border-t border-slate-200/90 dark:border-white/[0.08] space-y-2.5">
      <div className="flex items-start gap-2">
        <div className="w-7 h-7 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-400 flex items-center justify-center shrink-0 mt-0.5">
          <Sparkles className="w-3.5 h-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold text-slate-950 dark:text-white leading-snug">
            {prompt.question}
          </div>
          {prompt.context && (
            <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
              {prompt.context}
            </div>
          )}
          {prompt.multiSelect && (
            <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 mt-1">
              Select one or more options
            </div>
          )}
        </div>
      </div>

      <div className="space-y-2">
        {prompt.options.map((opt) => {
          const isSelected = selectedIds.includes(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              disabled={disabled}
              onClick={() => handleOptionTap(opt.id)}
              className={`w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border text-left transition active:scale-[0.985] disabled:opacity-50 flex items-start gap-2.5 ${
                isSelected
                  ? 'bg-emerald-50 border-emerald-500 text-slate-950 dark:bg-emerald-500/18 dark:border-emerald-400 dark:text-white'
                  : 'bg-slate-50/90 border-slate-200/90 active:bg-slate-100 text-slate-900 dark:bg-[#141923] dark:border-white/[0.09] dark:active:bg-[#1b2230] dark:text-slate-100'
              }`}
            >
              <div
                className={`w-5 h-5 mt-0.5 rounded-md border flex items-center justify-center shrink-0 ${
                  prompt.multiSelect ? 'rounded-md' : 'rounded-full'
                } ${
                  isSelected
                    ? 'bg-emerald-600 border-emerald-600 text-white dark:bg-emerald-400 dark:border-emerald-400 dark:text-slate-950'
                    : 'border-slate-300 dark:border-white/20'
                }`}
              >
                {isSelected && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[14px] font-semibold leading-snug">{opt.label}</span>
                  {opt.recommended && (
                    <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-semibold">
                      Recommended
                    </span>
                  )}
                </div>
                {opt.description && (
                  <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
                    {opt.description}
                  </div>
                )}
              </div>
              {!prompt.multiSelect && (
                <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0 self-center" />
              )}
            </button>
          );
        })}

        {prompt.allowCustom && !showCustom && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowCustom(true)}
            className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-dashed border-slate-300 dark:border-white/[0.14] text-slate-600 dark:text-slate-400 active:bg-slate-100 dark:active:bg-white/[0.06] text-[13px] font-medium flex items-center gap-2 transition"
          >
            <MessageSquarePlus className="w-4 h-4 shrink-0" />
            <span>Something else…</span>
          </button>
        )}

        {showCustom && (
          <form onSubmit={handleCustomSubmit} className="flex items-center gap-2 pt-0.5">
            <input
              type="text"
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              placeholder="Type your preference…"
              autoFocus
              className="flex-1 h-11 rounded-xl bg-slate-100 border border-slate-300 px-3 text-[16px] text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white dark:focus:border-emerald-400"
            />
            {!prompt.multiSelect && (
              <button
                type="submit"
                disabled={disabled || !customText.trim()}
                aria-label="Send custom answer"
                className="w-11 h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 disabled:opacity-40 flex items-center justify-center shrink-0"
              >
                <Send className="w-4 h-4" />
              </button>
            )}
          </form>
        )}

        {prompt.multiSelect && (
          <button
            type="button"
            disabled={disabled || (selectedIds.length === 0 && !customText.trim())}
            onClick={handleMultiSubmit}
            className="w-full h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-2 disabled:opacity-40 transition active:scale-[0.985]"
          >
            <span>{prompt.submitLabel || 'Send Selection'}</span>
            {selectedIds.length > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-white/20 dark:bg-black/20 text-[12px] tabular-nums">
                {selectedIds.length}
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
};

interface AlertsBlockProps {
  alerts: ProactiveAlert[];
  onTriggerPrompt: (prompt: string, taskId?: string) => void;
  onOpenTask?: (taskId: string) => void;
}

export const ProactiveAlertsBlock: React.FC<AlertsBlockProps> = ({
  alerts,
  onTriggerPrompt,
  onOpenTask,
}) => {
  if (!alerts.length) return null;
  return (
    <div className="mt-3 space-y-2">
      {alerts.map((al) => {
        const isBlocker = al.severity === 'blocker';
        const isWarning = al.severity === 'warning';
        return (
          <div
            key={al.id}
            className={`rounded-xl border px-3 py-2.5 space-y-2 ${
              isBlocker
                ? 'bg-rose-50 border-rose-300/90 dark:bg-rose-500/12 dark:border-rose-500/35'
                : isWarning
                  ? 'bg-amber-50 border-amber-300/90 dark:bg-amber-500/12 dark:border-amber-500/35'
                  : 'bg-sky-50 border-sky-200 dark:bg-sky-500/12 dark:border-sky-500/30'
            }`}
          >
            <div className="flex items-start gap-2">
              {isBlocker || isWarning ? (
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    isBlocker ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'
                  }`}
                />
              ) : (
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-sky-600 dark:text-sky-400" />
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-slate-950 dark:text-white leading-snug">
                  {al.title}
                </div>
                <div className="text-[12px] text-slate-700 dark:text-slate-300 mt-0.5 leading-snug">
                  {al.detail}
                </div>
              </div>
            </div>
            {(al.suggestedPrompt || (al.taskId && onOpenTask)) && (
              <div className="flex items-center gap-2">
                {al.suggestedPrompt && (
                  <button
                    type="button"
                    onClick={() => onTriggerPrompt(al.suggestedPrompt!, al.taskId)}
                    className="min-h-[44px] px-3 py-1.5 rounded-xl bg-white/90 border border-slate-300/80 active:bg-slate-100 text-slate-900 dark:bg-white/[0.08] dark:border-white/[0.12] dark:text-white text-[13px] font-semibold flex items-center gap-1.5 transition"
                  >
                    <span>{al.suggestedLabel || 'Resolve now'}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
                {al.taskId && onOpenTask && (
                  <button
                    type="button"
                    onClick={() => onOpenTask(al.taskId!)}
                    className="min-h-[44px] px-3 py-1.5 rounded-xl text-[13px] font-semibold text-slate-700 dark:text-slate-300 active:bg-black/5 dark:active:bg-white/[0.06]"
                  >
                    View Task
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

interface SuggestedActionsProps {
  actions: SuggestedAction[];
  disabled?: boolean;
  onSelect: (action: SuggestedAction) => void;
}

export const SuggestedActionsBar: React.FC<SuggestedActionsProps> = ({
  actions,
  disabled = false,
  onSelect,
}) => {
  if (!actions.length) return null;
  return (
    <div className="mt-2.5 pt-2.5 border-t border-slate-200/80 dark:border-white/[0.07] space-y-1.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
        Suggested Next Steps
      </div>
      <div className="flex flex-wrap gap-2">
        {actions.map((act) => (
          <button
            key={act.id}
            type="button"
            disabled={disabled}
            onClick={() => onSelect(act)}
            className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 text-slate-800 dark:bg-[#151b26] dark:border-white/[0.1] dark:active:bg-[#1d2534] dark:text-slate-200 text-[13px] font-medium flex items-center gap-1.5 text-left transition active:scale-[0.98] disabled:opacity-45"
          >
            <Sparkles className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="leading-snug">{act.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
};

interface TaskUpdatesProps {
  updates: TaskUpdateSummary[];
  onOpenTask: (taskId: string) => void;
}

function actionLabel(action: TaskUpdateSummary['action']): string {
  switch (action) {
    case 'created':
      return 'Task Delegated';
    case 'updated':
      return 'Task Updated';
    case 'paused':
      return 'Task Paused';
    case 'resumed':
      return 'Task Resumed';
    case 'completed':
      return 'Completed';
    case 'deleted':
      return 'Deleted';
    case 'checked':
      return 'Autonomous Check';
  }
}

export const TaskUpdatesBlock: React.FC<TaskUpdatesProps> = ({ updates, onOpenTask }) => {
  if (!updates.length) return null;
  return (
    <div className="mt-3 space-y-2">
      {updates.map((u) => {
        const isDeleted = u.action === 'deleted';
        return (
          <button
            key={`${u.taskId}_${u.action}`}
            type="button"
            disabled={isDeleted}
            onClick={() => !isDeleted && onOpenTask(u.taskId)}
            className="w-full min-h-[56px] rounded-xl bg-slate-50 border border-slate-200/90 active:bg-slate-100 dark:bg-[#141a24] dark:border-white/[0.09] dark:active:bg-[#1a2230] px-3.5 py-2.5 text-left transition disabled:opacity-70 space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <ListChecks className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-bold tabular-nums shrink-0">
                  #{u.shortId}
                </span>
                <span className="text-[13px] font-semibold text-slate-950 dark:text-white truncate">
                  {u.title}
                </span>
              </div>
              {!isDeleted && <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />}
            </div>

            <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 text-[12px] text-slate-600 dark:text-slate-400">
              <span className="font-medium text-emerald-700 dark:text-emerald-300">{actionLabel(u.action)}</span>
              <span className="tabular-nums">{u.progress}%</span>
              {u.windowApp && (
                <span className="inline-flex items-center gap-1">
                  <Bot className="w-3 h-3" />
                  {u.windowApp}
                </span>
              )}
              {u.nextCheckAt && (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Clock className="w-3 h-3" />
                  {relativeTimeUntil(u.nextCheckAt)}
                </span>
              )}
            </div>

            {!isDeleted && (
              <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-white/[0.08] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    u.status === 'completed'
                      ? 'bg-emerald-500'
                      : u.status === 'blocked' || u.status === 'waiting_user'
                        ? 'bg-amber-500'
                        : 'bg-emerald-500/85'
                  }`}
                  style={{ width: `${Math.max(4, u.progress)}%` }}
                />
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
};
