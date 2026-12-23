import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Info,
  MessageSquarePlus,
  Play,
  RotateCcw,
  Send,
} from 'lucide-react';
import { relativeTimeUntil } from '../api';
import type {
  AgentTask,
  InteractivePrompt,
  ProactiveAlert,
  SuggestedAction,
  TaskUpdateSummary,
} from '../types';

interface QuestionCardProps {
  prompt: InteractivePrompt;
  disabled?: boolean;
  embedded?: boolean;
  onSubmitAnswer: (payload: {
    selectedOptionIds: string[];
    customAnswer?: string;
    displayText: string;
  }) => void;
}

export const InteractiveQuestionCard: React.FC<QuestionCardProps> = ({
  prompt,
  disabled = false,
  embedded = false,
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
      <div className="mt-3 rounded-2xl bg-emerald-50/70 border border-emerald-200/80 dark:bg-emerald-500/10 dark:border-emerald-500/25 px-3.5 py-2.5 flex items-start gap-2.5">
        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-slate-900 dark:text-[#f4f6fa] leading-snug">
            {prompt.question}
          </div>
          <div className="text-[12.5px] text-emerald-700 dark:text-emerald-300 mt-0.5 leading-snug">
            {labels.length > 0 ? (
              <>
                Selected: <span className="font-medium">{summary}</span>
              </>
            ) : (
              <span className="font-medium">{summary}</span>
            )}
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
    <div
      className={
        embedded
          ? 'mt-2 space-y-2.5'
          : 'mt-3 rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.08] p-3.5 space-y-2.5'
      }
    >
      <div className="space-y-0.5">
        <div className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug">
          {prompt.question}
        </div>
        {prompt.context && (
          <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] leading-snug">
            {prompt.context}
          </div>
        )}
        {prompt.multiSelect && (
          <div className="text-[12px] font-medium text-emerald-700 dark:text-emerald-400 pt-0.5">
            Select one or more options
          </div>
        )}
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
                  ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/45 dark:text-white'
                  : embedded
                    ? 'bg-white/85 border-slate-200/80 active:bg-slate-100 text-slate-900 dark:bg-[#12151c]/85 dark:border-white/[0.09] dark:active:bg-[#181c26] dark:text-[#f4f6fa]'
                    : 'bg-[#f5f6f8] border-slate-200/70 active:bg-slate-200/70 text-slate-900 dark:bg-[#181c26] dark:border-white/[0.07] dark:active:bg-[#222836] dark:text-[#f4f6fa]'
              }`}
            >
              <div
                className={`w-5 h-5 mt-0.5 border flex items-center justify-center shrink-0 ${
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
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[14px] font-semibold leading-snug">{opt.label}</span>
                  {opt.recommended && (
                    <span className="text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                      Recommended
                    </span>
                  )}
                </div>
                {opt.description && (
                  <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] mt-0.5 leading-snug">
                    {opt.description}
                  </div>
                )}
              </div>
              {!prompt.multiSelect && (
                <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0 self-center" />
              )}
            </button>
          );
        })}

        {prompt.allowCustom && !showCustom && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowCustom(true)}
            className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-dashed border-slate-300 dark:border-white/[0.12] text-slate-600 dark:text-[#9ba3b4] active:bg-slate-100 dark:active:bg-white/[0.05] text-[13px] font-medium flex items-center gap-2 transition"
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
              className="flex-1 h-11 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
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
              <span className="text-[12px] opacity-80 tabular-nums">({selectedIds.length})</span>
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
            className={`rounded-2xl border px-3.5 py-3 space-y-2 ${
              isBlocker
                ? 'bg-rose-50 border-rose-200 dark:bg-rose-500/10 dark:border-rose-500/30'
                : isWarning
                  ? 'bg-amber-50 border-amber-200 dark:bg-amber-500/10 dark:border-amber-500/30'
                  : 'bg-white border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.08]'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {isBlocker || isWarning ? (
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    isBlocker ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'
                  }`}
                />
              ) : (
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-slate-500 dark:text-[#9ba3b4]" />
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug">
                  {al.title}
                </div>
                <div className="text-[12.5px] text-slate-600 dark:text-[#9ba3b4] mt-0.5 leading-snug">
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
                    className="min-h-[44px] px-3.5 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-900 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-white text-[13px] font-semibold flex items-center gap-1.5 transition"
                  >
                    <span>{al.suggestedLabel || 'Resolve now'}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
                {al.taskId && onOpenTask && (
                  <button
                    type="button"
                    onClick={() => onOpenTask(al.taskId!)}
                    className="min-h-[44px] px-3 rounded-xl text-[13px] font-semibold text-slate-600 dark:text-[#9ba3b4] active:bg-black/5 dark:active:bg-white/[0.05]"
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
  const isRecoveryBar = actions.some((a) => a.kind === 'continue_run' || a.kind === 'retry_run');
  return (
    <div className="mt-3 space-y-2">
      {!isRecoveryBar && (
        <div className="text-[12px] font-medium text-slate-500 dark:text-[#687182]">
          Suggested Next Steps
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {actions.map((act) => {
          const isContinue = act.kind === 'continue_run';
          const isRetry = act.kind === 'retry_run';
          return (
            <button
              key={act.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelect(act)}
              className={`min-h-[44px] px-4 py-2 rounded-full text-[13.5px] font-semibold text-left transition active:scale-[0.98] disabled:opacity-45 inline-flex items-center gap-1.5 ${
                isContinue
                  ? 'bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950'
                  : 'bg-white border border-slate-200/80 active:bg-slate-100 text-slate-800 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-[#f4f6fa] font-medium'
              }`}
            >
              {isContinue && <Play className="w-3.5 h-3.5 fill-current shrink-0" />}
              {isRetry && <RotateCcw className="w-3.5 h-3.5 shrink-0" />}
              <span>{act.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface TaskUpdatesProps {
  updates: TaskUpdateSummary[];
  liveTasks?: AgentTask[];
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
    case 'stale':
      return 'Moved to Stale';
    case 'completed':
      return 'Completed';
    case 'deleted':
      return 'Deleted';
    case 'checked':
      return 'Checked';
  }
}

export const TaskUpdatesBlock: React.FC<TaskUpdatesProps> = ({ updates, liveTasks, onOpenTask }) => {
  if (!updates.length) return null;
  const liveById = liveTasks ? new Map(liveTasks.map((t) => [t.id, t])) : null;
  return (
    <div className="mt-3 space-y-2">
      {updates.map((u) => {
        const isDeleted = u.action === 'deleted';
        const live = !isDeleted && liveById ? liveById.get(u.taskId) : undefined;
        const progress = live ? live.progress : u.progress;
        const statusText = live
          ? live.status === 'completed'
            ? 'Completed'
            : live.isChecking
              ? 'Checking…'
              : live.status === 'paused'
                ? 'Paused'
                : live.status === 'stale'
                  ? 'Stale'
                  : live.status === 'waiting_user'
                    ? 'Waiting on You'
                    : live.status === 'blocked'
                      ? 'Blocked'
                      : actionLabel(u.action)
          : actionLabel(u.action);
        const nextCheckAt = live ? live.schedule.nextCheckAt : u.nextCheckAt;
        return (
          <button
            key={`${u.taskId}_${u.action}`}
            type="button"
            disabled={isDeleted}
            onClick={() => !isDeleted && onOpenTask(u.taskId)}
            className="w-full min-h-[56px] rounded-2xl bg-white border border-slate-200/70 active:bg-slate-50 dark:bg-[#12151c] dark:border-white/[0.07] dark:active:bg-[#181c26] px-3.5 py-3 text-left transition disabled:opacity-65 flex items-center justify-between gap-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12px] font-semibold text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
                  {u.shortId}
                </span>
                <span className="text-[14px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                  {live?.title ?? u.title}
                </span>
              </div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] mt-0.5 truncate tabular-nums">
                {statusText} · {progress}%
                {nextCheckAt && live?.status !== 'completed' ? ` · Next ${relativeTimeUntil(nextCheckAt)}` : ''}
              </div>
            </div>
            {!isDeleted && <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />}
          </button>
        );
      })}
    </div>
  );
};
