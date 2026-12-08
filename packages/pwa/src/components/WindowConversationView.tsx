import React, { useState } from 'react';
import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FileText,
  Globe,
  MessageSquare,
  RefreshCw,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  ConversationBlock,
  ConversationMessage,
  StructuredOutput,
  WindowConversation,
} from '../types';
import { MarkdownView } from './MarkdownView';

interface Props {
  output: StructuredOutput | null;
  loading: boolean;
  appName: string;
  onRefresh?: () => void;
}

function ToolKindIcon({ toolName, className }: { toolName: string; className?: string }) {
  const lower = toolName.toLowerCase();
  if (lower === 'bash' || lower === 'shell' || lower === 'command' || lower === 'terminal') {
    return <Terminal className={className} />;
  }
  if (lower === 'read' || lower === 'edit' || lower === 'multiedit' || lower === 'write' || lower === 'applypatch') {
    return <FileText className={className} />;
  }
  if (lower === 'grep' || lower === 'glob' || lower === 'search') {
    return <Search className={className} />;
  }
  if (lower === 'webfetch' || lower === 'websearch') {
    return <Globe className={className} />;
  }
  return <Wrench className={className} />;
}

const ScrollableCodeBox: React.FC<{
  code: string;
  label?: string;
  copyable?: boolean;
}> = ({ code, label, copyable = true }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!code) return;
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  return (
    <div className="min-w-0 max-w-full rounded-xl overflow-hidden border border-slate-200/80 dark:border-white/[0.08] bg-[#f8fafc] dark:bg-[#080a0f]">
      {(label || copyable) && (
        <div className="flex items-center justify-between gap-2 px-3 py-1 bg-slate-100/90 dark:bg-[#111520] border-b border-slate-200/70 dark:border-white/[0.06]">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-[#8d96a8] truncate">
            {label || 'Code'}
          </span>
          {copyable && (
            <button
              type="button"
              onClick={handleCopy}
              aria-label="Copy block"
              className="min-h-[32px] -my-0.5 px-2 rounded-lg text-[12px] font-medium text-slate-600 active:bg-slate-200/80 dark:text-slate-300 dark:active:bg-white/[0.08] flex items-center gap-1 shrink-0"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-700 dark:text-emerald-400">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy</span>
                </>
              )}
            </button>
          )}
        </div>
      )}
      <pre className="m-0 p-3 max-w-full max-h-[260px] overflow-x-auto overflow-y-auto text-[12px] leading-[1.5] font-mono text-slate-800 dark:text-slate-200 whitespace-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
};

const CollapsibleCodeBlock: React.FC<{
  block: Extract<ConversationBlock, { kind: 'code' }>;
  terminalStyle?: boolean;
}> = ({ block, terminalStyle = false }) => {
  const [open, setOpen] = useState(block.defaultCollapsed === false);
  const isShell =
    block.language === 'bash' ||
    block.language === 'sh' ||
    block.language === 'zsh' ||
    block.label.startsWith('$ ') ||
    block.label.startsWith('Shell');

  return (
    <div
      className={`min-w-0 max-w-full rounded-2xl border overflow-hidden ${
        terminalStyle
          ? 'bg-white border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08]'
          : 'bg-[#f5f6f8] border-slate-200/80 dark:bg-[#171b24] dark:border-white/[0.07]'
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full min-h-[44px] px-3 py-2 flex items-center gap-2.5 text-left active:bg-slate-200/60 dark:active:bg-white/[0.05] transition"
      >
        <span className="w-7 h-7 rounded-lg bg-white border border-slate-200/80 dark:bg-[#0e1118] dark:border-white/[0.08] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
          {isShell ? <Terminal className="w-3.5 h-3.5" /> : <Code2 className="w-3.5 h-3.5" />}
        </span>
        <span className="min-w-0 flex-1 text-[13px] font-medium text-slate-800 dark:text-slate-100 truncate font-mono">
          {block.label}
        </span>
        <span className="text-[11.5px] text-slate-500 dark:text-[#8d96a8] tabular-nums shrink-0">
          {block.lineCount} {block.lineCount === 1 ? 'line' : 'lines'}
        </span>
        <ChevronRight
          className={`w-4 h-4 text-slate-400 dark:text-[#687182] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>

      {open && (
        <div className="px-2.5 pb-2.5 pt-0.5 min-w-0 max-w-full">
          <ScrollableCodeBox
            code={block.code}
            label={block.language || (isShell ? 'shell' : 'code')}
          />
        </div>
      )}
    </div>
  );
};

const CollapsibleToolBlock: React.FC<{
  block: Extract<ConversationBlock, { kind: 'tool' }>;
}> = ({ block }) => {
  const hasDetails = Boolean(block.input || block.output);
  const [open, setOpen] = useState(hasDetails && block.defaultCollapsed === false);

  if (!hasDetails) {
    return (
      <div className="min-w-0 max-w-full min-h-[38px] px-3 py-2 rounded-xl bg-[#f5f6f8] border border-slate-200/70 dark:bg-[#171b24] dark:border-white/[0.06] flex items-center gap-2">
        <ToolKindIcon
          toolName={block.toolName}
          className="w-3.5 h-3.5 text-slate-500 dark:text-[#9ba3b4] shrink-0"
        />
        <span className="text-[12px] font-semibold text-slate-600 dark:text-slate-300 shrink-0">
          {block.toolName}
        </span>
        <span className="text-[12.5px] text-slate-600 dark:text-[#9ba3b4] truncate min-w-0 flex-1">
          {block.label}
        </span>
      </div>
    );
  }

  return (
    <div className="min-w-0 max-w-full rounded-2xl bg-[#f5f6f8] border border-slate-200/80 dark:bg-[#171b24] dark:border-white/[0.07] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full min-h-[44px] px-3 py-2 flex items-center gap-2.5 text-left active:bg-slate-200/60 dark:active:bg-white/[0.05] transition"
      >
        <span className="w-7 h-7 rounded-lg bg-white border border-slate-200/80 dark:bg-[#0e1118] dark:border-white/[0.08] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
          <ToolKindIcon toolName={block.toolName} className="w-3.5 h-3.5" />
        </span>
        <div className="min-w-0 flex-1 flex items-center gap-1.5">
          <span className="text-[11.5px] font-semibold px-1.5 py-0.5 rounded-md bg-slate-200/80 text-slate-700 dark:bg-white/[0.08] dark:text-slate-200 shrink-0">
            {block.toolName}
          </span>
          <span className="text-[13px] font-medium text-slate-800 dark:text-slate-100 truncate min-w-0">
            {block.label}
          </span>
        </div>
        {block.summary && (
          <span className="text-[11.5px] text-slate-500 dark:text-[#8d96a8] tabular-nums shrink-0">
            {block.summary}
          </span>
        )}
        <ChevronRight
          className={`w-4 h-4 text-slate-400 dark:text-[#687182] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>

      {open && (
        <div className="px-2.5 pb-2.5 pt-0.5 space-y-2 min-w-0 max-w-full">
          {block.input && <ScrollableCodeBox code={block.input} label="Command / Input" />}
          {block.output && <ScrollableCodeBox code={block.output} label="Output" />}
        </div>
      )}
    </div>
  );
};

const StatusRow: React.FC<{
  block: Extract<ConversationBlock, { kind: 'status' }>;
}> = ({ block }) => {
  const isWorking = /working/i.test(block.label);
  const isThought = /^thought/i.test(block.label);
  const isPrompt = /^prompt ready/i.test(block.label);

  return (
    <div className="min-w-0 max-w-full flex items-start gap-2 px-3 py-2 rounded-xl bg-[#f5f6f8] border border-slate-200/60 dark:bg-[#171b24] dark:border-white/[0.06]">
      {isWorking ? (
        <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse mt-1.5 shrink-0" />
      ) : isThought ? (
        <Brain className="w-3.5 h-3.5 text-slate-400 dark:text-[#8d96a8] mt-0.5 shrink-0" />
      ) : isPrompt ? (
        <Terminal className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
      ) : (
        <Clock className="w-3.5 h-3.5 text-slate-400 dark:text-[#8d96a8] mt-0.5 shrink-0" />
      )}
      <div className="min-w-0 flex-1 text-[12.5px] leading-snug">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`font-medium ${
              isWorking
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-slate-600 dark:text-[#a6b0c3]'
            }`}
          >
            {block.label}
          </span>
          {block.duration && !block.label.includes(block.duration) && (
            <span className="text-[11.5px] text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
              {block.duration}
            </span>
          )}
        </div>
        {block.detail && (
          <div className="text-slate-500 dark:text-[#8d96a8] mt-0.5 break-words font-mono text-[12px]">
            {block.detail}
          </div>
        )}
      </div>
    </div>
  );
};

const MessageBlockList: React.FC<{
  blocks: ConversationBlock[];
  variant?: 'default' | 'user';
  terminalStyle?: boolean;
}> = ({ blocks, variant = 'default', terminalStyle = false }) => (
  <div className="space-y-2.5 min-w-0 max-w-full">
    {blocks.map((block, idx) => {
      if (block.kind === 'markdown') {
        return <MarkdownView key={idx} content={block.content} variant={variant} />;
      }
      if (block.kind === 'code') {
        return <CollapsibleCodeBlock key={idx} block={block} terminalStyle={terminalStyle} />;
      }
      if (block.kind === 'tool') {
        return <CollapsibleToolBlock key={idx} block={block} />;
      }
      return <StatusRow key={idx} block={block} />;
    })}
  </div>
);

const ConversationTurn: React.FC<{
  message: ConversationMessage;
  mode: WindowConversation['mode'];
  appName: string;
}> = React.memo(({ message, mode, appName }) => {
  if (message.role === 'user') {
    return (
      <div className="flex flex-col items-end min-w-0 max-w-full">
        <div className="max-w-[88%] min-w-0 rounded-[20px] rounded-br-[6px] bg-[#e6f7f0] border border-emerald-200/80 text-[#064e3b] dark:bg-[#152922] dark:border-emerald-500/20 dark:text-[#ecfdf5] px-3.5 py-2.5">
          <MessageBlockList blocks={message.blocks} variant="user" />
        </div>
        <div className="flex items-center gap-1.5 mt-1 px-1 text-[11.5px] text-slate-400 dark:text-[#687182] tabular-nums">
          <span>You</span>
          {message.timestamp && (
            <>
              <span>·</span>
              <span>{message.timestamp}</span>
            </>
          )}
        </div>
      </div>
    );
  }

  if (message.role === 'terminal' || message.role === 'system') {
    return (
      <div className="w-full min-w-0 max-w-full">
        <MessageBlockList blocks={message.blocks} terminalStyle={mode === 'terminal'} />
      </div>
    );
  }

  const speaker = message.speaker || appName;
  const metaParts = [message.timestamp, message.duration].filter(Boolean);

  return (
    <div className="w-full min-w-0 max-w-full rounded-[18px] rounded-tl-[6px] bg-white border border-slate-200/75 dark:bg-[#12151c] dark:border-white/[0.07] px-3.5 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:shadow-none space-y-2.5">
      {mode !== 'document' && (
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="w-5 h-5 rounded-md bg-slate-100 dark:bg-[#1a1f2b] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
              <Bot className="w-3 h-3" />
            </span>
            <span className="text-[12px] font-semibold text-slate-600 dark:text-[#a6b0c3] truncate">
              {speaker}
            </span>
          </div>
          {metaParts.length > 0 && (
            <span className="text-[11.5px] text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
              {metaParts.join(' · ')}
            </span>
          )}
        </div>
      )}
      <MessageBlockList blocks={message.blocks} />
    </div>
  );
});
ConversationTurn.displayName = 'ConversationTurn';

export const WindowConversationView: React.FC<Props> = React.memo(
  ({ output, loading, appName, onRefresh }) => {
    // 1. Loading skeleton (chat bubble silhouette)
    if (loading && !output) {
      return (
        <div className="space-y-3 py-1 animate-pulse" aria-label="Loading output">
          <div className="flex justify-end">
            <div className="w-[70%] h-12 rounded-[20px] rounded-br-[6px] bg-emerald-100/70 dark:bg-emerald-500/10" />
          </div>
          <div className="rounded-[18px] rounded-tl-[6px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.06] p-3.5 space-y-2.5">
            <div className="h-3 w-24 rounded-full bg-slate-200 dark:bg-white/[0.07]" />
            <div className="h-3.5 w-full rounded-full bg-slate-200/80 dark:bg-white/[0.06]" />
            <div className="h-3.5 w-11/12 rounded-full bg-slate-200/70 dark:bg-white/[0.05]" />
            <div className="h-3.5 w-3/4 rounded-full bg-slate-200/60 dark:bg-white/[0.05]" />
          </div>
        </div>
      );
    }

    const conversation = output?.conversation;
    const messages = conversation?.messages ?? [];

    // 2. Structured conversation messages
    if (conversation && messages.length > 0) {
      return (
        <div className="w-full min-w-0 max-w-full space-y-3">
          {messages.map((msg) => (
            <ConversationTurn
              key={msg.id}
              message={msg}
              mode={conversation.mode}
              appName={appName}
            />
          ))}
        </div>
      );
    }

    // 3. Fallback when older output lacks structured conversation but has real markdown
    const rawMd = output?.markdown?.trim() || '';
    const isUnreadablePlaceholder =
      !rawMd ||
      rawMd.startsWith('_No readable text output') ||
      rawMd.startsWith('_No text captured') ||
      rawMd.startsWith('_Window ') ||
      rawMd.startsWith('_Could not match window ');

    if (!isUnreadablePlaceholder) {
      return (
        <div className="w-full min-w-0 max-w-full rounded-[18px] bg-white border border-slate-200/75 dark:bg-[#12151c] dark:border-white/[0.07] px-3.5 py-3">
          <MarkdownView content={rawMd} />
        </div>
      );
    }

    // 4. Clean empty / unreadable state
    const cleanNote = rawMd
      ? rawMd.replace(/^_|_$/g, '')
      : `No conversation text captured from ${appName} yet.`;

    return (
      <div className="w-full min-w-0 rounded-[18px] bg-white border border-slate-200/75 dark:bg-[#12151c] dark:border-white/[0.07] px-4 py-5 text-center space-y-3">
        <div className="w-10 h-10 mx-auto rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] text-slate-400 dark:text-[#687182] flex items-center justify-center">
          <MessageSquare className="w-5 h-5" />
        </div>
        <div className="space-y-1">
          <div className="text-[14px] font-semibold text-slate-800 dark:text-slate-100">
            Nothing to display yet
          </div>
          <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed">
            {cleanNote}
          </p>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            className="min-h-[44px] px-4 rounded-xl bg-[#f5f6f8] active:bg-slate-200 text-slate-700 dark:bg-[#181c26] dark:active:bg-[#222836] dark:text-slate-200 text-[13.5px] font-semibold inline-flex items-center justify-center gap-1.5"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Refresh Output</span>
          </button>
        )}
      </div>
    );
  },
);
WindowConversationView.displayName = 'WindowConversationView';
