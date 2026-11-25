import { Fragment, useState } from 'react';
import { ArrowUpRight, Check, Copy } from 'lucide-react';
import { formatTimestampMmSs } from '../listen/chunker';
import type { ListenSourceCitation } from '../listen/search';

interface MessageContentProps {
  content: string;
  listenCitations?: ListenSourceCitation[];
  onOpenCitation?: (citation: ListenSourceCitation) => void;
}

function renderInline(text: string, keyPrefix: string) {
  // Split inline code (`...`), bold (**...**), and italic (*...*) cleanly without raw HTML injection
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  const parts = text.split(tokenRegex);

  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={key}
          className="font-mono-code break-words rounded bg-zinc-900/[0.06] px-1.5 py-0.5 text-[0.86em] text-zinc-900 dark:bg-white/[0.09] dark:text-zinc-100"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <strong key={key} className="font-semibold text-zinc-950 dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
      return (
        <em key={key} className="italic">
          {part.slice(1, -1)}
        </em>
      );
    }
    return <Fragment key={key}>{part}</Fragment>;
  });
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-zinc-900/10 bg-zinc-950/[0.03] dark:border-white/10 dark:bg-white/[0.03]">
      <div className="flex items-center justify-between border-b border-zinc-900/[0.07] px-3.5 py-2 text-xs text-zinc-500 dark:border-white/[0.07] dark:text-zinc-400">
        <span className="font-mono-code lowercase">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? 'Code copied' : 'Copy code'}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-900/5 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="font-mono-code overflow-x-auto p-3.5 text-[13px] leading-relaxed text-zinc-900 dark:text-zinc-100">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MessageContent({
  content,
  listenCitations,
  onOpenCitation,
}: MessageContentProps) {
  const segments = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-2.5 text-[15px] leading-[1.68] text-zinc-800 dark:text-zinc-200">
      {segments.map((segment, segIdx) => {
        if (segment.startsWith('```') && segment.endsWith('```')) {
          const inner = segment.slice(3, -3);
          const firstNewline = inner.indexOf('\n');
          const language = firstNewline !== -1 ? inner.slice(0, firstNewline).trim() : '';
          const code = firstNewline !== -1 ? inner.slice(firstNewline + 1) : inner;
          return <CodeBlock key={`cb-${segIdx}`} code={code.replace(/\n$/, '')} language={language} />;
        }

        const blocks = segment.split(/\n{2,}/).filter((b) => b.trim().length > 0);
        return blocks.map((block, blockIdx) => {
          const lines = block.split('\n');

          // Unordered list block
          if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
            return (
              <ul
                key={`ul-${segIdx}-${blockIdx}`}
                className="space-y-1.5 pl-4 text-zinc-800 dark:text-zinc-200"
              >
                {lines.map((line, liIdx) => (
                  <li key={liIdx} className="relative pl-2">
                    <span
                      aria-hidden="true"
                      className="absolute -left-2.5 top-[0.65em] h-1 w-1 rounded-full bg-zinc-400 dark:bg-zinc-500"
                    />
                    {renderInline(line.replace(/^\s*[-*]\s+/, ''), `li-${segIdx}-${blockIdx}-${liIdx}`)}
                  </li>
                ))}
              </ul>
            );
          }

          // Ordered list block
          if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
            return (
              <ol
                key={`ol-${segIdx}-${blockIdx}`}
                className="list-decimal space-y-1.5 pl-5 text-zinc-800 marker:text-zinc-400 dark:text-zinc-200 dark:marker:text-zinc-500"
              >
                {lines.map((line, liIdx) => (
                  <li key={liIdx} className="pl-1">
                    {renderInline(line.replace(/^\s*\d+\.\s+/, ''), `oli-${segIdx}-${blockIdx}-${liIdx}`)}
                  </li>
                ))}
              </ol>
            );
          }

          // Clean heading
          const headingMatch = block.match(/^(#{1,3})\s+(.+)$/);
          if (headingMatch && lines.length === 1) {
            return (
              <h3
                key={`h-${segIdx}-${blockIdx}`}
                className="font-display pt-1 text-[16px] font-semibold tracking-tight text-zinc-950 dark:text-white"
              >
                {renderInline(headingMatch[2], `ht-${segIdx}-${blockIdx}`)}
              </h3>
            );
          }

          // Normal paragraph with single line breaks preserved
          return (
            <p key={`p-${segIdx}-${blockIdx}`} className="whitespace-pre-wrap break-words">
              {lines.map((line, lineIdx) => (
                <Fragment key={lineIdx}>
                  {renderInline(line, `pl-${segIdx}-${blockIdx}-${lineIdx}`)}
                  {lineIdx < lines.length - 1 ? '\n' : null}
                </Fragment>
              ))}
            </p>
          );
        });
      })}

      {listenCitations && listenCitations.length > 0 && onOpenCitation && (
        <div
          aria-label="Listen session sources"
          className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-zinc-950/[0.08] pt-2 text-[11.5px] text-zinc-600 dark:border-white/[0.08] dark:text-zinc-400"
        >
          <span className="font-medium text-zinc-500 dark:text-zinc-400">Sources:</span>
          {listenCitations.slice(0, 4).map((citation) => (
            <button
              key={citation.citationId}
              type="button"
              onClick={() => onOpenCitation(citation)}
              title={citation.excerpt}
              className="group inline-flex max-w-full items-center gap-1 text-left font-medium text-zinc-800 underline-offset-2 transition-colors hover:text-zinc-950 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-300 dark:hover:text-white"
            >
              <span className="truncate max-w-[200px]">{citation.sessionTitle}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-code shrink-0">
                {citation.timestampLabel || formatTimestampMmSs(citation.startMs)}
              </span>
              <ArrowUpRight className="h-3 w-3 shrink-0 text-zinc-500 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
