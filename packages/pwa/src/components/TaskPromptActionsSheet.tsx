import React, { useState } from 'react';
import { CheckCircle2, Loader2, PauseCircle, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { AgentTask } from '../types';
import { BottomSheet } from './BottomSheet';

/**
 * Returns a calm human-readable age label when a task prompt has been sitting
 * unanswered long enough that the user might have already handled it on their Mac.
 */
export function formatStalePromptAge(iso?: string): string | null {
  if (!iso) return null;
  const ageMs = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 2 * 60 * 60_000) return null; // Only flag after 2+ hours
  const hours = Math.floor(ageMs / (60 * 60_000));
  if (hours < 24) return `Asked ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Asked yesterday';
  return `Asked ${days}d ago`;
}

interface Props {
  task: AgentTask | null;
  onClose: () => void;
  onTaskUpdated: (task: AgentTask) => void;
  onNotify: (title: string, body: string) => void;
}

export const TaskPromptActionsSheet: React.FC<Props> = ({
  task,
  onClose,
  onTaskUpdated,
  onNotify,
}) => {
  const [busyAction, setBusyAction] = useState<'complete' | 'recheck' | 'dismiss' | null>(null);

  const handleAlreadyDone = async () => {
    if (!task) return;
    setBusyAction('complete');
    try {
      const updated = await api.completeTask(task.id, 'Marked already done by user');
      onTaskUpdated(updated);
      onClose();
      onNotify('Marked Done', `Completed "${task.title}"`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not complete task');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecheck = async () => {
    if (!task) return;
    setBusyAction('recheck');
    try {
      const updated = await api.recheckTask(task.id);
      onTaskUpdated(updated);
      onClose();
      onNotify(
        updated.status === 'completed' ? 'Already Completed' : 'Reality Check Done',
        updated.lastSummary || `Checked current Mac state for "${task.title}"`,
      );
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not re-check Mac state');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDismiss = async () => {
    if (!task) return;
    setBusyAction('dismiss');
    try {
      const updated = await api.dismissTaskPrompt(task.id, {
        pause: true,
        reason: 'Dismissed prompt and paused task',
      });
      onTaskUpdated(updated);
      onClose();
      onNotify('Prompt Dismissed', `Paused "${task.title}"`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not dismiss prompt');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <BottomSheet
      open={Boolean(task)}
      onClose={() => {
        if (!busyAction) onClose();
      }}
      title={task?.title ?? 'Task Options'}
      subtitle="Clear stale prompts or re-check what is currently on your Mac"
    >
      <div className="space-y-3">
        <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => void handleAlreadyDone()}
            className="w-full min-h-[56px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-50"
          >
            {busyAction === 'complete' ? (
              <Loader2 className="w-5 h-5 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Already Done</div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                Mark task complete and remove this prompt
              </div>
            </div>
          </button>

          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => void handleRecheck()}
            className="w-full min-h-[56px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-50"
          >
            {busyAction === 'recheck' ? (
              <Loader2 className="w-5 h-5 animate-spin text-sky-600 dark:text-sky-400 shrink-0" />
            ) : (
              <RefreshCw className="w-5 h-5 text-sky-600 dark:text-sky-400 shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Re-check Mac Now</div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                Inspect current windows and git commits before asking again
              </div>
            </div>
          </button>

          <button
            type="button"
            disabled={Boolean(busyAction)}
            onClick={() => void handleDismiss()}
            className="w-full min-h-[56px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-50"
          >
            {busyAction === 'dismiss' ? (
              <Loader2 className="w-5 h-5 animate-spin text-slate-500 dark:text-slate-400 shrink-0" />
            ) : (
              <PauseCircle className="w-5 h-5 text-slate-600 dark:text-slate-300 shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Dismiss &amp; Pause</div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                Clear this prompt and pause until you resume it
              </div>
            </div>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
};
