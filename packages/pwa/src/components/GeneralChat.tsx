import React, { useEffect, useRef, useState } from 'react';
import { Check, Send, Sparkles, X } from 'lucide-react';
import { api } from '../api';
import type { ChatMessage, ConfirmationRequest } from '../types';
import { MarkdownView } from './MarkdownView';

interface Props {
  messages: ChatMessage[];
  confirmations: ConfirmationRequest[];
  onResolveConfirmation: (id: string, approve: boolean) => void;
}

const QUICK_PROMPTS = [
  'Summarize everything since I left',
  'Take a screenshot',
  'Remind me in 30 minutes to check the agents',
];

export const GeneralChat: React.FC<Props> = ({
  messages,
  confirmations,
  onResolveConfirmation,
}) => {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const submitPrompt = async (text: string) => {
    if (!text.trim() || sending) return;
    setSending(true);
    setDraft('');
    try {
      await api.sendChat(text.trim(), 'general', false);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-[calc(100vh-108px)]">
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {messages.length === 0 && (
          <div className="rounded-2xl bg-[#111827] border border-slate-800 p-4 space-y-3">
            <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold">
              <Sparkles className="w-4 h-4" />
              Steward General Operator Chat
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Ask Steward to open projects, close apps, run shell commands, schedule reminders, or summarize what happened while you were away.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => void submitPrompt(q)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-200 hover:border-emerald-500/50 text-left"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => {
          const linkedConf = m.confirmationId
            ? confirmations.find((c) => c.id === m.confirmationId)
            : undefined;
          return (
            <div
              key={m.id}
              className={`rounded-2xl px-3.5 py-2.5 ${
                m.role === 'user'
                  ? 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-50 ml-8'
                  : 'bg-[#111827] border border-slate-800 text-slate-200 mr-4'
              }`}
            >
              <MarkdownView content={m.markdown} />

              {m.screenshotUrl && (
                <img
                  src={m.screenshotUrl}
                  alt="Host screenshot"
                  className="mt-2 rounded-lg border border-slate-700 w-full"
                />
              )}

              {m.screenshots && (m.screenshots.beforeUrl || m.screenshots.afterUrl) && (
                <div className="grid grid-cols-2 gap-1.5 mt-2">
                  {m.screenshots.beforeUrl && (
                    <div>
                      <div className="text-[10px] text-slate-400 mb-0.5">Before</div>
                      <img src={m.screenshots.beforeUrl} alt="Before" className="rounded border border-slate-700 w-full" />
                    </div>
                  )}
                  {m.screenshots.afterUrl && (
                    <div>
                      <div className="text-[10px] text-slate-400 mb-0.5">After</div>
                      <img src={m.screenshots.afterUrl} alt="After" className="rounded border border-slate-700 w-full" />
                    </div>
                  )}
                </div>
              )}

              {linkedConf && linkedConf.status === 'pending' && (
                <div className="mt-2.5 flex gap-2">
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(linkedConf.id, true)}
                    className="flex-1 py-1.5 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs flex items-center justify-center gap-1"
                  >
                    <Check className="w-3.5 h-3.5" /> Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(linkedConf.id, false)}
                    className="flex-1 py-1.5 rounded-lg bg-slate-800 text-slate-200 font-semibold text-xs flex items-center justify-center gap-1"
                  >
                    <X className="w-3.5 h-3.5" /> Deny
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {sending && (
          <div className="text-xs text-slate-400 px-2 animate-pulse">Steward is working…</div>
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitPrompt(draft);
        }}
        className="px-3 py-2 bg-[#0e1420] border-t border-slate-800 flex items-center gap-2"
      >
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask Steward anything…"
          className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
        />
        <button
          type="submit"
          disabled={sending || !draft.trim()}
          className="p-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950"
          aria-label="Send message"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </div>
  );
};
