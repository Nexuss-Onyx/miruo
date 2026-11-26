import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Mic, Pause, ShieldCheck, X } from 'lucide-react';
import type { ListenAudioStoreAdapter } from '../listen/audioStore';
import type { ListenRecorderState } from '../hooks/useListenRecorder';
import type {
  ListenAudioRetentionPolicy,
  ListenSession,
  ListenSessionType,
  TranscriptPassage,
} from '../listen/contracts';
import type { StoredContextualChunkRecord } from '../listen/sessionStore';
import { ListenRecordingBanner } from './ListenRecordingBanner';
import { ListenSessionsPanel } from './ListenSessionsPanel';
import { ListenSessionWorkspace } from './ListenSessionWorkspace';
import { MicVoiceIcon } from './MicVoiceIcon';
import { MiniChairPresence } from './MiniChairPresence';
import { PlayVoiceIcon } from './PlayVoiceIcon';

export interface ListenPageTarget {
  sessionId: string;
  chunkId?: string | null;
  timestampMs?: number | null;
}

interface ListenPageProps {
  sessions: ListenSession[];
  sessionMap: Map<string, ListenSession>;
  chunksBySession: Record<string, StoredContextualChunkRecord[]>;
  passagesBySession: Record<string, TranscriptPassage[]>;
  audioStore: ListenAudioStoreAdapter;
  pinnedSessionId: string | null;
  recorderState: ListenRecorderState;
  activeSession: ListenSession | null;
  activeDurationMs: number;
  audioLevel: number;
  segmentCount: number;
  recorderError: string | null;
  liveTranscriptPassages: TranscriptPassage[];
  interimTranscriptText: string;
  initialTarget: ListenPageTarget | null;
  initialOpenSetup: boolean;
  onClose: () => void;
  onDiscussSession: (sessionId: string) => void;
  onStartListenSession: (input: {
    type: ListenSessionType;
    title?: string;
    consentConfirmed: boolean;
    audioRetentionPolicy: ListenAudioRetentionPolicy;
  }) => Promise<ListenSession>;
  onPauseListenSession: () => Promise<void>;
  onResumeListenSession: () => Promise<void>;
  onStopListenSession: () => Promise<ListenSession | null>;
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
  onDeleteSession: (sessionId: string) => Promise<boolean>;
}

const LISTEN_BADGE_OPTIONS: ReadonlyArray<{
  value: Exclude<ListenSessionType, 'other'>;
  label: string;
}> = [
  { value: 'meeting', label: 'Meeting' },
  { value: 'lecture', label: 'Lecture' },
  { value: 'conversation', label: 'Conversation' },
];

const RETENTION_PILLS: ReadonlyArray<{
  value: ListenAudioRetentionPolicy;
  label: string;
  detail: string;
}> = [
  { value: 'retain_indefinitely', label: 'Keep forever', detail: 'Audio & transcript stay saved on device.' },
  { value: 'retain_90_days', label: '90 days', detail: 'Audio expires after 90 days; transcript stays.' },
  { value: 'retain_30_days', label: '30 days', detail: 'Audio expires after 30 days; transcript stays.' },
  {
    value: 'transcript_only_after_processing',
    label: 'Transcript only',
    detail: 'Audio removed once transcription completes.',
  },
];

const TYPE_HEADING: Record<ListenSessionType, string> = {
  meeting: 'Meeting capture',
  lecture: 'Lecture capture',
  conversation: 'Conversation capture',
  other: 'Listen session capture',
};

export function ListenPage({
  sessions,
  sessionMap,
  chunksBySession,
  passagesBySession,
  audioStore,
  pinnedSessionId,
  recorderState,
  activeSession,
  activeDurationMs,
  audioLevel,
  segmentCount,
  recorderError,
  liveTranscriptPassages,
  interimTranscriptText,
  initialTarget,
  initialOpenSetup,
  onClose,
  onDiscussSession,
  onStartListenSession,
  onPauseListenSession,
  onResumeListenSession,
  onStopListenSession,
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
}: ListenPageProps) {
  const [selectedListenType, setSelectedListenType] = useState<ListenSessionType>('other');
  const [isSessionsPanelOpen, setIsSessionsPanelOpen] = useState(false);
  const [isRecordSetupOpen, setIsRecordSetupOpen] = useState(initialOpenSetup);
  const [activeTarget, setActiveTarget] = useState<ListenPageTarget | null>(initialTarget);

  // Pre-flight inline recording setup state
  const [titleDraft, setTitleDraft] = useState('');
  const [retentionPolicy, setRetentionPolicy] =
    useState<ListenAudioRetentionPolicy>('retain_indefinitely');
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // Sync incoming navigation target or setup trigger
  useEffect(() => {
    setActiveTarget(initialTarget);
  }, [initialTarget]);

  useEffect(() => {
    if (initialOpenSetup) {
      setActiveTarget(null);
      setIsRecordSetupOpen(true);
    }
  }, [initialOpenSetup]);

  const isListenRecordingActive =
    Boolean(activeSession) &&
    (recorderState === 'recording' || recorderState === 'paused' || recorderState === 'stopping');
  const isListenActivelyRecording = isListenRecordingActive && recorderState === 'recording';
  const isListenPaused = isListenRecordingActive && recorderState === 'paused';

  const currentWorkspaceSession = activeTarget ? sessionMap.get(activeTarget.sessionId) ?? null : null;

  // Escape key handling (after ListenSessionsPanel capture listener)
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isRecordSetupOpen && !isStarting) {
        setIsRecordSetupOpen(false);
        setStartError(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [isRecordSetupOpen, isStarting, onClose]);

  const handleToggleListenBadge = (value: Exclude<ListenSessionType, 'other'>) => {
    setSelectedListenType((prev) => (prev === value ? 'other' : value));
  };

  const handlePrimaryPlayAction = () => {
    if (isListenActivelyRecording) {
      void onPauseListenSession();
      return;
    }
    if (isListenPaused) {
      void onResumeListenSession();
      return;
    }
    if (!isListenRecordingActive) {
      setStartError(null);
      setIsRecordSetupOpen((prev) => !prev);
    }
  };

  const handleStartSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!consentConfirmed || isStarting || isListenRecordingActive) return;
    setIsStarting(true);
    setStartError(null);
    try {
      await onStartListenSession({
        type: selectedListenType,
        title: titleDraft.trim() || undefined,
        consentConfirmed: true,
        audioRetentionPolicy: retentionPolicy,
      });
      setTitleDraft('');
      setConsentConfirmed(false);
      setIsRecordSetupOpen(false);
    } catch (err) {
      setStartError(
        err instanceof Error ? err.message : 'Unable to start audio capture on this device.',
      );
    } finally {
      setIsStarting(false);
    }
  };

  const handleStopAndInspect = useCallback(async () => {
    const stopped = await onStopListenSession();
    if (stopped) {
      setActiveTarget({ sessionId: stopped.sessionId });
    }
  }, [onStopListenSession]);

  const handleDeleteWorkspaceSession = useCallback(
    async (sessionId: string) => {
      const removed = await onDeleteSession(sessionId);
      if (removed) {
        setActiveTarget((prev) => (prev?.sessionId === sessionId ? null : prev));
      }
      return removed;
    },
    [onDeleteSession],
  );

  const selectedRetentionMeta =
    RETENTION_PILLS.find((r) => r.value === retentionPolicy) ?? RETENTION_PILLS[0];

  return (
    <div className="relative flex h-full w-full flex-1 items-center justify-center overflow-hidden">
      {/* Persistent Top-Right Floating Controls: MicVoice (Sessions Panel) + X Close */}
      <div className="fixed right-4 top-4 z-50 flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setIsSessionsPanelOpen((v) => !v)}
          aria-label={isSessionsPanelOpen ? 'Close sessions' : 'Open sessions'}
          aria-expanded={isSessionsPanelOpen}
          title="Sessions"
          className={`inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full backdrop-blur-md transition-all ${
            isSessionsPanelOpen
              ? 'bg-zinc-950/[0.1] text-zinc-900 shadow-sm dark:bg-white/[0.15] dark:text-white'
              : isListenActivelyRecording
                ? 'animate-pulse text-red-500 dark:text-red-400'
                : 'text-zinc-500 hover:bg-zinc-950/[0.08] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white'
          }`}
        >
          <MicVoiceIcon className="h-[18px] w-[18px]" />
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close Listen"
          title="Close"
          className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-zinc-500 backdrop-blur-md transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
        >
          <X size={18} strokeWidth={2} />
        </button>
      </div>

      {/* Liquid-glass sessions panel — drops from MicVoice icon anywhere in Listen Page */}
      <ListenSessionsPanel
        isOpen={isSessionsPanelOpen}
        sessions={sessions}
        chunksBySession={chunksBySession}
        passagesBySession={passagesBySession}
        activeSessionId={currentWorkspaceSession?.sessionId ?? null}
        pinnedSessionId={pinnedSessionId}
        isRecording={isListenRecordingActive}
        onClose={() => setIsSessionsPanelOpen(false)}
        onStartNewListen={() => {
          setActiveTarget(null);
          setIsRecordSetupOpen(true);
        }}
        onSelectSession={(sid, chunkId, timestampMs) => {
          setIsSessionsPanelOpen(false);
          setIsRecordSetupOpen(false);
          setActiveTarget({ sessionId: sid, chunkId, timestampMs });
        }}
      />

      {currentWorkspaceSession ? (
        /* Full-Page End-to-End Session Detail Workspace */
        <ListenSessionWorkspace
          session={currentWorkspaceSession}
          chunks={chunksBySession[currentWorkspaceSession.sessionId] ?? []}
          passages={passagesBySession[currentWorkspaceSession.sessionId] ?? []}
          audioStore={audioStore}
          isPinned={pinnedSessionId === currentWorkspaceSession.sessionId}
          initialChunkId={activeTarget?.chunkId}
          initialTimestampMs={activeTarget?.timestampMs}
          onBackToStudio={() => setActiveTarget(null)}
          onPinToDiscuss={onDiscussSession}
          onRenameSession={onRenameSession}
          onAddBookmark={onAddBookmark}
          onRemoveBookmark={onRemoveBookmark}
          onAddAnnotation={onAddAnnotation}
          onUpdateAnnotation={onUpdateAnnotation}
          onDeleteAnnotation={onDeleteAnnotation}
          onCorrectPassage={onCorrectPassage}
          onUpdateRetention={onUpdateRetention}
          onRetryIncompleteTasks={onRetryIncompleteTasks}
          onDeleteSession={handleDeleteWorkspaceSession}
        />
      ) : (
        /* 3D Podcast Studio Home View */
        <>
          <MiniChairPresence fullScreen />

          {/* Controls below the 3D podcast table scene */}
          <div className="pointer-events-none fixed inset-x-0 top-[55%] z-20 flex flex-col items-center gap-5 px-4">
            {/* Prominent unified Play + Voice button (or Pause while active) */}
            <button
              type="button"
              onClick={handlePrimaryPlayAction}
              disabled={recorderState === 'stopping'}
              aria-label={
                isListenActivelyRecording
                  ? 'Pause Listen recording'
                  : isListenPaused
                    ? 'Resume Listen recording'
                    : 'Start Listen recording'
              }
              title={
                isListenActivelyRecording
                  ? 'Pause recording'
                  : isListenPaused
                    ? 'Resume recording'
                    : 'Start recording'
              }
              className={`chrome-button-primary pointer-events-auto relative inline-flex h-[72px] w-[72px] cursor-pointer items-center justify-center rounded-full shadow-[0_14px_34px_-12px_rgba(9,9,11,0.45)] transition-transform duration-200 hover:scale-[1.04] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-50 dark:shadow-[0_18px_40px_-14px_rgba(0,0,0,0.9)] ${
                isListenActivelyRecording
                  ? 'ring-2 ring-zinc-950/25 ring-offset-4 ring-offset-[#dfe2e6] dark:ring-white/30 dark:ring-offset-[#060607]'
                  : ''
              }`}
            >
              {isListenActivelyRecording && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 animate-ping rounded-full bg-zinc-950/15 dark:bg-white/15"
                />
              )}
              {isListenActivelyRecording ? (
                <Pause className="relative h-7 w-7 fill-current" strokeWidth={1.8} />
              ) : (
                <PlayVoiceIcon className="relative h-9 w-9 translate-x-[1px]" />
              )}
            </button>

            {/* Machined metallic category badge pills (default 'other' under the hood) */}
            <div
              role="group"
              aria-label="Session category"
              className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 sm:gap-3"
            >
              {LISTEN_BADGE_OPTIONS.map((option) => {
                const isSelected = selectedListenType === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={isListenRecordingActive}
                    aria-pressed={isSelected}
                    data-selected={isSelected}
                    onClick={() => handleToggleListenBadge(option.value)}
                    className="chrome-pill inline-flex h-9 cursor-pointer items-center justify-center rounded-full px-4 text-[12.5px] font-medium tracking-[-0.01em] whitespace-nowrap transition-[transform,color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] hover:-translate-y-[0.5px] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-60 sm:h-[38px] sm:px-[18px]"
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-flex items-center overflow-hidden transition-[width,margin,opacity] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                        isSelected ? 'mr-1.5 w-3.5 opacity-100' : 'mr-0 w-0 opacity-0'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                    </span>
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Inline Liquid-Glass Pre-Flight Recording Setup (replaces legacy Activation Modal) */}
            {!isListenRecordingActive && isRecordSetupOpen && (
              <form
                onSubmit={handleStartSubmit}
                className="liquid-glass-panel pointer-events-auto max-h-[calc(45dvh-4.5rem)] min-h-[160px] w-full max-w-[420px] space-y-3 overflow-y-auto overscroll-contain rounded-[22px] p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                    {TYPE_HEADING[selectedListenType]}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setIsRecordSetupOpen(false);
                      setStartError(null);
                    }}
                    disabled={isStarting}
                    aria-label="Cancel setup"
                    className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/[0.06] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <X size={13} />
                  </button>
                </div>

                <input
                  type="text"
                  maxLength={120}
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  placeholder="Optional title (auto-named if left blank)"
                  aria-label="Session title"
                  className="w-full rounded-xl border border-zinc-950/[0.09] bg-white/65 px-3 py-2 text-xs text-zinc-950 placeholder:text-zinc-500 focus:border-zinc-950/30 focus:outline-none dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-100 dark:placeholder:text-zinc-500"
                />

                {/* Compact Retention Selector */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Audio retention">
                    {RETENTION_PILLS.map((opt) => {
                      const active = retentionPolicy === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setRetentionPolicy(opt.value)}
                          aria-pressed={active}
                          className={`cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            active
                              ? 'bg-zinc-950 text-white dark:bg-white dark:text-zinc-950'
                              : 'bg-white/55 text-zinc-600 hover:bg-white/85 hover:text-zinc-900 dark:bg-white/[0.05] dark:text-zinc-400 dark:hover:bg-white/[0.1]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
                    {selectedRetentionMeta.detail}
                  </p>
                </div>

                {/* Explicit Consent */}
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-950/[0.08] bg-white/50 p-2.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
                  <input
                    type="checkbox"
                    checked={consentConfirmed}
                    onChange={(e) => setConsentConfirmed(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-zinc-950 dark:accent-white"
                  />
                  <span className="space-y-0.5 text-[11px] leading-snug text-zinc-700 dark:text-zinc-300">
                    <span className="flex items-center gap-1 font-semibold text-zinc-950 dark:text-white">
                      <ShieldCheck className="h-3 w-3 shrink-0" />
                      <span>Participant consent confirmed</span>
                    </span>
                    <span className="block text-[10.5px] text-zinc-500 dark:text-zinc-400">
                      Audio stays local in browser storage with generic speaker labels.
                    </span>
                  </span>
                </label>

                {(startError || recorderError) && (
                  <p
                    role="alert"
                    className="rounded-xl border border-red-500/20 bg-red-500/[0.08] px-3 py-2 text-[11px] text-red-700 dark:text-red-300"
                  >
                    {startError || recorderError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsRecordSetupOpen(false);
                      setStartError(null);
                    }}
                    disabled={isStarting}
                    className="inline-flex min-h-[34px] cursor-pointer items-center rounded-full px-3.5 text-xs font-medium text-zinc-600 hover:bg-zinc-950/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={!consentConfirmed || isStarting}
                    className="chrome-button-primary inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Mic className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{isStarting ? 'Starting...' : 'Begin Recording'}</span>
                  </button>
                </div>
              </form>
            )}

            {/* Active Recording Controls & Live Transcript Banner */}
            {isListenRecordingActive && activeSession && (
              <div className="pointer-events-auto w-full max-w-[740px]">
                <ListenRecordingBanner
                  session={activeSession}
                  recorderState={recorderState}
                  activeDurationMs={activeDurationMs}
                  audioLevel={audioLevel}
                  segmentCount={segmentCount}
                  passages={liveTranscriptPassages}
                  interimText={interimTranscriptText}
                  onPause={() => void onPauseListenSession()}
                  onResume={() => void onResumeListenSession()}
                  onStop={() => void handleStopAndInspect()}
                />
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
