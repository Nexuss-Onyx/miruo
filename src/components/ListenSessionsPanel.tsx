import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Briefcase,
  Check,
  GraduationCap,
  Layers,
  Loader2,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Search,
  X,
} from 'lucide-react';
import { formatTimestampMmSs } from '../listen/chunker';
import type { ListenSession, ListenSessionType, TranscriptPassage } from '../listen/contracts';
import { searchListenMemory } from '../listen/search';
import type { StoredContextualChunkRecord } from '../listen/sessionStore';
import {
  buildSessionSlug,
  LISTEN_STATUS_LABELS,
  LISTEN_TYPE_LABELS,
  ListenStatusIcon,
  matchesListenStatusFilter,
  PartialProgressGlyph,
  type ListenStatusFilter,
} from './ListenStatusIcon';

/* ------------------------------------------------------------------ */
/*  Props                                                              */
/* ------------------------------------------------------------------ */

interface ListenSessionsPanelProps {
  isOpen: boolean;
  sessions: ListenSession[];
  chunksBySession: Record<string, StoredContextualChunkRecord[]>;
  passagesBySession: Record<string, TranscriptPassage[]>;
  activeSessionId?: string | null;
  pinnedSessionId?: string | null;
  isRecording?: boolean;
  onClose: () => void;
  onStartNewListen?: () => void;
  onSelectSession: (sessionId: string, highlightChunkId?: string, timestampMs?: number) => void;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

type TypeFilter = 'all' | ListenSessionType;

const TYPE_FILTERS: ReadonlyArray<{ key: TypeFilter; icon: typeof Layers; label: string }> = [
  { key: 'all', icon: Layers, label: 'All types' },
  { key: 'meeting', icon: Briefcase, label: 'Meeting' },
  { key: 'lecture', icon: GraduationCap, label: 'Lecture' },
  { key: 'conversation', icon: MessageCircle, label: 'Conversation' },
  { key: 'other', icon: MoreHorizontal, label: 'Other' },
];

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function formatSessionStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Recent';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export function ListenSessionsPanel({
  isOpen,
  sessions,
  chunksBySession,
  passagesBySession,
  activeSessionId = null,
  pinnedSessionId = null,
  isRecording = false,
  onClose,
  onStartNewListen,
  onSelectSession,
}: ListenSessionsPanelProps) {
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<ListenStatusFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  /* Focus search input smoothly when expanded */
  useEffect(() => {
    if (!searchOpen) return;
    const timer = window.setTimeout(() => {
      searchRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [searchOpen]);

  /* Close search bar first, otherwise close panel on Escape */
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (searchOpen) {
          setSearchOpen(false);
          setSearchQuery('');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [isOpen, searchOpen, onClose]);

  const toggleStatusFilter = (target: Exclude<ListenStatusFilter, 'all'>) => {
    setStatusFilter((prev) => (prev === target ? 'all' : target));
  };

  /* Filtered & deep-searched sessions */
  const filteredResults = useMemo(() => {
    const baseSessions = [...sessions]
      .filter(
        (s) =>
          (typeFilter === 'all' || s.type === typeFilter) &&
          matchesListenStatusFilter(s.status, statusFilter),
      )
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

    const trimmedQuery = searchQuery.trim();
    if (!trimmedQuery) {
      return baseSessions.map((session) => ({
        session,
        excerpt: session.mainTopics[0] || '',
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

  const hasActiveProcessing = useMemo(
    () => sessions.some((s) => matchesListenStatusFilter(s.status, 'processing')),
    [sessions],
  );

  if (!isOpen) return null;

  return (
    <>
      {/* Subtle click-away layer */}
      <div className="fixed inset-0 z-40" onClick={onClose} aria-hidden="true" />

      {/* Liquid-glass dropdown panel — anchored top-right */}
      <div
        role="dialog"
        aria-label="Listen sessions"
        className="liquid-glass-panel fixed right-4 top-15 z-50 flex w-[min(356px,calc(100vw-2rem))] origin-top-right flex-col overflow-hidden rounded-[22px]"
        style={{ maxHeight: 'calc(100dvh - 5.25rem)' }}
      >
        {/* ---- Top Icon Control Strip ---- */}
        <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-3">
          {/* Left: Icon-only Type Filters */}
          <div className="flex items-center gap-0.5" role="group" aria-label="Session types">
            {TYPE_FILTERS.map(({ key, icon: Icon, label }) => {
              const active = typeFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTypeFilter(key)}
                  title={label}
                  aria-label={label}
                  aria-pressed={active}
                  className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 ${
                    active
                      ? 'bg-zinc-950/[0.09] text-zinc-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:bg-white/[0.15] dark:text-white dark:shadow-none'
                      : 'text-zinc-500 hover:bg-zinc-950/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200'
                  }`}
                >
                  <Icon size={14} strokeWidth={1.85} />
                </button>
              );
            })}
          </div>

          {/* Right: Status Filter Icons (Ready / Partial / Processing) + Minimal Search */}
          <div className="flex items-center gap-0.5">
            <div className="flex items-center gap-0.5" role="group" aria-label="Session status">
              <button
                type="button"
                onClick={() => toggleStatusFilter('ready')}
                title="Ready"
                aria-label="Filter ready sessions"
                aria-pressed={statusFilter === 'ready'}
                className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 ${
                  statusFilter === 'ready'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:bg-emerald-400/20 dark:text-emerald-300'
                    : 'text-zinc-500 hover:bg-zinc-950/[0.04] hover:text-emerald-600 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-emerald-400'
                }`}
              >
                <Check size={13} strokeWidth={2.4} />
              </button>

              <button
                type="button"
                onClick={() => toggleStatusFilter('partial')}
                title="Partial"
                aria-label="Filter partial sessions"
                aria-pressed={statusFilter === 'partial'}
                className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 ${
                  statusFilter === 'partial'
                    ? 'bg-amber-500/15 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300'
                    : 'text-zinc-500 hover:bg-zinc-950/[0.04] hover:text-amber-600 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-amber-400'
                }`}
              >
                <PartialProgressGlyph className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => toggleStatusFilter('processing')}
                title="Processing"
                aria-label="Filter processing sessions"
                aria-pressed={statusFilter === 'processing'}
                className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 ${
                  statusFilter === 'processing'
                    ? 'bg-zinc-950/[0.1] text-zinc-950 dark:bg-white/[0.16] dark:text-white'
                    : 'text-zinc-500 hover:bg-zinc-950/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200'
                }`}
              >
                <Loader2
                  size={13}
                  strokeWidth={2.2}
                  className={hasActiveProcessing || statusFilter === 'processing' ? 'animate-spin' : ''}
                />
              </button>
            </div>

            <span
              aria-hidden="true"
              className="mx-1 h-3.5 w-px bg-zinc-950/[0.1] dark:bg-white/[0.12]"
            />

            <button
              type="button"
              onClick={() => {
                setSearchOpen((prev) => {
                  const next = !prev;
                  if (!next) setSearchQuery('');
                  return next;
                });
              }}
              title="Search sessions"
              aria-label="Search sessions"
              aria-expanded={searchOpen}
              className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 ${
                searchOpen
                  ? 'bg-zinc-950/[0.09] text-zinc-950 dark:bg-white/[0.15] dark:text-white'
                  : 'text-zinc-500 hover:bg-zinc-950/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200'
              }`}
            >
              <Search size={13.5} strokeWidth={2} />
            </button>
          </div>
        </div>

        {/* ---- Fade-out / Slide-open Search Input Box ---- */}
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            searchOpen ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0'
          }`}
        >
          <div className="overflow-hidden">
            <div className="px-3 pb-2.5">
              <div className="flex items-center gap-2 rounded-xl border border-zinc-950/[0.08] bg-white/55 px-2.5 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] dark:border-white/[0.09] dark:bg-white/[0.05] dark:shadow-none">
                <Search size={12.5} className="shrink-0 text-zinc-400 dark:text-zinc-500" />
                <input
                  ref={searchRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder='Search transcripts, topics, "yesterday"...'
                  aria-label="Search Listen sessions"
                  className="w-full bg-transparent text-[12px] text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className="inline-flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="mx-3 h-px bg-zinc-950/[0.06] dark:bg-white/[0.08]" />

        {/* ---- Session List ---- */}
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5">
          {filteredResults.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 px-4 py-9 text-center">
              <span className="text-[12.5px] font-medium text-zinc-600 dark:text-zinc-300">
                {sessions.length === 0 ? 'No sessions yet' : 'No matching sessions'}
              </span>
              <span className="text-[11px] text-zinc-400 dark:text-zinc-500">
                {sessions.length === 0
                  ? 'Start recording from the Play control to capture conversations.'
                  : 'Try another filter or broaden your search.'}
              </span>
            </div>
          ) : (
            filteredResults.map(({ session, excerpt, topChunkId, topTimestampMs }) => {
              const isActive = activeSessionId === session.sessionId;
              const isPinned = pinnedSessionId === session.sessionId;
              const slug = buildSessionSlug(session.title, session.sessionId, session.startedAt);
              const chunkCount = (chunksBySession[session.sessionId] ?? session.chunkIds).length;

              return (
                <button
                  key={session.sessionId}
                  type="button"
                  onClick={() =>
                    onSelectSession(session.sessionId, topChunkId, topTimestampMs)
                  }
                  className={`group relative flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150 ${
                    isActive
                      ? 'liquid-glass-row-active'
                      : 'hover:bg-white/55 dark:hover:bg-white/[0.07]'
                  }`}
                >
                  {/* Flowly-style slim left edge indicator for active/pinned session */}
                  {(isActive || isPinned) && (
                    <span
                      aria-hidden="true"
                      className={`absolute left-0.5 top-2.5 bottom-2.5 w-[3px] rounded-full ${
                        isActive
                          ? 'bg-zinc-900 dark:bg-white'
                          : 'bg-zinc-400 dark:bg-zinc-500'
                      }`}
                    />
                  )}

                  <div className="min-w-0 flex-1 pl-1">
                    <div className="flex items-center gap-1.5">
                      <p className="truncate text-[13px] font-medium tracking-[-0.01em] text-zinc-900 dark:text-zinc-100">
                        {session.title}
                      </p>
                      {isPinned && (
                        <span className="shrink-0 rounded-full bg-zinc-950/[0.07] px-1.5 py-[1px] text-[9.5px] font-semibold text-zinc-700 dark:bg-white/[0.12] dark:text-zinc-200">
                          Pinned
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-zinc-500 dark:text-zinc-400">
                      <span className="font-mono-code shrink-0">
                        {formatTimestampMmSs(session.activeDurationMs)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{LISTEN_TYPE_LABELS[session.type]}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-code truncate opacity-75">
                        {/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}/.test(session.title)
                          ? session.sessionId.replace(/^lsn_sess_/, '').slice(0, 8)
                          : `${formatSessionStamp(session.startedAt)} · ${slug}`}
                      </span>
                    </div>

                    {searchQuery.trim() && excerpt ? (
                      <p className="mt-1 line-clamp-1 text-[11px] text-zinc-600 dark:text-zinc-300">
                        {typeof topTimestampMs === 'number' && (
                          <span className="font-mono-code mr-1 text-[10px] text-zinc-400 dark:text-zinc-500">
                            [{formatTimestampMmSs(topTimestampMs)}]
                          </span>
                        )}
                        {excerpt}
                      </p>
                    ) : (
                      <p className="mt-0.5 truncate text-[10.5px] text-zinc-400 dark:text-zinc-500">
                        {LISTEN_TYPE_LABELS[session.type]}
                        {chunkCount > 0 ? ` · ${chunkCount} ${chunkCount === 1 ? 'section' : 'sections'}` : ''}
                        {` · ${LISTEN_STATUS_LABELS[session.status]}`}
                      </p>
                    )}
                  </div>

                  {/* Right Status Icon: Ready = tick, Partial = partial ring, Processing = spinner */}
                  <ListenStatusIcon status={session.status} size="sm" />
                </button>
              );
            })
          )}
        </div>

        {/* ---- Subtle Footer Bar ---- */}
        {!isRecording && onStartNewListen && (
          <>
            <div className="mx-3 h-px bg-zinc-950/[0.06] dark:bg-white/[0.08]" />
            <div className="p-1.5">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onStartNewListen();
                }}
                className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-white/60 hover:text-zinc-950 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <Mic size={13} strokeWidth={2} />
                <span>New Listen session</span>
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
