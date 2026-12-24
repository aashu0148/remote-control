import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface Props {
  content: string;
  variant?: 'default' | 'user';
}

const CodePre: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({ children, ...rest }) => {
  const [copied, setCopied] = useState(false);

  const extractText = (node: React.ReactNode): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
      return extractText(node.props.children);
    }
    return '';
  };

  const handleCopy = () => {
    const text = extractText(children);
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  };

  return (
    <div className="relative group my-2.5 min-w-0 max-w-full">
      <button
        type="button"
        onClick={handleCopy}
        aria-label="Copy code"
        className="absolute top-2 right-2 h-8 px-2.5 rounded-lg bg-white/95 border border-slate-300/90 text-[12px] text-slate-700 active:bg-slate-100 dark:bg-[#161b24]/95 dark:border-white/10 dark:text-slate-300 dark:active:bg-white/10 flex items-center gap-1 z-10"
      >
        {copied ? (
          <>
            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span className="text-emerald-700 dark:text-emerald-300">Copied</span>
          </>
        ) : (
          <>
            <Copy className="w-3.5 h-3.5" />
            <span>Copy</span>
          </>
        )}
      </button>
      <pre {...rest} className="pt-11">
        {children}
      </pre>
    </div>
  );
};

const MarkdownLink: React.FC<React.AnchorHTMLAttributes<HTMLAnchorElement>> = ({
  children,
  href,
  ...rest
}) => (
  <a
    {...rest}
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    className="break-words"
  >
    {children}
  </a>
);

const REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS = {
  pre: CodePre,
  a: MarkdownLink,
};

export const MarkdownView: React.FC<Props> = React.memo(({ content, variant = 'default' }) => {
  return (
    <div className={`steward-md${variant === 'user' ? ' steward-md-user' : ''}`}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
MarkdownView.displayName = 'MarkdownView';
