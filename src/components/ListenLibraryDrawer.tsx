import { useEffect, useMemo, useRef, useState } from 'react';
import { FileAudio, MessageSquareText, Mic, Search, X } from 'lucide-react';
import { formatTimestampMmSs } from '../listen/chunker';
import {
  LISTEN_SESSION_TYPES,
  type ListenSession,
  type ListenSessionType,
  type TranscriptPassage,
} from '../listen/contracts';
import { searchListenMemory } from '../listen/search';
import type { StoredContextualChunkRecord } from '../listen/sessionStore';

interface ListenLibraryDrawerProps {
  isOpen: boolean;
  sessions: ListenSession[];
  chunksBySession: Record<string, StoredContextualChunkRecord[]>;
  passagesBySession: Record<string, TranscriptPassage[]>;
  pinnedSessionId: string | null;
  isRecording: boolean;
  onSelectSession: (sessionId: string, highlightChunkId?: string, timestampMs?: number) => void;
  onDiscussSession: (sessionId: string) => void;
  onStartNewListen: () => void;
  onClose: () => void;
}

type StatusFilter = 'all' | 'ready' | 'partial' | 'processing';

const TYPE_LABELS: Record<ListenSessionType, string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Other',
};

const STATUS_LABELS: Record<ListenSession['status'], string> = {
  recording: 'Recording',
  transcribing: 'Transcribing',
  structuring: 'Organizing',
  finalizing: 'Summarizing',
  ready: 'Ready',
  partial: 'Partial',
};

function matchesStatusFilter(session: ListenSession, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'ready') return session.status === 'ready';
  if (filter === 'partial') return session.status === 'partial';
  return (
    session.status === 'recording' ||
    session.status === 'transcribing' ||
    session.status === 'structuring' ||
    session.status === 'finalizing'
  );
}

function formatDateTimeShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Recent';
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
  });
}

export function ListenLibraryDrawer({
  isOpen,
  sessions,
  chunksBySession,
  passagesBySession,
  pinnedSessionId,
  isRecording,
  onSelectSession,
  onDiscussSession,
  onStartNewListen,
  onClose,
}: ListenLibraryDrawerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | ListenSessionType>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 50);
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleEscape, true);
    };
  }, [isOpen, onClose]);

  const filteredResults = useMemo(() => {
    const baseSessions = sessions.filter(
      (s) =>
        (typeFilter === 'all' || s.type === typeFilter) &&
        matchesStatusFilter(s, statusFilter),
    );

    const trimmedQuery = searchQuery.trim();
    if (!trimmedQuery) {
      return baseSessions.map((session) => ({
        session,
        excerpt: session.summary || session.overview || '',
        topChunkId: undefined as string | undefined,
        topTimestampMs: undefined as number | undefined,
      }));
    }

    const filteredIds = new Set(baseSessions.map((s) => s.sessionId));
    const filteredChunks = baseSessions.flatMap((s) => chunksBySession[s.sessionId] ?? []);
    const filteredPassages = baseSessions.flatMap((s) => passagesBySession[s.sessionId] ?? []);

    const response = searchListenMemory(
      {
        sessions: baseSessions,
        chunks: filteredChunks,
        passages: filteredPassages,
      },
      trimmedQuery,
      { maxSessions: 50, maxChunksPerSession: 2, maxPassagesPerChunk: 2 },
    );

    return response.hits
      .filter((hit) => filteredIds.has(hit.session.sessionId))
      .map((hit) => {
        const topCitation = hit.citations[0];
        return {
          session: hit.session,
          excerpt: topCitation?.excerpt || hit.session.summary || hit.session.overview || '',
          topChunkId: topCitation?.chunkId,
          topTimestampMs: topCitation?.startMs,
        };
      });
  }, [chunksBySession, passagesBySession, searchQuery, sessions, statusFilter, typeFilter]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/35 p-3 backdrop-blur-[6px] sm:p-5 dark:bg-black/65"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="listen-library-title"
        className="chrome-frame flex max-h-[88dvh] w-full max-w-[760px] flex-col overflow-hidden rounded-[24px]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-zinc-950/[0.08] px-5 py-4 dark:border-white/[0.08]">
          <div className="min-w-0">
            <h2
              id="listen-library-title"
              className="font-display text-[17px] font-semibold tracking-tight text-zinc-950 dark:text-white"
            >
              Listen Sessions
            </h2>
            <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              Search transcripts, structured insights, notes, and saved audio across sessions.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!isRecording && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartNewListen();
                }}
                className="chrome-button-primary inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold whitespace-nowrap"
              >
                <Mic className="h-3.5 w-3.5" />
                <span>New Listen</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Listen library"
              className="inline-flex h-10 w-10 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <X className="h-[18px] w-[18px]" strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {/* Search & Filters */}
        <div className="space-y-2.5 border-b border-zinc-950/[0.07] px-5 py-3 dark:border-white/[0.07]">
          <div className="flex items-center gap-2.5 rounded-xl border border-zinc-950/12 bg-zinc-950/[0.03] px-3 py-2 dark:border-white/12 dark:bg-white/[0.04]">
            <Search className="h-4 w-4 shrink-0 text-zinc-500" />
            <label htmlFor="listen-library-search" className="sr-only">
              Search all Listen sessions
            </label>
            <input
              id="listen-library-search"
              ref={searchRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder='Search topics, quotes, decisions, or "yesterday"...'
              className="w-full bg-transparent text-sm text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/10 hover:text-zinc-900 dark:hover:bg-white/10 dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Session Type Segmented Filter */}
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by type">
              {(['all', ...LISTEN_SESSION_TYPES] as const).map((typeKey) => {
                const active = typeFilter === typeKey;
                const label = typeKey === 'all' ? 'All types' : TYPE_LABELS[typeKey];
                return (
                  <button
                    key={typeKey}
                    type="button"
                    onClick={() => setTypeFilter(typeKey)}
                    aria-pressed={active}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                        : 'text-zinc-600 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {/* Status Filter */}
            <div className="flex items-center gap-1" role="group" aria-label="Filter by status">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'ready', label: 'Ready' },
                  { id: 'partial', label: 'Partial' },
                  { id: 'processing', label: 'Processing' },
                ] as const
              ).map((st) => {
                const active = statusFilter === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setStatusFilter(st.id)}
                    aria-pressed={active}
                    className={`rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                      active
                        ? 'border border-zinc-950/25 bg-zinc-950/[0.08] text-zinc-950 dark:border-white/25 dark:bg-white/[0.12] dark:text-white'
                        : 'text-zinc-600 hover:bg-zinc-950/[0.05] dark:text-zinc-400 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Sessions List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
          {filteredResults.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center">
              <FileAudio className="h-8 w-8 text-zinc-400 dark:text-zinc-500" strokeWidth={1.5} />
              <p className="mt-3 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                {sessions.length === 0 ? 'No Listen sessions yet' : 'No matching sessions'}
              </p>
              <p className="mt-1 max-w-sm text-xs text-zinc-600 dark:text-zinc-400">
                {sessions.length === 0
                  ? 'Start a Listen session from the composer + menu or New Listen above to capture meetings, lectures, and notes.'
                  : 'Try broadening your search terms or clearing active filters.'}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-zinc-950/[0.08] dark:divide-white/[0.08]">
              {filteredResults.map(({ session, excerpt, topChunkId, topTimestampMs }) => {
                const chunkCount = (chunksBySession[session.sessionId] ?? session.chunkIds).length;
                const isPinned = pinnedSessionId === session.sessionId;
                return (
                  <div
                    key={session.sessionId}
                    className="flex flex-col gap-2.5 py-3.5 first:pt-1 last:pb-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        onSelectSession(session.sessionId, topChunkId, topTimestampMs)
                      }
                      className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-display truncate text-[14.5px] font-semibold text-zinc-950 hover:underline dark:text-white">
                          {session.title}
                        </span>
                      </div>

                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-zinc-600 dark:text-zinc-400">
                        <span className="font-medium text-zinc-800 dark:text-zinc-300">
                          {TYPE_LABELS[session.type]}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{formatDateTimeShort(session.startedAt)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-code">
                          {formatTimestampMmSs(session.activeDurationMs)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {chunkCount} {chunkCount === 1 ? 'section' : 'sections'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{STATUS_LABELS[session.status]}</span>
                      </div>

                      {excerpt && (
                        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                          {excerpt}
                        </p>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5 self-start pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          onDiscussSession(session.sessionId);
                          onClose();
                        }}
                        className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors ${
                          isPinned
                            ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                            : 'border border-zinc-950/15 text-zinc-800 hover:bg-zinc-950/[0.06] dark:border-white/15 dark:text-zinc-200 dark:hover:bg-white/[0.08]'
                        }`}
                      >
                        <MessageSquareText className="h-3.5 w-3.5" />
                        <span>{isPinned ? 'Discussing' : 'Discuss with Miruo'}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
