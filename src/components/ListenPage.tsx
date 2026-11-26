import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Mic,
  MicOff,
  Square,
  X,
} from 'lucide-react';
import type { ListenAudioStoreAdapter } from '../listen/audioStore';
import { formatTimestampMmSs } from '../listen/chunker';
import type { ListenRecorderState } from '../hooks/useListenRecorder';
import type {
  ListenAudioRetentionPolicy,
  ListenSession,
  ListenSessionType,
  TranscriptPassage,
} from '../listen/contracts';
import type { StoredContextualChunkRecord } from '../listen/sessionStore';
import { ListenLiveCaption } from './ListenLiveCaption';
import { ListenSessionsPanel } from './ListenSessionsPanel';
import { ListenSessionWorkspace } from './ListenSessionWorkspace';
import { MicVoiceIcon } from './MicVoiceIcon';
import { MiniChairPresence } from './MiniChairPresence';
import { PauseVoiceWaveIcon } from './PauseVoiceWaveIcon';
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
  audioFrequencies: number[];
  isMuted: boolean;
  recorderError: string | null;
  liveTranscriptPassages: TranscriptPassage[];
  interimTranscriptText: string;
  initialTarget: ListenPageTarget | null;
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
  onToggleMuted: () => void;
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
  onRetryIncompleteTasks: (sessionId: string) => Promise<unknown>;
}

const LISTEN_BADGE_OPTIONS: ReadonlyArray<{
  value: Exclude<ListenSessionType, 'other'>;
  label: string;
}> = [
  { value: 'meeting', label: 'Meeting' },
  { value: 'lecture', label: 'Lecture' },
  { value: 'conversation', label: 'Conversation' },
];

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
  audioFrequencies,
  isMuted,
  recorderError,
  liveTranscriptPassages,
  interimTranscriptText,
  initialTarget,
  onClose,
  onDiscussSession,
  onStartListenSession,
  onPauseListenSession,
  onResumeListenSession,
  onStopListenSession,
  onToggleMuted,
  onRenameSession,
  onAddBookmark,
  onRemoveBookmark,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onCorrectPassage,
  onRetryIncompleteTasks,
}: ListenPageProps) {
  const [selectedListenType, setSelectedListenType] = useState<ListenSessionType>('other');
  const [isSessionsPanelOpen, setIsSessionsPanelOpen] = useState(false);
  const [activeTarget, setActiveTarget] = useState<ListenPageTarget | null>(initialTarget);
  const [showLiveTranscript, setShowLiveTranscript] = useState(false);
  const [lastCompletedSessionId, setLastCompletedSessionId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    setActiveTarget(initialTarget);
  }, [initialTarget]);

  const isListenRecordingActive =
    Boolean(activeSession) &&
    (recorderState === 'recording' || recorderState === 'paused' || recorderState === 'stopping');
  const isListenActivelyRecording = isListenRecordingActive && recorderState === 'recording';
  const isListenPaused = isListenRecordingActive && recorderState === 'paused';
  const isStopping = recorderState === 'stopping';
  const isTransportEngaged = isListenRecordingActive || recorderState === 'requesting_mic';

  const currentWorkspaceSession = activeTarget ? sessionMap.get(activeTarget.sessionId) ?? null : null;
  const lastCompletedSession = lastCompletedSessionId
    ? sessionMap.get(lastCompletedSessionId) ?? null
    : null;

  // Escape key closes ListenPage (ListenSessionsPanel intercepts first when open)
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [onClose]);

  const handleToggleListenBadge = (value: Exclude<ListenSessionType, 'other'>) => {
    setSelectedListenType((prev) => (prev === value ? 'other' : value));
  };

  const startImmediateRecording = useCallback(async () => {
    if (isTransportEngaged) return;
    setStartError(null);
    setLastCompletedSessionId(null);
    setShowLiveTranscript(false);
    try {
      await onStartListenSession({
        type: selectedListenType,
        consentConfirmed: true,
        audioRetentionPolicy: 'retain_indefinitely',
      });
    } catch (err) {
      setStartError(
        err instanceof Error ? err.message : 'Unable to start audio capture on this device.',
      );
    }
  }, [isTransportEngaged, onStartListenSession, selectedListenType]);

  const handleCenterTransportClick = () => {
    if (isListenActivelyRecording) {
      void onPauseListenSession();
      return;
    }
    if (isListenPaused) {
      void onResumeListenSession();
      return;
    }
    if (!isTransportEngaged) {
      void startImmediateRecording();
    }
  };

  const handleStopSession = useCallback(async () => {
    if (isStopping) return;
    setShowLiveTranscript(false);
    const stopped = await onStopListenSession();
    if (stopped) {
      setLastCompletedSessionId(stopped.sessionId);
    }
  }, [isStopping, onStopListenSession]);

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
          void startImmediateRecording();
        }}
        onSelectSession={(sid, chunkId, timestampMs) => {
          setIsSessionsPanelOpen(false);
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
          onRetryIncompleteTasks={onRetryIncompleteTasks}
        />
      ) : (
        /* 3D Podcast Studio Home View */
        <>
          <MiniChairPresence fullScreen />

          {/* Studio Transport Stage beneath the 3D Podcast Table */}
          <div className="pointer-events-none fixed inset-x-0 top-[54%] z-20 flex flex-col items-center px-4">
            <div className="relative flex h-[152px] w-full max-w-[460px] flex-col items-center">
              {/* Sleek One-Line Live Transcription above the three transport buttons */}
              <ListenLiveCaption
                isActive={isListenRecordingActive}
                isPaused={isListenPaused}
                passages={liveTranscriptPassages}
                interimText={interimTranscriptText}
              />

              {/* Machined Category Badges (transition down + fade out when Play starts recording) */}
              <div
                role="group"
                aria-label="Session category"
                aria-hidden={isTransportEngaged}
                className={`absolute top-[94px] flex flex-wrap items-center justify-center gap-2.5 transition-[transform,opacity] duration-[420ms] ease-[cubic-bezier(0.16,1,0.3,1)] sm:gap-3 ${
                  isTransportEngaged
                    ? 'pointer-events-none translate-y-6 scale-95 opacity-0'
                    : 'pointer-events-auto translate-y-0 scale-100 opacity-100'
                }`}
              >
                {LISTEN_BADGE_OPTIONS.map((option) => {
                  const isSelected = selectedListenType === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      tabIndex={isTransportEngaged ? -1 : 0}
                      disabled={isTransportEngaged}
                      aria-pressed={isSelected}
                      data-selected={isSelected}
                      onClick={() => handleToggleListenBadge(option.value)}
                      className="chrome-pill inline-flex h-9 cursor-pointer items-center justify-center rounded-full px-4 text-[12.5px] font-medium tracking-[-0.01em] whitespace-nowrap transition-[transform,color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] hover:-translate-y-[0.5px] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 sm:h-[38px] sm:px-[18px]"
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

              {/* Primary Transport Cluster — slides cleanly DOWN into badges' slot & fans out Mute + Stop */}
              <div
                className={`absolute left-1/2 flex -translate-x-1/2 items-center gap-5 transition-transform duration-[450ms] ease-[cubic-bezier(0.16,1,0.3,1)] sm:gap-6 ${
                  isTransportEngaged ? 'translate-y-[74px]' : 'translate-y-0'
                }`}
              >
                {/* Left Small Transport Icon: Mic Mute */}
                <button
                  type="button"
                  tabIndex={isTransportEngaged ? 0 : -1}
                  disabled={!isListenRecordingActive || isListenPaused || isStopping}
                  onClick={onToggleMuted}
                  aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                  aria-pressed={isMuted}
                  title={isMuted ? 'Unmute mic' : 'Mute mic'}
                  className={`inline-flex h-11 w-11 items-center justify-center rounded-full border transition-[transform,opacity,background-color,color,border-color] duration-[380ms] ease-[cubic-bezier(0.16,1,0.3,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-45 ${
                    isTransportEngaged
                      ? 'pointer-events-auto translate-x-0 scale-100 opacity-100 cursor-pointer'
                      : 'pointer-events-none translate-x-6 scale-75 opacity-0'
                  } ${
                    isMuted
                      ? 'border-red-500/35 bg-red-500/15 text-red-600 shadow-sm dark:border-red-400/35 dark:bg-red-500/20 dark:text-red-300'
                      : 'liquid-glass-surface text-zinc-700 hover:text-zinc-950 dark:text-zinc-200 dark:hover:text-white'
                  }`}
                >
                  {isMuted ? (
                    <MicOff size={17} strokeWidth={2} />
                  ) : (
                    <Mic size={17} strokeWidth={2} />
                  )}
                </button>

                {/* Center Prominent Icon: Play+Voice morphs smoothly to Pause+FrequencyWave */}
                <button
                  type="button"
                  onClick={handleCenterTransportClick}
                  disabled={isStopping || recorderState === 'requesting_mic'}
                  aria-label={
                    isListenActivelyRecording
                      ? 'Pause recording'
                      : isListenPaused
                        ? 'Resume recording'
                        : 'Start recording'
                  }
                  title={
                    isListenActivelyRecording
                      ? 'Pause'
                      : isListenPaused
                        ? 'Resume'
                        : 'Start recording'
                  }
                  className={`chrome-button-primary pointer-events-auto relative inline-flex h-[72px] w-[72px] shrink-0 cursor-pointer items-center justify-center rounded-full shadow-[0_14px_34px_-12px_rgba(9,9,11,0.45)] transition-transform duration-200 hover:scale-[1.04] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-60 dark:shadow-[0_18px_40px_-14px_rgba(0,0,0,0.9)] ${
                    isListenActivelyRecording && !isMuted
                      ? 'ring-2 ring-zinc-950/20 ring-offset-4 ring-offset-[#dfe2e6] dark:ring-white/25 dark:ring-offset-[#060607]'
                      : ''
                  }`}
                >
                  {/* Layered PlayVoiceIcon -> crossfades out when actively recording */}
                  <span
                    aria-hidden="true"
                    className={`absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                      isListenActivelyRecording
                        ? 'scale-75 opacity-0'
                        : 'translate-x-[1px] scale-100 opacity-100'
                    }`}
                  >
                    <PlayVoiceIcon className="h-9 w-9" />
                  </span>

                  {/* Layered Pause + Live Vertical Center Frequency Wave -> fades in cleanly */}
                  <span
                    aria-hidden="true"
                    className={`absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                      isListenActivelyRecording
                        ? 'scale-100 opacity-100'
                        : 'scale-75 opacity-0'
                    }`}
                  >
                    <PauseVoiceWaveIcon
                      className="h-9 w-9"
                      frequencies={audioFrequencies}
                      audioLevel={audioLevel}
                      isMuted={isMuted}
                    />
                  </span>
                </button>

                {/* Right Small Transport Icon: Stop Square */}
                <button
                  type="button"
                  tabIndex={isTransportEngaged ? 0 : -1}
                  disabled={!isListenRecordingActive || isStopping}
                  onClick={() => void handleStopSession()}
                  aria-label="Stop and finish session"
                  title="Stop & save session"
                  className={`liquid-glass-surface inline-flex h-11 w-11 items-center justify-center rounded-full text-zinc-800 transition-[transform,opacity,color] duration-[380ms] ease-[cubic-bezier(0.16,1,0.3,1)] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-45 dark:text-zinc-200 dark:hover:text-white ${
                    isTransportEngaged
                      ? 'pointer-events-auto translate-x-0 scale-100 opacity-100 cursor-pointer'
                      : 'pointer-events-none -translate-x-6 scale-75 opacity-0'
                  }`}
                >
                  <Square size={15} className="fill-current" strokeWidth={1.8} />
                </button>
              </div>
            </div>

            {/* Minimal Studio Readout / Optional Live Transcript Drawer */}
            {isTransportEngaged ? (
              <div className="pointer-events-auto mt-2 flex flex-col items-center gap-2.5">
                <div className="flex items-center gap-2.5 text-[11.5px] text-zinc-600 dark:text-zinc-400">
                  {isListenActivelyRecording && !isMuted && (
                    <span
                      aria-hidden="true"
                      className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-950 dark:bg-white"
                    />
                  )}
                  <span className="font-mono-code font-medium text-zinc-800 dark:text-zinc-200">
                    {formatTimestampMmSs(activeDurationMs)}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {recorderState === 'requesting_mic'
                      ? 'Connecting mic...'
                      : isStopping
                        ? 'Saving...'
                        : isListenPaused
                          ? 'Paused'
                          : isMuted
                            ? 'Muted'
                            : 'Listening'}
                  </span>
                  {isListenRecordingActive && (
                    <>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setShowLiveTranscript((v) => !v)}
                        className="inline-flex cursor-pointer items-center gap-1 font-medium text-zinc-700 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
                      >
                        <span>Transcript</span>
                        {showLiveTranscript ? (
                          <ChevronUp size={12} />
                        ) : (
                          <ChevronDown size={12} />
                        )}
                      </button>
                    </>
                  )}
                </div>

                {showLiveTranscript && isListenRecordingActive && (
                  <div className="liquid-glass-panel max-h-32 w-[min(460px,calc(100vw-2rem))] overflow-y-auto overscroll-contain rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed">
                    {liveTranscriptPassages.length === 0 && !interimTranscriptText.trim() ? (
                      <p className="text-center text-[11px] text-zinc-500 dark:text-zinc-400">
                        Live speech transcript appears here in real time.
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {liveTranscriptPassages.slice(-6).map((p) => (
                          <p key={p.passageId} className="text-zinc-800 dark:text-zinc-200">
                            <span className="font-mono-code mr-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                              {formatTimestampMmSs(p.startMs)}
                            </span>
                            {p.speakerLabel && (
                              <span className="mr-1 font-semibold text-zinc-950 dark:text-white">
                                {p.speakerLabel}:
                              </span>
                            )}
                            <span>{p.text}</span>
                          </p>
                        ))}
                        {interimTranscriptText.trim() && (
                          <p className="italic text-zinc-500 dark:text-zinc-400">
                            {interimTranscriptText}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                {(startError || recorderError) && (
                  <p
                    role="alert"
                    className="pointer-events-auto mt-2 rounded-full border border-red-500/20 bg-red-500/10 px-3.5 py-1.5 text-xs text-red-700 backdrop-blur-md dark:text-red-300"
                  >
                    {startError || recorderError}
                  </p>
                )}

                {lastCompletedSession && (
                  <button
                    type="button"
                    onClick={() => setActiveTarget({ sessionId: lastCompletedSession.sessionId })}
                    className="liquid-glass-surface pointer-events-auto mt-2 inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium text-zinc-800 transition-transform hover:scale-[1.02] dark:text-zinc-200"
                  >
                    <span className="font-mono-code">{lastCompletedSession.title}</span>
                    <span className="text-zinc-400 dark:text-zinc-500">·</span>
                    <span className="inline-flex items-center gap-1 font-semibold text-zinc-950 dark:text-white">
                      <span>Open</span>
                      <ArrowRight size={12} />
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
