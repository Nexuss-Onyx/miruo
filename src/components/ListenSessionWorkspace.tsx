import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  MessageSquareText,
  NotebookPen,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { ListenAudioStoreAdapter } from '../listen/audioStore';
import { formatTimestampMmSs } from '../listen/chunker';
import {
  LISTEN_AUDIO_RETENTION_POLICIES,
  type ListenAudioRetentionPolicy,
  type ListenSession,
  type TranscriptPassage,
} from '../listen/contracts';
import { searchListenMemory } from '../listen/search';
import type { StoredContextualChunkRecord } from '../listen/sessionStore';
import { ListenAudioPlayer, type ListenAudioSeekRequest } from './ListenAudioPlayer';
import {
  LISTEN_STATUS_LABELS,
  LISTEN_TYPE_LABELS,
  ListenStatusIcon,
} from './ListenStatusIcon';

export interface ListenSessionWorkspaceProps {
  session: ListenSession;
  chunks: StoredContextualChunkRecord[];
  passages: TranscriptPassage[];
  audioStore: ListenAudioStoreAdapter;
  isPinned: boolean;
  initialChunkId?: string | null;
  initialTimestampMs?: number | null;
  onBackToStudio: () => void;
  onPinToDiscuss: (sessionId: string) => void;
  onRenameSession: (sessionId: string, newTitle: string) => Promise<unknown>;
  onAddBookmark: (
    sessionId: string,
    input: { timestampMs: number; label: string; passageId?: string },
  ) => Promise<unknown>;
  onRemoveBookmark: (sessionId: string, bookmarkId: string) => Promise<unknown>;
  onAddAnnotation: (
    sessionId: string,
    input: { text: string; chunkId?: string; passageId?: string; timestampMs?: number },
  ) => Promise<unknown>;
  onUpdateAnnotation: (sessionId: string, annotationId: string, newText: string) => Promise<unknown>;
  onDeleteAnnotation: (sessionId: string, annotationId: string) => Promise<unknown>;
  onCorrectPassage: (
    sessionId: string,
    passageId: string,
    correctedText: string,
  ) => Promise<unknown>;
  onUpdateRetention: (sessionId: string, policy: ListenAudioRetentionPolicy) => Promise<unknown>;
  onRetryIncompleteTasks: (sessionId: string) => Promise<unknown>;
  onDeleteSession: (sessionId: string) => Promise<unknown>;
}

const RETENTION_OPTIONS: Record<ListenAudioRetentionPolicy, string> = {
  retain_indefinitely: 'Keep audio indefinitely',
  retain_90_days: 'Keep audio 90 days',
  retain_30_days: 'Keep audio 30 days',
  transcript_only_after_processing: 'Transcript only (delete audio)',
};

export function ListenSessionWorkspace({
  session,
  chunks,
  passages,
  audioStore,
  isPinned,
  initialChunkId,
  initialTimestampMs,
  onBackToStudio,
  onPinToDiscuss,
  onRenameSession,
  onAddBookmark,
  onRemoveBookmark,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onCorrectPassage,
  onUpdateRetention,
  onRetryIncompleteTasks,
  onDeleteSession,
}: ListenSessionWorkspaceProps) {
  const [inSessionQuery, setInSessionQuery] = useState('');
  const [expandedChunkIds, setExpandedChunkIds] = useState<Set<string>>(new Set());
  const [expandedTranscriptChunkIds, setExpandedTranscriptChunkIds] = useState<Set<string>>(
    new Set(),
  );
  const [highlightedChunkId, setHighlightedChunkId] = useState<string | null>(null);
  const [seekRequest, setSeekRequest] = useState<ListenAudioSeekRequest | null>(null);
  const [playerTimeMs, setPlayerTimeMs] = useState(0);

  // Title rename state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title);

  // Passage inline correction state
  const [editingPassageId, setEditingPassageId] = useState<string | null>(null);
  const [passageDraft, setPassageDraft] = useState('');
  const [revealedRawPassageIds, setRevealedRawPassageIds] = useState<Set<string>>(new Set());

  // Bookmarks & personal annotations
  const [bookmarkLabel, setBookmarkLabel] = useState('');
  const [annotationDraft, setAnnotationDraft] = useState('');
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [editingAnnotationDraft, setEditingAnnotationDraft] = useState('');

  // Retry & permanent deletion confirmation
  const [isRetrying, setIsRetrying] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const chunkElementRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const seekNonceRef = useRef(0);
  const initializedKeyRef = useRef<string | null>(null);

  const passageMap = useMemo(() => {
    const map = new Map<string, TranscriptPassage>();
    for (const p of passages) {
      map.set(p.passageId, p);
    }
    return map;
  }, [passages]);

  /* Sync initial target session/citation without wiping local expansions on mutations */
  useEffect(() => {
    const openKey = `${session.sessionId}|${initialChunkId ?? ''}|${initialTimestampMs ?? ''}`;
    if (initializedKeyRef.current === openKey) return;
    initializedKeyRef.current = openKey;

    setInSessionQuery('');
    setIsEditingTitle(false);
    setTitleDraft(session.title);
    setEditingPassageId(null);
    setRevealedRawPassageIds(new Set());
    setConfirmDeleteOpen(false);
    setBookmarkLabel('');
    setAnnotationDraft('');
    setEditingAnnotationId(null);

    const nextExpanded = new Set<string>();
    const nextTranscripts = new Set<string>();
    if (initialChunkId) {
      nextExpanded.add(initialChunkId);
      nextTranscripts.add(initialChunkId);
      setHighlightedChunkId(initialChunkId);
    } else if (chunks.length > 0) {
      nextExpanded.add(chunks[0].chunkId);
      setHighlightedChunkId(null);
    } else {
      setHighlightedChunkId(null);
    }
    setExpandedChunkIds(nextExpanded);
    setExpandedTranscriptChunkIds(nextTranscripts);

    if (typeof initialTimestampMs === 'number' && Number.isFinite(initialTimestampMs)) {
      seekNonceRef.current += 1;
      const targetMs = Math.max(0, initialTimestampMs);
      setSeekRequest({ timestampMs: targetMs, nonce: seekNonceRef.current, autoPlay: false });
      setPlayerTimeMs(targetMs);
    } else {
      setSeekRequest(null);
      setPlayerTimeMs(0);
    }

    if (initialChunkId) {
      const timer = window.setTimeout(() => {
        chunkElementRefs.current.get(initialChunkId)?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      }, 120);
      return () => window.clearTimeout(timer);
    }
  }, [chunks, initialChunkId, initialTimestampMs, session.sessionId, session.title]);

  const triggerSeek = useCallback((timestampMs: number, autoPlay = true) => {
    seekNonceRef.current += 1;
    setSeekRequest({
      timestampMs: Math.max(0, Math.round(timestampMs)),
      nonce: seekNonceRef.current,
      autoPlay,
    });
  }, []);

  const searchResult = useMemo(() => {
    const trimmed = inSessionQuery.trim();
    if (!trimmed) return null;
    return searchListenMemory(
      { sessions: [session], chunks, passages },
      trimmed,
      {
        scope: { mode: 'session', sessionId: session.sessionId, userId: session.userId },
        maxSessions: 1,
        maxChunksPerSession: 24,
        maxPassagesPerChunk: 5,
      },
    );
  }, [chunks, inSessionQuery, passages, session]);

  const matchingChunkIds = useMemo(() => {
    if (!searchResult) return null;
    const hit = searchResult.hits[0];
    if (!hit) return new Set<string>();
    return new Set(hit.topChunks.map((c) => c.chunk.chunkId));
  }, [searchResult]);

  const sortedChunks = useMemo(
    () => [...chunks].sort((a, b) => a.index - b.index || a.startMs - b.startMs),
    [chunks],
  );
  const displayedChunks = matchingChunkIds
    ? sortedChunks.filter((c) => matchingChunkIds.has(c.chunkId))
    : sortedChunks;

  const toggleChunkExpand = (chunkId: string) => {
    setExpandedChunkIds((prev) => {
      const next = new Set(prev);
      if (next.has(chunkId)) next.delete(chunkId);
      else next.add(chunkId);
      return next;
    });
  };

  const toggleTranscriptExpand = (chunkId: string) => {
    setExpandedTranscriptChunkIds((prev) => {
      const next = new Set(prev);
      if (next.has(chunkId)) next.delete(chunkId);
      else next.add(chunkId);
      return next;
    });
  };

  const handleSaveTitle = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed) return;
    await onRenameSession(session.sessionId, trimmed);
    setIsEditingTitle(false);
  };

  const handleSavePassageEdit = async (passageId: string) => {
    const trimmed = passageDraft.trim();
    if (!trimmed) return;
    await onCorrectPassage(session.sessionId, passageId, trimmed);
    setEditingPassageId(null);
    setPassageDraft('');
  };

  const handleCreateBookmark = async () => {
    await onAddBookmark(session.sessionId, {
      timestampMs: playerTimeMs,
      label: bookmarkLabel.trim() || `Moment at ${formatTimestampMmSs(playerTimeMs)}`,
    });
    setBookmarkLabel('');
  };

  const handleCreateAnnotation = async () => {
    const trimmed = annotationDraft.trim();
    if (!trimmed) return;
    await onAddAnnotation(session.sessionId, {
      text: trimmed,
      timestampMs: playerTimeMs,
    });
    setAnnotationDraft('');
  };

  const handleRetry = async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      await onRetryIncompleteTasks(session.sessionId);
    } finally {
      setIsRetrying(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    try {
      await onDeleteSession(session.sessionId);
    } finally {
      setIsDeleting(false);
    }
  };

  const startedLabel = new Date(session.startedAt).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const renderPassageRow = (p: TranscriptPassage, padRawClass = 'pl-12') => {
    const isEditingThis = editingPassageId === p.passageId;
    const rawVisible = revealedRawPassageIds.has(p.passageId);

    return (
      <div
        key={p.passageId}
        data-passage-id={p.passageId}
        className="group/pas space-y-1 text-[13px] leading-relaxed"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => triggerSeek(p.startMs)}
              title={`Play audio from ${formatTimestampMmSs(p.startMs)}`}
              className="font-mono-code mr-2 inline-block cursor-pointer text-[11px] font-medium text-zinc-500 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
            >
              [{formatTimestampMmSs(p.startMs)}]
            </button>
            {p.speakerLabel && (
              <span className="mr-1.5 font-semibold text-zinc-950 dark:text-white">
                {p.speakerLabel}:
              </span>
            )}
            {!isEditingThis && (
              <span className="text-zinc-800 dark:text-zinc-200">{p.text}</span>
            )}
            {p.userEdited && !isEditingThis && (
              <span className="ml-2 text-[11px] text-zinc-500 dark:text-zinc-400">(edited)</span>
            )}
            {p.confidence === 'uncertain' && !p.userEdited && (
              <span className="ml-1.5 text-[11px] text-zinc-500">[uncertain]</span>
            )}
          </div>

          {!isEditingThis && (
            <div className="flex shrink-0 items-center gap-1 opacity-85 transition-opacity sm:opacity-0 sm:group-hover/pas:opacity-100 focus-within:opacity-100">
              <button
                type="button"
                onClick={() =>
                  void onAddBookmark(session.sessionId, {
                    timestampMs: p.startMs,
                    label: p.text.slice(0, 60),
                    passageId: p.passageId,
                  })
                }
                title="Bookmark moment"
                aria-label="Bookmark this moment"
                className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <Bookmark className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingPassageId(p.passageId);
                  setPassageDraft(p.text);
                }}
                title="Correct transcript text"
                aria-label="Edit transcript passage"
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <Edit3 className="h-3 w-3" />
                <span>Edit</span>
              </button>
            </div>
          )}
        </div>

        {isEditingThis && (
          <div className="mt-1 space-y-2">
            <textarea
              rows={2}
              value={passageDraft}
              onChange={(e) => setPassageDraft(e.target.value)}
              aria-label="Edit passage text"
              className="w-full rounded-xl border border-zinc-950/15 bg-white/80 p-2.5 text-xs text-zinc-950 focus:outline-none dark:border-white/20 dark:bg-zinc-900 dark:text-zinc-100"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSavePassageEdit(p.passageId)}
                className="chrome-button-primary inline-flex min-h-[28px] cursor-pointer items-center rounded-full px-3 text-[11px] font-semibold"
              >
                Save correction
              </button>
              <button
                type="button"
                onClick={() => setEditingPassageId(null)}
                className="inline-flex min-h-[28px] cursor-pointer items-center rounded-full px-2.5 text-[11px] text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400"
              >
                Cancel
              </button>
              <span className="text-[11px] text-zinc-500">
                Original transcript stays preserved for audit.
              </span>
            </div>
          </div>
        )}

        {p.userEdited && p.rawText !== p.text && !isEditingThis && (
          <div className={padRawClass}>
            <button
              type="button"
              onClick={() => {
                setRevealedRawPassageIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(p.passageId)) next.delete(p.passageId);
                  else next.add(p.passageId);
                  return next;
                });
              }}
              className="cursor-pointer text-[11px] text-zinc-500 underline-offset-2 hover:underline dark:text-zinc-400"
            >
              {rawVisible ? 'Hide original raw text' : 'Show original raw text'}
            </button>
            {rawVisible && (
              <p className="mt-1 text-xs italic text-zinc-500 dark:text-zinc-400">
                Original: {p.rawText}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="h-full w-full overflow-y-auto overscroll-contain">
      <div className="mx-auto flex w-full max-w-[1140px] flex-col gap-5 px-4 pb-16 pt-4 sm:px-6 sm:pt-5">
        {/* ---- Top Navigation & Session Title Bar (leaves right space for floating MicVoice + X) ---- */}
        <header className="flex flex-col gap-4 pr-24">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onBackToStudio}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-zinc-950/[0.09] bg-white/60 px-3 text-[12px] font-medium text-zinc-700 backdrop-blur-md transition-all hover:bg-white/90 hover:text-zinc-950 dark:border-white/[0.1] dark:bg-white/[0.07] dark:text-zinc-300 dark:hover:bg-white/[0.12] dark:hover:text-white"
            >
              <ArrowLeft size={13.5} strokeWidth={2} />
              <span>Studio</span>
            </button>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0 flex-1">
              {isEditingTitle ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSaveTitle();
                      if (e.key === 'Escape') setIsEditingTitle(false);
                    }}
                    aria-label="Session title"
                    autoFocus
                    className="min-w-[220px] flex-1 rounded-xl border border-zinc-950/18 bg-white/75 px-3.5 py-2 text-[17px] font-semibold text-zinc-950 focus:outline-none dark:border-white/20 dark:bg-zinc-900 dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveTitle()}
                    className="chrome-button-primary inline-flex min-h-[34px] cursor-pointer items-center gap-1 rounded-full px-3.5 text-xs font-semibold"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingTitle(false)}
                    className="inline-flex min-h-[34px] cursor-pointer items-center rounded-full px-3 text-xs text-zinc-600 hover:bg-zinc-950/[0.07] dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h1 className="font-display truncate text-[22px] font-semibold tracking-tight text-zinc-950 sm:text-[26px] dark:text-white">
                    {session.title}
                  </h1>
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(session.title);
                      setIsEditingTitle(true);
                    }}
                    aria-label="Rename session"
                    title="Rename session"
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-zinc-600 dark:text-zinc-400">
                <ListenStatusIcon status={session.status} size="sm" />
                <span className="font-medium text-zinc-900 dark:text-zinc-200">
                  {LISTEN_STATUS_LABELS[session.status]}
                </span>
                <span aria-hidden="true">·</span>
                <span>{LISTEN_TYPE_LABELS[session.type] ?? 'Session'}</span>
                <span aria-hidden="true">·</span>
                <span>{startedLabel}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-code">
                  {formatTimestampMmSs(session.activeDurationMs)}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {chunks.length} {chunks.length === 1 ? 'section' : 'sections'}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {(session.status === 'partial' || session.failedTasksCount > 0) && (
                <button
                  type="button"
                  onClick={() => void handleRetry()}
                  disabled={isRetrying}
                  className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-full border border-zinc-950/16 bg-white/60 px-3.5 text-xs font-medium whitespace-nowrap text-zinc-900 backdrop-blur-sm transition-colors hover:bg-white/90 disabled:opacity-50 dark:border-white/16 dark:bg-white/[0.06] dark:text-zinc-100 dark:hover:bg-white/[0.12]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
                  <span>{isRetrying ? 'Retrying...' : 'Retry tasks'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onPinToDiscuss(session.sessionId)}
                aria-pressed={isPinned}
                className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs font-semibold whitespace-nowrap transition-all ${
                  isPinned
                    ? 'bg-zinc-950 text-white shadow-sm dark:bg-white dark:text-zinc-950'
                    : 'chrome-button-primary'
                }`}
              >
                <MessageSquareText className="h-3.5 w-3.5" />
                <span>{isPinned ? 'Discussing with Miruo' : 'Discuss with Miruo'}</span>
              </button>
            </div>
          </div>
        </header>

        {/* ---- Sticky Audio Deck & In-Session Search ---- */}
        <section className="liquid-glass-surface space-y-3 rounded-[22px] p-3.5 sm:p-4">
          <ListenAudioPlayer
            sessionId={session.sessionId}
            totalDurationMs={session.activeDurationMs}
            audioStore={audioStore}
            bookmarks={session.bookmarks}
            seekRequest={seekRequest}
            onTimeUpdate={setPlayerTimeMs}
          />

          <div className="flex items-center gap-2.5 rounded-xl border border-zinc-950/[0.08] bg-white/55 px-3 py-2 dark:border-white/[0.08] dark:bg-white/[0.04]">
            <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
            <label htmlFor="listen-workspace-search" className="sr-only">
              Search inside session
            </label>
            <input
              id="listen-workspace-search"
              type="text"
              value={inSessionQuery}
              onChange={(e) => {
                const val = e.target.value;
                setInSessionQuery(val);
                if (val.trim()) {
                  setExpandedChunkIds(new Set(chunks.map((c) => c.chunkId)));
                  setExpandedTranscriptChunkIds(new Set(chunks.map((c) => c.chunkId)));
                }
              }}
              placeholder="Search sections, transcript lines, topics, decisions inside this session..."
              className="w-full bg-transparent text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
            {inSessionQuery && (
              <button
                type="button"
                onClick={() => setInSessionQuery('')}
                aria-label="Clear session search"
                className="cursor-pointer text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </section>

        {/* ---- Two-Column Editorial Workspace Grid ---- */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left / Main Document & Chronological Timeline */}
          <div className="space-y-5 lg:col-span-8">
            {/* Overview & Structured Insights */}
            {!inSessionQuery.trim() &&
              (session.summary ||
                session.overview ||
                session.mainTopics.length > 0 ||
                session.decisions.length > 0 ||
                session.actionItems.length > 0 ||
                session.questions.length > 0) && (
                <section className="liquid-glass-surface space-y-4 rounded-[22px] p-5">
                  {(session.summary || session.overview) && (
                    <div className="space-y-1.5">
                      <h2 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                        Overview
                      </h2>
                      <p className="text-[14.5px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                        {session.summary || session.overview}
                      </p>
                      {session.mainTopics.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-2">
                          {session.mainTopics.map((topic, i) => (
                            <span
                              key={i}
                              className="rounded-full border border-zinc-950/[0.08] bg-white/60 px-2.5 py-0.5 text-[11px] font-medium text-zinc-700 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-300"
                            >
                              {topic}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {(session.decisions.length > 0 ||
                    session.actionItems.length > 0 ||
                    session.questions.length > 0) && (
                    <div className="grid gap-4 border-t border-zinc-950/[0.07] pt-4 sm:grid-cols-2 dark:border-white/[0.08]">
                      {session.decisions.length > 0 && (
                        <div className="space-y-2">
                          <h3 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                            Decisions
                          </h3>
                          <ul className="space-y-1.5 text-[13px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                            {session.decisions.map((dec, idx) => {
                              const refTime = dec.references[0]?.startMs;
                              return (
                                <li key={idx} className="flex items-start justify-between gap-2">
                                  <span>
                                    • {dec.text}
                                    {dec.confidence === 'uncertain' && (
                                      <span className="ml-1 text-[11px] text-zinc-500">
                                        [uncertain]
                                      </span>
                                    )}
                                  </span>
                                  {typeof refTime === 'number' && (
                                    <button
                                      type="button"
                                      onClick={() => triggerSeek(refTime)}
                                      className="font-mono-code shrink-0 cursor-pointer text-[11px] font-medium text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
                                    >
                                      {formatTimestampMmSs(refTime)}
                                    </button>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {session.actionItems.length > 0 && (
                        <div className="space-y-2">
                          <h3 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                            Action Items
                          </h3>
                          <ul className="space-y-1.5 text-[13px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                            {session.actionItems.map((act, idx) => {
                              const refTime = act.references[0]?.startMs;
                              return (
                                <li key={idx} className="flex items-start justify-between gap-2">
                                  <span>
                                    • {act.description}
                                    {(act.ownerLabel || act.dueHint) && (
                                      <span className="ml-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                                        ({[act.ownerLabel, act.dueHint].filter(Boolean).join(' · ')})
                                      </span>
                                    )}
                                  </span>
                                  {typeof refTime === 'number' && (
                                    <button
                                      type="button"
                                      onClick={() => triggerSeek(refTime)}
                                      className="font-mono-code shrink-0 cursor-pointer text-[11px] font-medium text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
                                    >
                                      {formatTimestampMmSs(refTime)}
                                    </button>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {session.questions.length > 0 && (
                        <div className="space-y-2 sm:col-span-2">
                          <h3 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                            Open Questions
                          </h3>
                          <ul className="space-y-1 text-[13px] text-zinc-800 dark:text-zinc-200">
                            {session.questions.map((q, idx) => (
                              <li key={idx}>• {q}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

            {/* Chronological Contextual Chunks */}
            <section className="liquid-glass-surface space-y-3 rounded-[22px] p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                  {inSessionQuery.trim()
                    ? `Matching Sections (${displayedChunks.length})`
                    : `Chronological Sections (${sortedChunks.length})`}
                </h2>
              </div>

              {displayedChunks.length === 0 ? (
                <p className="py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {inSessionQuery.trim()
                    ? `No sections or transcript lines matching "${inSessionQuery}".`
                    : passages.length > 0
                      ? 'Transcript captured below — sections will appear once organization finishes.'
                      : 'No contextual sections recorded yet.'}
                </p>
              ) : (
                <div className="divide-y divide-zinc-950/[0.07] dark:divide-white/[0.08]">
                  {displayedChunks.map((chunk) => {
                    const isExpanded = expandedChunkIds.has(chunk.chunkId);
                    const isTranscriptOpen = expandedTranscriptChunkIds.has(chunk.chunkId);
                    const isHighlighted = highlightedChunkId === chunk.chunkId;
                    const structured = chunk.structured;
                    const chunkPassages = chunk.passageIds
                      .map((id) => passageMap.get(id))
                      .filter((p): p is TranscriptPassage => Boolean(p));

                    return (
                      <div
                        key={chunk.chunkId}
                        ref={(node) => {
                          if (node) chunkElementRefs.current.set(chunk.chunkId, node);
                          else chunkElementRefs.current.delete(chunk.chunkId);
                        }}
                        data-chunk-id={chunk.chunkId}
                        className={`py-4 first:pt-1 last:pb-1 transition-colors ${
                          isHighlighted
                            ? 'rounded-xl bg-white/55 px-3 dark:bg-white/[0.05]'
                            : ''
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => triggerSeek(chunk.startMs)}
                                title={`Play audio from ${formatTimestampMmSs(chunk.startMs)}`}
                                className="font-mono-code inline-flex cursor-pointer items-center gap-1 rounded-md border border-zinc-950/12 bg-white/60 px-2 py-0.5 text-[11px] font-medium text-zinc-800 transition-colors hover:bg-zinc-950 hover:text-white dark:border-white/15 dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white dark:hover:text-zinc-950"
                              >
                                <Play className="h-2.5 w-2.5" />
                                <span>
                                  {formatTimestampMmSs(chunk.startMs)} –{' '}
                                  {formatTimestampMmSs(chunk.endMs)}
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleChunkExpand(chunk.chunkId)}
                                className="cursor-pointer text-left text-[15px] font-semibold text-zinc-950 hover:underline dark:text-white"
                              >
                                {structured?.title || chunk.title}
                              </button>
                            </div>
                            {structured?.summary && (
                              <p className="mt-1.5 text-[13.5px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                                {structured.summary}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => toggleChunkExpand(chunk.chunkId)}
                            aria-label={isExpanded ? 'Collapse section' : 'Expand section'}
                            aria-expanded={isExpanded}
                            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                          >
                            {isExpanded ? (
                              <ChevronUp className="h-4 w-4" />
                            ) : (
                              <ChevronDown className="h-4 w-4" />
                            )}
                          </button>
                        </div>

                        {isExpanded && (
                          <div className="mt-3 space-y-3 pl-1">
                            {structured && (
                              <div className="space-y-2.5 text-[13px] text-zinc-700 dark:text-zinc-300">
                                {structured.keyPoints.length > 0 && (
                                  <div>
                                    <p className="text-[11px] font-semibold text-zinc-500 uppercase dark:text-zinc-400">
                                      Key Points
                                    </p>
                                    <ul className="mt-1 space-y-1">
                                      {structured.keyPoints.map((kp, i) => (
                                        <li key={i}>• {kp}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {structured.highlights.length > 0 && (
                                  <div>
                                    <p className="text-[11px] font-semibold text-zinc-500 uppercase dark:text-zinc-400">
                                      Highlights
                                    </p>
                                    <ul className="mt-1 space-y-1.5">
                                      {structured.highlights.map((hl, i) => {
                                        const hlStart = hl.references[0]?.startMs ?? chunk.startMs;
                                        return (
                                          <li
                                            key={i}
                                            className="flex flex-wrap items-baseline justify-between gap-2"
                                          >
                                            <span>
                                              <strong className="font-medium text-zinc-950 dark:text-white">
                                                {hl.label}:
                                              </strong>{' '}
                                              “{hl.quote}”
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() => triggerSeek(hlStart)}
                                              className="font-mono-code shrink-0 cursor-pointer text-[11px] text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
                                            >
                                              {formatTimestampMmSs(hlStart)}
                                            </button>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  </div>
                                )}

                                {(structured.entities.length > 0 || structured.facts.length > 0) && (
                                  <div className="text-xs text-zinc-600 dark:text-zinc-400">
                                    {structured.entities.length > 0 && (
                                      <p>
                                        <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                                          Entities:{' '}
                                        </span>
                                        {structured.entities.join(' · ')}
                                      </p>
                                    )}
                                    {structured.facts.length > 0 && (
                                      <p className="mt-1">
                                        <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                                          Facts:{' '}
                                        </span>
                                        {structured.facts.map((f) => f.text).join(' · ')}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                            <div className="flex items-center gap-3 pt-1">
                              <button
                                type="button"
                                onClick={() => toggleTranscriptExpand(chunk.chunkId)}
                                aria-expanded={isTranscriptOpen}
                                className="inline-flex min-h-[30px] cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-950/12 bg-white/50 px-2.5 text-xs font-medium text-zinc-800 transition-colors hover:bg-white/80 dark:border-white/14 dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.09]"
                              >
                                <span>
                                  {isTranscriptOpen
                                    ? 'Hide transcript'
                                    : `Show transcript (${chunkPassages.length})`}
                                </span>
                              </button>
                            </div>

                            {isTranscriptOpen && (
                              <div className="space-y-2.5 rounded-xl border border-zinc-950/[0.05] bg-white/45 p-3 dark:border-white/[0.06] dark:bg-white/[0.03]">
                                {chunkPassages.length === 0 ? (
                                  <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                                    {chunk.transcript}
                                  </pre>
                                ) : (
                                  chunkPassages.map((p) => renderPassageRow(p))
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Fallback chronological transcript passages when chunks aren't structured yet */}
              {chunks.length === 0 && passages.length > 0 && (
                <div className="space-y-2.5 rounded-xl border border-zinc-950/[0.05] bg-white/45 p-3.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
                  {passages.map((p) => renderPassageRow(p, 'pl-10'))}
                </div>
              )}
            </section>
          </div>

          {/* Right Rail: Bookmarks, Personal Notes & Privacy Controls */}
          <aside className="space-y-5 lg:col-span-4">
            {/* Bookmarks Card */}
            <section className="liquid-glass-surface space-y-3 rounded-[22px] p-4.5">
              <h2 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                <Bookmark className="h-3.5 w-3.5" />
                <span>Bookmarks ({session.bookmarks.length})</span>
              </h2>

              <div className="flex flex-col gap-2">
                <input
                  type="text"
                  value={bookmarkLabel}
                  onChange={(e) => setBookmarkLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateBookmark();
                  }}
                  placeholder={`Label for ${formatTimestampMmSs(playerTimeMs)}...`}
                  aria-label="Bookmark label"
                  className="w-full rounded-xl border border-zinc-950/12 bg-white/60 px-3 py-2 text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:border-white/12 dark:bg-white/[0.05] dark:text-zinc-100"
                />
                <button
                  type="button"
                  onClick={() => void handleCreateBookmark()}
                  className="chrome-button-primary inline-flex min-h-[34px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-semibold whitespace-nowrap"
                >
                  <Bookmark className="h-3.5 w-3.5" />
                  <span>Bookmark {formatTimestampMmSs(playerTimeMs)}</span>
                </button>
              </div>

              {session.bookmarks.length === 0 ? (
                <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  No bookmarks yet. Click any transcript bookmark icon or pin current timestamp above.
                </p>
              ) : (
                <div className="divide-y divide-zinc-950/[0.06] dark:divide-white/[0.07]">
                  {session.bookmarks.map((bm) => (
                    <div key={bm.bookmarkId} className="flex items-center justify-between gap-2 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => triggerSeek(bm.timestampMs)}
                          className="font-mono-code shrink-0 cursor-pointer rounded-md border border-zinc-950/12 bg-white/60 px-2 py-0.5 text-[11px] font-medium text-zinc-800 hover:bg-zinc-950 hover:text-white dark:border-white/14 dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white dark:hover:text-zinc-950"
                        >
                          {formatTimestampMmSs(bm.timestampMs)}
                        </button>
                        <span className="truncate text-xs text-zinc-800 dark:text-zinc-200">
                          {bm.label}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void onRemoveBookmark(session.sessionId, bm.bookmarkId)}
                        aria-label="Remove bookmark"
                        className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Personal Annotations Card */}
            <section className="liquid-glass-surface space-y-3 rounded-[22px] p-4.5">
              <h2 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                <NotebookPen className="h-3.5 w-3.5" />
                <span>Personal Notes ({session.annotations.length})</span>
              </h2>

              <div className="space-y-2">
                <textarea
                  rows={2}
                  value={annotationDraft}
                  onChange={(e) => setAnnotationDraft(e.target.value)}
                  placeholder="Add a note, follow-up, or reminder for this session..."
                  aria-label="Personal annotation text"
                  className="w-full rounded-xl border border-zinc-950/12 bg-white/60 px-3 py-2 text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:border-white/12 dark:bg-white/[0.05] dark:text-zinc-100"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={!annotationDraft.trim()}
                    onClick={() => void handleCreateAnnotation()}
                    className="chrome-button-primary inline-flex min-h-[32px] cursor-pointer items-center rounded-full px-3.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    Add note
                  </button>
                </div>
              </div>

              {session.annotations.length === 0 ? (
                <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  Personal notes stay searchable across all Listen memory.
                </p>
              ) : (
                <div className="divide-y divide-zinc-950/[0.06] dark:divide-white/[0.07]">
                  {session.annotations.map((ann) => {
                    const isEditingAnn = editingAnnotationId === ann.annotationId;
                    return (
                      <div key={ann.annotationId} className="space-y-2 py-2.5">
                        {isEditingAnn ? (
                          <div className="space-y-2">
                            <textarea
                              rows={2}
                              value={editingAnnotationDraft}
                              onChange={(e) => setEditingAnnotationDraft(e.target.value)}
                              className="w-full rounded-lg border border-zinc-950/18 bg-white/85 p-2 text-xs text-zinc-950 dark:border-white/20 dark:bg-zinc-900 dark:text-zinc-100"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={async () => {
                                  if (!editingAnnotationDraft.trim()) return;
                                  await onUpdateAnnotation(
                                    session.sessionId,
                                    ann.annotationId,
                                    editingAnnotationDraft,
                                  );
                                  setEditingAnnotationId(null);
                                }}
                                className="chrome-button-primary cursor-pointer rounded-full px-3 py-1 text-[11px] font-semibold"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingAnnotationId(null)}
                                className="cursor-pointer text-[11px] text-zinc-600 dark:text-zinc-400"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                                {ann.text}
                              </p>
                              {typeof ann.timestampMs === 'number' && (
                                <button
                                  type="button"
                                  onClick={() => triggerSeek(ann.timestampMs!)}
                                  className="font-mono-code cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
                                >
                                  {formatTimestampMmSs(ann.timestampMs)}
                                </button>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingAnnotationId(ann.annotationId);
                                  setEditingAnnotationDraft(ann.text);
                                }}
                                aria-label="Edit annotation"
                                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                              >
                                <Edit3 className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void onDeleteAnnotation(session.sessionId, ann.annotationId)
                                }
                                aria-label="Delete annotation"
                                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Audio Storage & Privacy Controls Card */}
            <section className="liquid-glass-surface space-y-4 rounded-[22px] p-4.5">
              <h2 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:text-zinc-400">
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>Audio & Privacy</span>
              </h2>

              <div className="space-y-1.5">
                <label
                  htmlFor="listen-workspace-retention"
                  className="block text-xs font-medium text-zinc-800 dark:text-zinc-200"
                >
                  Local audio retention
                </label>
                <select
                  id="listen-workspace-retention"
                  value={session.audioRetentionPolicy}
                  onChange={(e) =>
                    void onUpdateRetention(
                      session.sessionId,
                      e.target.value as ListenAudioRetentionPolicy,
                    )
                  }
                  className="w-full rounded-xl border border-zinc-950/14 bg-white/65 px-3 py-2 text-xs text-zinc-950 focus:outline-none dark:border-white/14 dark:bg-[#141417] dark:text-zinc-100"
                >
                  {LISTEN_AUDIO_RETENTION_POLICIES.map((policy) => (
                    <option key={policy} value={policy}>
                      {RETENTION_OPTIONS[policy]}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  Switching to transcript-only removes stored audio segments while keeping
                  summaries and transcript passages.
                </p>
              </div>

              <div className="border-t border-zinc-950/[0.07] pt-3.5 dark:border-white/[0.08]">
                {!confirmDeleteOpen ? (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteOpen(true)}
                    className="inline-flex min-h-[34px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-zinc-950/15 px-3.5 text-xs font-semibold text-zinc-800 transition-colors hover:bg-zinc-950 hover:text-white dark:border-white/16 dark:text-zinc-200 dark:hover:bg-white dark:hover:text-zinc-950"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete session permanently</span>
                  </button>
                ) : (
                  <div className="space-y-2.5 rounded-xl border border-zinc-950/15 bg-white/50 p-3 dark:border-white/16 dark:bg-white/[0.04]">
                    <p className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                      This permanently removes audio, transcript, and notes from this device.
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => void handleConfirmDelete()}
                        className="chrome-button-primary inline-flex min-h-[30px] flex-1 cursor-pointer items-center justify-center rounded-full px-3 text-xs font-semibold disabled:opacity-50"
                      >
                        {isDeleting ? 'Deleting...' : 'Confirm delete'}
                      </button>
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => setConfirmDeleteOpen(false)}
                        className="inline-flex min-h-[30px] cursor-pointer items-center rounded-full px-3 text-xs font-medium text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
