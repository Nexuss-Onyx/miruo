import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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

interface ListenSessionModalProps {
  isOpen: boolean;
  session: ListenSession | null;
  chunks: StoredContextualChunkRecord[];
  passages: TranscriptPassage[];
  audioStore: ListenAudioStoreAdapter;
  isPinned: boolean;
  initialChunkId?: string | null;
  initialTimestampMs?: number | null;
  onClose: () => void;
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

const TYPE_LABEL: Record<ListenSession['type'], string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Session',
};

export function ListenSessionModal({
  isOpen,
  session,
  chunks,
  passages,
  audioStore,
  isPinned,
  initialChunkId,
  initialTimestampMs,
  onClose,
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
}: ListenSessionModalProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'notes' | 'manage'>('overview');
  const [inSessionQuery, setInSessionQuery] = useState('');
  const [expandedChunkIds, setExpandedChunkIds] = useState<Set<string>>(new Set());
  const [expandedTranscriptChunkIds, setExpandedTranscriptChunkIds] = useState<Set<string>>(
    new Set(),
  );
  const [highlightedChunkId, setHighlightedChunkId] = useState<string | null>(null);
  const [seekRequest, setSeekRequest] = useState<ListenAudioSeekRequest | null>(null);
  const [playerTimeMs, setPlayerTimeMs] = useState(0);

  // Title editing state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');

  // Passage inline edit state
  const [editingPassageId, setEditingPassageId] = useState<string | null>(null);
  const [passageDraft, setPassageDraft] = useState('');
  const [revealedRawPassageIds, setRevealedRawPassageIds] = useState<Set<string>>(new Set());

  // Bookmark & annotation forms
  const [bookmarkLabel, setBookmarkLabel] = useState('');
  const [annotationDraft, setAnnotationDraft] = useState('');
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [editingAnnotationDraft, setEditingAnnotationDraft] = useState('');

  // Retry & Delete confirmation state
  const [isRetrying, setIsRetrying] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const chunkElementRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const seekNonceRef = useRef(0);
  const initializedOpenKeyRef = useRef<string | null>(null);

  const passageMap = useMemo(() => {
    const map = new Map<string, TranscriptPassage>();
    for (const p of passages) {
      map.set(p.passageId, p);
    }
    return map;
  }, [passages]);

  // Reset modal internal state only on open or target session/citation change (never wipe active tab/expanded transcripts on edits)
  useEffect(() => {
    if (!isOpen || !session) {
      initializedOpenKeyRef.current = null;
      return;
    }

    const openKey = `${session.sessionId}|${initialChunkId ?? ''}|${initialTimestampMs ?? ''}`;
    if (initializedOpenKeyRef.current === openKey) {
      return;
    }
    initializedOpenKeyRef.current = openKey;

    setActiveTab('overview');
    setInSessionQuery('');
    setIsEditingTitle(false);
    setTitleDraft(session.title);
    setEditingPassageId(null);
    setConfirmDeleteOpen(false);
    setBookmarkLabel('');
    setAnnotationDraft('');
    setEditingAnnotationId(null);

    const nextExpandedChunks = new Set<string>();
    const nextExpandedTranscripts = new Set<string>();

    if (initialChunkId) {
      nextExpandedChunks.add(initialChunkId);
      nextExpandedTranscripts.add(initialChunkId);
      setHighlightedChunkId(initialChunkId);
    } else if (chunks.length > 0) {
      nextExpandedChunks.add(chunks[0].chunkId);
      setHighlightedChunkId(null);
    }
    setExpandedChunkIds(nextExpandedChunks);
    setExpandedTranscriptChunkIds(nextExpandedTranscripts);

    if (typeof initialTimestampMs === 'number' && Number.isFinite(initialTimestampMs)) {
      seekNonceRef.current += 1;
      setSeekRequest({
        timestampMs: Math.max(0, initialTimestampMs),
        nonce: seekNonceRef.current,
        autoPlay: false,
      });
      setPlayerTimeMs(Math.max(0, initialTimestampMs));
    } else {
      setSeekRequest(null);
      setPlayerTimeMs(0);
    }

    if (initialChunkId) {
      const timer = window.setTimeout(() => {
        const el = chunkElementRefs.current.get(initialChunkId);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
      return () => window.clearTimeout(timer);
    }
  }, [chunks, initialChunkId, initialTimestampMs, isOpen, session]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [isOpen, onClose]);

  const triggerSeek = useCallback((timestampMs: number, autoPlay = true) => {
    seekNonceRef.current += 1;
    setSeekRequest({
      timestampMs: Math.max(0, Math.round(timestampMs)),
      nonce: seekNonceRef.current,
      autoPlay,
    });
  }, []);

  const searchResult = useMemo(() => {
    if (!session || !inSessionQuery.trim()) return null;
    return searchListenMemory(
      { sessions: [session], chunks, passages },
      inSessionQuery.trim(),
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

  if (!isOpen || !session) return null;

  const sortedChunks = [...chunks].sort((a, b) => a.index - b.index || a.startMs - b.startMs);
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
      onClose();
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/35 p-2.5 backdrop-blur-[6px] sm:p-5 dark:bg-black/65"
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
        aria-labelledby="listen-inspector-title"
        className="chrome-frame flex max-h-[92dvh] w-full max-w-[840px] flex-col overflow-hidden rounded-[24px]"
      >
        {/* Top Inspector Header */}
        <div className="space-y-3 border-b border-zinc-950/[0.08] px-4 py-3.5 sm:px-6 sm:py-4 dark:border-white/[0.08]">
          <div className="flex items-start justify-between gap-3">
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
                    className="min-w-[200px] flex-1 rounded-xl border border-zinc-950/20 bg-white/60 px-3 py-1.5 text-[15px] font-semibold text-zinc-950 focus:outline-none dark:border-white/20 dark:bg-zinc-900 dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveTitle()}
                    className="chrome-button-primary inline-flex min-h-[32px] items-center gap-1 rounded-full px-3 text-xs font-semibold"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingTitle(false)}
                    className="inline-flex min-h-[32px] items-center rounded-full px-2.5 text-xs text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h2
                    id="listen-inspector-title"
                    className="font-display truncate text-[17px] font-semibold tracking-tight text-zinc-950 sm:text-[18px] dark:text-white"
                  >
                    {session.title}
                  </h2>
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(session.title);
                      setIsEditingTitle(true);
                    }}
                    aria-label="Rename session"
                    title="Rename session"
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-zinc-600 dark:text-zinc-400">
                <span className="font-medium text-zinc-800 dark:text-zinc-300">
                  {TYPE_LABEL[session.type]}
                </span>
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
                <span aria-hidden="true">·</span>
                <span className="capitalize">{session.status}</span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {(session.status === 'partial' || session.failedTasksCount > 0) && (
                <button
                  type="button"
                  onClick={() => void handleRetry()}
                  disabled={isRetrying}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-zinc-950/18 px-3 text-xs font-medium whitespace-nowrap text-zinc-900 transition-colors hover:bg-zinc-950/[0.07] disabled:opacity-50 dark:border-white/18 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
                  <span>{isRetrying ? 'Retrying...' : 'Retry tasks'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  onPinToDiscuss(session.sessionId);
                  onClose();
                }}
                aria-pressed={isPinned}
                className={`hidden min-h-[34px] items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors sm:inline-flex ${
                  isPinned
                    ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                    : 'chrome-button-primary'
                }`}
              >
                <MessageSquareText className="h-3.5 w-3.5" />
                <span>{isPinned ? 'Discussing' : 'Discuss with Miruo'}</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close session inspector"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <X className="h-[18px] w-[18px]" strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              onPinToDiscuss(session.sessionId);
              onClose();
            }}
            aria-pressed={isPinned}
            className={`inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors sm:hidden ${
              isPinned
                ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                : 'chrome-button-primary'
            }`}
          >
            <MessageSquareText className="h-3.5 w-3.5" />
            <span>{isPinned ? 'Discussing' : 'Discuss with Miruo'}</span>
          </button>

          {/* Embedded Multi-Segment Audio Player */}
          <ListenAudioPlayer
            sessionId={session.sessionId}
            totalDurationMs={session.activeDurationMs}
            audioStore={audioStore}
            bookmarks={session.bookmarks}
            seekRequest={seekRequest}
            onTimeUpdate={setPlayerTimeMs}
          />

          {/* Navigation Tabs & In-Session Search */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Session inspector sections">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'overview'}
                onClick={() => setActiveTab('overview')}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors sm:px-3 ${
                  activeTab === 'overview'
                    ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                    : 'text-zinc-600 hover:bg-zinc-950/[0.07] dark:text-zinc-400 dark:hover:bg-white/[0.08]'
                }`}
              >
                Summary & Sections
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'notes'}
                onClick={() => setActiveTab('notes')}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors sm:px-3 ${
                  activeTab === 'notes'
                    ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                    : 'text-zinc-600 hover:bg-zinc-950/[0.07] dark:text-zinc-400 dark:hover:bg-white/[0.08]'
                }`}
              >
                Notes & Bookmarks ({session.bookmarks.length + session.annotations.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'manage'}
                onClick={() => setActiveTab('manage')}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors sm:px-3 ${
                  activeTab === 'manage'
                    ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                    : 'text-zinc-600 hover:bg-zinc-950/[0.07] dark:text-zinc-400 dark:hover:bg-white/[0.08]'
                }`}
              >
                Privacy & Manage
              </button>
            </div>

            {activeTab === 'overview' && (
              <div className="flex min-w-[180px] flex-1 items-center gap-2 rounded-xl border border-zinc-950/12 bg-zinc-950/[0.03] px-3 py-1.5 sm:max-w-[260px] dark:border-white/12 dark:bg-white/[0.04]">
                <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                <label htmlFor="listen-insession-search" className="sr-only">
                  Search inside session
                </label>
                <input
                  id="listen-insession-search"
                  type="text"
                  value={inSessionQuery}
                  onChange={(e) => {
                    const val = e.target.value;
                    setInSessionQuery(val);
                    if (val.trim()) {
                      // Auto-expand chunks when searching so transcript matches are immediately accessible
                      setExpandedChunkIds(new Set(chunks.map((c) => c.chunkId)));
                      setExpandedTranscriptChunkIds(new Set(chunks.map((c) => c.chunkId)));
                    }
                  }}
                  placeholder="Search this session..."
                  className="w-full bg-transparent text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:text-zinc-100"
                />
                {inSessionQuery && (
                  <button
                    type="button"
                    onClick={() => setInSessionQuery('')}
                    aria-label="Clear session search"
                    className="text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Scrollable Inspector Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {activeTab === 'overview' && (
            <div className="space-y-6">
              {/* Session Overview & Synthesized Insights (hidden only while actively filtering chunks if desired, kept accessible above) */}
              {!inSessionQuery.trim() && (
                <section className="space-y-4">
                  {(session.summary || session.overview) && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                        Overview
                      </h3>
                      <p className="text-[14.5px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                        {session.summary || session.overview}
                      </p>
                      {session.mainTopics.length > 0 && (
                        <p className="pt-1 text-xs text-zinc-600 dark:text-zinc-400">
                          <span className="font-medium text-zinc-800 dark:text-zinc-200">Topics: </span>
                          {session.mainTopics.join(' · ')}
                        </p>
                      )}
                    </div>
                  )}

                  {(session.decisions.length > 0 ||
                    session.actionItems.length > 0 ||
                    session.questions.length > 0) && (
                    <div className="grid gap-4 border-t border-zinc-950/[0.08] pt-4 sm:grid-cols-2 dark:border-white/[0.08]">
                      {session.decisions.length > 0 && (
                        <div className="space-y-2">
                          <h4 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                            Decisions
                          </h4>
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
                                      className="font-mono-code shrink-0 text-[11px] font-medium text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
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
                          <h4 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                            Action Items
                          </h4>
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
                                      className="font-mono-code shrink-0 text-[11px] font-medium text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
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
                          <h4 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                            Open Questions
                          </h4>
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
              <section className="space-y-3 border-t border-zinc-950/[0.08] pt-4 dark:border-white/[0.08]">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                    {inSessionQuery.trim()
                      ? `Matching Sections (${displayedChunks.length})`
                      : `Chronological Sections (${sortedChunks.length})`}
                  </h3>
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
                  <div className="divide-y divide-zinc-950/[0.08] dark:divide-white/[0.08]">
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
                          className={`py-3.5 transition-colors ${
                            isHighlighted
                              ? 'rounded-xl bg-zinc-950/[0.04] px-3 dark:bg-white/[0.04]'
                              : ''
                          }`}
                        >
                          {/* Chunk Header Row */}
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => triggerSeek(chunk.startMs)}
                                  title={`Play audio from ${formatTimestampMmSs(chunk.startMs)}`}
                                  className="font-mono-code inline-flex items-center gap-1 rounded-md border border-zinc-950/12 px-2 py-0.5 text-[11px] font-medium text-zinc-800 transition-colors hover:bg-zinc-950 hover:text-white dark:border-white/15 dark:text-zinc-200 dark:hover:bg-white dark:hover:text-zinc-950"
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
                                  className="text-left text-[14.5px] font-semibold text-zinc-950 hover:underline dark:text-white"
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
                              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                            >
                              {isExpanded ? (
                                <ChevronUp className="h-4 w-4" />
                              ) : (
                                <ChevronDown className="h-4 w-4" />
                              )}
                            </button>
                          </div>

                          {/* Expanded Structured Memory & Transcript */}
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
                                                className="font-mono-code shrink-0 text-[11px] text-zinc-600 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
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

                              {/* Transcript Toggle Button */}
                              <div className="flex items-center gap-3 pt-1">
                                <button
                                  type="button"
                                  onClick={() => toggleTranscriptExpand(chunk.chunkId)}
                                  aria-expanded={isTranscriptOpen}
                                  className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-zinc-950/12 px-2.5 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-950/[0.06] dark:border-white/14 dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                                >
                                  <span>
                                    {isTranscriptOpen
                                      ? 'Hide transcript'
                                      : `Show transcript (${chunkPassages.length})`}
                                  </span>
                                </button>
                              </div>

                              {/* Passage List with Timestamp Seek & Inline Edit */}
                              {isTranscriptOpen && (
                                <div className="space-y-2.5 rounded-xl bg-zinc-950/[0.03] p-3 dark:bg-white/[0.03]">
                                  {chunkPassages.length === 0 ? (
                                    <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                                      {chunk.transcript}
                                    </pre>
                                  ) : (
                                    chunkPassages.map((p) => {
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
                                                className="font-mono-code mr-2 inline-block text-[11px] font-medium text-zinc-500 hover:text-zinc-950 hover:underline dark:text-zinc-400 dark:hover:text-white"
                                              >
                                                [{formatTimestampMmSs(p.startMs)}]
                                              </button>
                                              {p.speakerLabel && (
                                                <span className="mr-1.5 font-semibold text-zinc-950 dark:text-white">
                                                  {p.speakerLabel}:
                                                </span>
                                              )}
                                              {!isEditingThis && (
                                                <span className="text-zinc-800 dark:text-zinc-200">
                                                  {p.text}
                                                </span>
                                              )}
                                              {p.userEdited && !isEditingThis && (
                                                <span className="ml-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                                                  (edited)
                                                </span>
                                              )}
                                              {p.confidence === 'uncertain' && !p.userEdited && (
                                                <span className="ml-1.5 text-[11px] text-zinc-500">
                                                  [uncertain]
                                                </span>
                                              )}
                                            </div>

                                            {!isEditingThis && (
                                              <div className="flex shrink-0 items-center gap-1 opacity-85 sm:opacity-0 sm:group-hover/pas:opacity-100 focus-within:opacity-100">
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
                                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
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
                                                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-zinc-600 hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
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
                                                className="w-full rounded-lg border border-zinc-950/20 bg-white/80 p-2 text-xs text-zinc-950 focus:outline-none dark:border-white/20 dark:bg-zinc-900 dark:text-zinc-100"
                                              />
                                              <div className="flex items-center gap-2">
                                                <button
                                                  type="button"
                                                  onClick={() => void handleSavePassageEdit(p.passageId)}
                                                  className="chrome-button-primary inline-flex min-h-[28px] items-center rounded-full px-3 text-[11px] font-semibold"
                                                >
                                                  Save correction
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => setEditingPassageId(null)}
                                                  className="inline-flex min-h-[28px] items-center rounded-full px-2.5 text-[11px] text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400"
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
                                            <div className="pl-12">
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
                                                className="text-[11px] text-zinc-500 underline-offset-2 hover:underline dark:text-zinc-400"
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
                                    })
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

                {/* Fallback Raw Passages when no ContextualChunk exists yet */}
                {chunks.length === 0 && passages.length > 0 && (
                  <div className="space-y-2 rounded-xl bg-zinc-950/[0.03] p-3.5 dark:bg-white/[0.03]">
                    {passages.map((p) => (
                      <div key={p.passageId} className="text-[13px] text-zinc-800 dark:text-zinc-200">
                        <button
                          type="button"
                          onClick={() => triggerSeek(p.startMs)}
                          className="font-mono-code mr-2 text-[11px] font-medium text-zinc-500 hover:underline dark:text-zinc-400"
                        >
                          [{formatTimestampMmSs(p.startMs)}]
                        </button>
                        {p.speakerLabel && (
                          <span className="mr-1.5 font-semibold">{p.speakerLabel}:</span>
                        )}
                        <span>{p.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {activeTab === 'notes' && (
            <div className="space-y-6">
              {/* Bookmarks Section */}
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                    <Bookmark className="h-3.5 w-3.5" />
                    <span>Bookmarks ({session.bookmarks.length})</span>
                  </h3>
                </div>

                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={bookmarkLabel}
                    onChange={(e) => setBookmarkLabel(e.target.value)}
                    placeholder={`Label for ${formatTimestampMmSs(playerTimeMs)}...`}
                    aria-label="Bookmark label"
                    className="min-w-[200px] flex-1 rounded-xl border border-zinc-950/14 bg-zinc-950/[0.03] px-3 py-2 text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:border-white/14 dark:bg-white/[0.04] dark:text-zinc-100"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCreateBookmark()}
                    className="chrome-button-primary inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-4 text-xs font-semibold whitespace-nowrap"
                  >
                    <Bookmark className="h-3.5 w-3.5" />
                    <span>Bookmark {formatTimestampMmSs(playerTimeMs)}</span>
                  </button>
                </div>

                {session.bookmarks.length === 0 ? (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    No bookmarks added yet. Click any timestamp bookmark button or use the bar above.
                  </p>
                ) : (
                  <div className="divide-y divide-zinc-950/[0.07] dark:divide-white/[0.07]">
                    {session.bookmarks.map((bm) => (
                      <div key={bm.bookmarkId} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTab('overview');
                              triggerSeek(bm.timestampMs);
                            }}
                            className="font-mono-code shrink-0 rounded-md border border-zinc-950/14 px-2 py-0.5 text-[11px] font-medium text-zinc-800 hover:bg-zinc-950 hover:text-white dark:border-white/14 dark:text-zinc-200 dark:hover:bg-white dark:hover:text-zinc-950"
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
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Personal Annotations Section */}
              <section className="space-y-3 border-t border-zinc-950/[0.08] pt-5 dark:border-white/[0.08]">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                  <NotebookPen className="h-3.5 w-3.5" />
                  <span>Personal Annotations ({session.annotations.length})</span>
                </h3>

                <div className="space-y-2">
                  <textarea
                    rows={2}
                    value={annotationDraft}
                    onChange={(e) => setAnnotationDraft(e.target.value)}
                    placeholder="Add a personal note, follow-up, or reminder for this session..."
                    aria-label="Personal annotation text"
                    className="w-full rounded-xl border border-zinc-950/14 bg-zinc-950/[0.03] px-3.5 py-2.5 text-xs text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:border-white/14 dark:bg-white/[0.04] dark:text-zinc-100"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!annotationDraft.trim()}
                      onClick={() => void handleCreateAnnotation()}
                      className="chrome-button-primary inline-flex min-h-[34px] items-center rounded-full px-4 text-xs font-semibold disabled:opacity-35"
                    >
                      Add annotation
                    </button>
                  </div>
                </div>

                {session.annotations.length === 0 ? (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    No personal annotations yet. Annotations are searchable inside Listen memory.
                  </p>
                ) : (
                  <div className="divide-y divide-zinc-950/[0.07] dark:divide-white/[0.07]">
                    {session.annotations.map((ann) => {
                      const isEditingAnn = editingAnnotationId === ann.annotationId;
                      return (
                        <div key={ann.annotationId} className="space-y-2 py-3">
                          {isEditingAnn ? (
                            <div className="space-y-2">
                              <textarea
                                rows={2}
                                value={editingAnnotationDraft}
                                onChange={(e) => setEditingAnnotationDraft(e.target.value)}
                                className="w-full rounded-lg border border-zinc-950/20 bg-white/75 p-2 text-xs text-zinc-950 dark:border-white/20 dark:bg-zinc-900 dark:text-zinc-100"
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
                                  className="chrome-button-primary rounded-full px-3 py-1 text-[11px] font-semibold"
                                >
                                  Save note
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingAnnotationId(null)}
                                  className="text-[11px] text-zinc-600 dark:text-zinc-400"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1 space-y-1">
                                <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-zinc-800 dark:text-zinc-200">
                                  {ann.text}
                                </p>
                                <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                                  {typeof ann.timestampMs === 'number' && (
                                    <button
                                      type="button"
                                      onClick={() => triggerSeek(ann.timestampMs!)}
                                      className="font-mono-code hover:text-zinc-950 hover:underline dark:hover:text-white"
                                    >
                                      {formatTimestampMmSs(ann.timestampMs)}
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingAnnotationId(ann.annotationId);
                                    setEditingAnnotationDraft(ann.text);
                                  }}
                                  aria-label="Edit annotation"
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void onDeleteAnnotation(session.sessionId, ann.annotationId)
                                  }
                                  aria-label="Delete annotation"
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-950/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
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
            </div>
          )}

          {activeTab === 'manage' && (
            <div className="space-y-6">
              {/* Discuss Action on Mobile too */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-950/[0.08] pb-4 dark:border-white/[0.08]">
                <div>
                  <h3 className="text-sm font-semibold text-zinc-950 dark:text-white">
                    Discuss with Miruo
                  </h3>
                  <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                    Focus chat and Live voice on this session so Miruo cites exact timestamps and
                    sections.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onPinToDiscuss(session.sessionId);
                    onClose();
                  }}
                  className="chrome-button-primary inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-4 text-xs font-semibold whitespace-nowrap"
                >
                  <MessageSquareText className="h-3.5 w-3.5" />
                  <span>{isPinned ? 'Currently pinned' : 'Discuss this session'}</span>
                </button>
              </div>

              {/* Retention Policy Setting */}
              <div className="space-y-2 border-b border-zinc-950/[0.08] pb-5 dark:border-white/[0.08]">
                <label
                  htmlFor="listen-inspector-retention"
                  className="block text-sm font-semibold text-zinc-950 dark:text-white"
                >
                  Audio storage & retention
                </label>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Control how long original audio segments remain stored locally in IndexedDB.
                  Choosing transcript-only removes audio immediately while keeping transcripts and
                  summaries.
                </p>
                <select
                  id="listen-inspector-retention"
                  value={session.audioRetentionPolicy}
                  onChange={(e) =>
                    void onUpdateRetention(
                      session.sessionId,
                      e.target.value as ListenAudioRetentionPolicy,
                    )
                  }
                  className="mt-1 w-full max-w-sm rounded-xl border border-zinc-950/15 bg-zinc-950/[0.03] px-3.5 py-2.5 text-xs text-zinc-950 focus:outline-none dark:border-white/15 dark:bg-[#141417] dark:text-zinc-100"
                >
                  {LISTEN_AUDIO_RETENTION_POLICIES.map((policy) => (
                    <option key={policy} value={policy}>
                      {RETENTION_OPTIONS[policy]}
                    </option>
                  ))}
                </select>
              </div>

              {/* Complete Permanent Deletion */}
              <div className="space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-zinc-950 dark:text-white">
                    Delete session completely
                  </h3>
                  <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                    Permanently removes this session, every contextual summary, all transcript
                    passages, personal annotations, and stored audio segments from your device.
                  </p>
                </div>

                {!confirmDeleteOpen ? (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteOpen(true)}
                    className="inline-flex min-h-[38px] items-center gap-2 rounded-full border border-zinc-950/20 px-4 text-xs font-semibold text-zinc-900 transition-colors hover:bg-zinc-950 hover:text-white dark:border-white/20 dark:text-zinc-100 dark:hover:bg-white dark:hover:text-zinc-950"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete session</span>
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-zinc-950/20 bg-zinc-950/[0.04] p-3.5 dark:border-white/20 dark:bg-white/[0.04]">
                    <span className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                      This cannot be undone. Confirm permanent deletion?
                    </span>
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => void handleConfirmDelete()}
                      className="chrome-button-primary inline-flex min-h-[34px] items-center gap-1.5 rounded-full px-4 text-xs font-semibold disabled:opacity-50"
                    >
                      <span>{isDeleting ? 'Deleting...' : 'Confirm delete'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => setConfirmDeleteOpen(false)}
                      className="inline-flex min-h-[34px] items-center rounded-full px-3 text-xs font-medium text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
