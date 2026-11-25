import { ArrowUpRight, FileAudio, MessageSquareText } from 'lucide-react';
import { formatTimestampMmSs } from '../listen/chunker';
import type { ListenSession } from '../listen/contracts';

interface ListenSessionCardProps {
  session: ListenSession;
  chunkCount: number;
  isPinned?: boolean;
  onOpen: (sessionId: string) => void;
  onPinToDiscuss?: (sessionId: string) => void;
}

const SESSION_TYPE_LABEL: Record<ListenSession['type'], string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Session',
};

const SESSION_STATUS_LABEL: Record<ListenSession['status'], string> = {
  recording: 'Recording',
  transcribing: 'Transcribing',
  structuring: 'Organizing sections',
  finalizing: 'Summarizing',
  ready: 'Ready',
  partial: 'Partial',
};

function formatShortDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Recent';
  return parsed.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

export function ListenSessionCard({
  session,
  chunkCount,
  isPinned = false,
  onOpen,
  onPinToDiscuss,
}: ListenSessionCardProps) {
  const effectiveChunkCount = Math.max(chunkCount, session.chunkIds.length);
  const summaryText =
    session.summary.trim() ||
    session.overview.trim() ||
    (session.status === 'partial'
      ? 'Recorded audio is saved locally. Some transcription or analysis steps are incomplete and can be retried.'
      : 'Audio recorded and saved locally. Structuring sections and overview.');

  return (
    <div
      data-listen-card-id={session.sessionId}
      className="chrome-frame overflow-hidden rounded-2xl transition-shadow"
    >
      <div className="px-4 py-3.5 sm:px-5 sm:py-4">
        {/* Title & Compact Unboxed Metadata */}
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-zinc-950/[0.06] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
            <FileAudio className="h-4 w-4" strokeWidth={1.75} />
          </div>

          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => onOpen(session.sessionId)}
              className="group inline-flex max-w-full items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            >
              <span className="font-display truncate text-[15px] font-semibold tracking-tight text-zinc-950 group-hover:underline dark:text-white">
                {session.title}
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 dark:text-zinc-400" />
            </button>

            <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-zinc-600 dark:text-zinc-400">
              <span className="font-medium text-zinc-800 dark:text-zinc-300">
                {SESSION_TYPE_LABEL[session.type]}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatShortDate(session.startedAt)}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-code">
                {formatTimestampMmSs(session.activeDurationMs)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {effectiveChunkCount} {effectiveChunkCount === 1 ? 'section' : 'sections'}
              </span>
              <span aria-hidden="true">·</span>
              <span
                className={
                  session.status === 'ready'
                    ? 'font-medium text-zinc-900 dark:text-zinc-200'
                    : session.status === 'partial'
                      ? 'font-medium text-zinc-700 dark:text-zinc-300'
                      : 'text-zinc-600 dark:text-zinc-400'
                }
              >
                {SESSION_STATUS_LABEL[session.status]}
              </span>
            </div>
          </div>
        </div>

        {/* Summary Excerpt */}
        <p className="mt-3 line-clamp-3 text-[13.5px] leading-relaxed text-zinc-700 dark:text-zinc-300">
          {summaryText}
        </p>

        {/* Clean Action Strip */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-950/[0.07] pt-2.5 dark:border-white/[0.07]">
          <button
            type="button"
            onClick={() => onOpen(session.sessionId)}
            className="inline-flex min-h-[34px] items-center gap-1.5 text-xs font-medium whitespace-nowrap text-zinc-900 transition-colors hover:text-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-100 dark:hover:text-zinc-300"
          >
            <span>Open session details</span>
          </button>

          {onPinToDiscuss && (
            <button
              type="button"
              onClick={() => onPinToDiscuss(session.sessionId)}
              aria-pressed={isPinned}
              className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 ${
                isPinned
                  ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                  : 'text-zinc-700 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white'
              }`}
            >
              <MessageSquareText className="h-3.5 w-3.5" strokeWidth={1.8} />
              <span>{isPinned ? 'Discussing with Miruo' : 'Discuss with Miruo'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
