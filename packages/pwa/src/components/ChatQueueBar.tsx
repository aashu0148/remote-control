import React from 'react';
import { CornerUpRight, Loader2, Paperclip, Trash2 } from 'lucide-react';
import type { QueuedChatItem } from '../types';

interface Props {
  items: QueuedChatItem[];
  busyIds?: Record<string, 'send' | 'delete'>;
  onSendNow: (id: string) => void;
  onDelete: (id: string) => void;
}

/**
 * Minimal mobile-only strip showing queued messages right above the composer.
 * Each item offers a 44×44px "Send now" steering action and a 44×44px Delete action.
 */
export const ChatQueueBar: React.FC<Props> = ({ items, busyIds = {}, onSendNow, onDelete }) => {
  if (items.length === 0) return null;

  return (
    <div
      data-testid="chat-queue-bar"
      aria-label="Queued messages"
      className="rounded-2xl bg-white/95 border border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] overflow-hidden"
    >
      <div className="px-3 pt-1.5 pb-1 flex items-center justify-between text-[11.5px] font-semibold text-slate-400 dark:text-[#687182]">
        <span>Queued · {items.length}</span>
      </div>

      <div className="divide-y divide-slate-200/60 dark:divide-white/[0.06] max-h-[144px] scroll-y-touch">
        {items.map((item) => {
          const busyAction = busyIds[item.id];
          const isBusy = Boolean(busyAction);
          const attachmentCount = item.attachments?.length ?? item.attachmentIds?.length ?? 0;
          const label = item.message.trim() || (attachmentCount === 1 ? '1 attachment' : `${attachmentCount} attachments`);

          return (
            <div
              key={item.id}
              data-testid="chat-queue-item"
              className="flex items-center gap-1 pl-3 pr-0.5 min-h-[44px]"
            >
              <div className="flex-1 min-w-0 flex items-center gap-1.5 py-1.5">
                <span className="text-[13.5px] text-slate-800 dark:text-[#e6eaf2] truncate">
                  {label}
                </span>
                {item.message.trim() && attachmentCount > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[11.5px] text-slate-400 dark:text-[#687182] shrink-0">
                    <Paperclip className="w-3 h-3" />
                    {attachmentCount}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => onSendNow(item.id)}
                disabled={isBusy}
                aria-label={`Send now: ${label}`}
                data-testid="queue-send-now"
                className="min-h-[44px] px-1.5 flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-45"
              >
                <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 active:bg-emerald-100 dark:bg-emerald-500/15 dark:text-emerald-300 text-[12px] font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                  {busyAction === 'send' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <CornerUpRight className="w-3 h-3" />
                  )}
                  <span>Send now</span>
                </span>
              </button>

              <button
                type="button"
                onClick={() => onDelete(item.id)}
                disabled={isBusy}
                aria-label={`Delete queued message: ${label}`}
                data-testid="queue-delete"
                className="w-11 h-11 rounded-xl flex items-center justify-center text-slate-400 active:text-rose-600 active:bg-rose-50 dark:text-[#687182] dark:active:text-rose-400 dark:active:bg-rose-500/15 shrink-0 transition active:scale-95 disabled:opacity-45"
              >
                {busyAction === 'delete' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
