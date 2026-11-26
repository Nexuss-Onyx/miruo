import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildInitialListenSessionTitle,
  createListenDeterministicId,
  deriveListenSessionStatus,
  type AudioSegmentRecord,
  type ListenAudioRetentionPolicy,
  type ListenSession,
  type ListenSessionType,
} from '../listen/contracts';
import {
  IndexedDBListenAudioStore,
  type ListenAudioStoreAdapter,
} from '../listen/audioStore';
import {
  IndexedDBListenSessionStore,
  recoverInterruptedSessions,
  type ListenPendingJob,
  type ListenSessionStoreAdapter,
} from '../listen/sessionStore';
import { ListenAudioCaptureEngine } from '../listen/audioCapture';

export type ListenRecorderState =
  | 'idle'
  | 'requesting_mic'
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'error';

export interface StartListenRecordingOptions {
  type: ListenSessionType;
  title?: string;
  consentConfirmed: boolean;
  audioRetentionPolicy?: ListenAudioRetentionPolicy;
  segmentDurationMs?: number;
}

export interface UseListenRecorderOptions {
  userId: string;
  audioStore?: ListenAudioStoreAdapter;
  sessionStore?: ListenSessionStoreAdapter;
  onSegmentPersisted?: (segment: AudioSegmentRecord, session: ListenSession) => void | Promise<void>;
  onPcmFrame?: (base64Pcm16: string, activeMs: number, sessionId: string) => void;
  onSessionStopped?: (session: ListenSession) => void;
}

export function useListenRecorder({
  userId,
  audioStore: injectedAudioStore,
  sessionStore: injectedSessionStore,
  onSegmentPersisted,
  onPcmFrame,
  onSessionStopped,
}: UseListenRecorderOptions) {
  const [recorderState, setRecorderState] = useState<ListenRecorderState>('idle');
  const [activeSession, setActiveSession] = useState<ListenSession | null>(null);
  const [activeDurationMs, setActiveDurationMs] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [audioFrequencies, setAudioFrequencies] = useState<number[]>(() => [0, 0, 0, 0, 0]);
  const [isMuted, setIsMutedState] = useState(false);
  const [segmentCount, setSegmentCount] = useState(0);
  const [recoveredSessions, setRecoveredSessions] = useState<ListenSession[]>([]);
  const [error, setError] = useState<string | null>(null);

  const audioStoreRef = useRef<ListenAudioStoreAdapter>(
    injectedAudioStore ?? new IndexedDBListenAudioStore(),
  );
  const sessionStoreRef = useRef<ListenSessionStoreAdapter>(
    injectedSessionStore ?? new IndexedDBListenSessionStore(),
  );
  const engineRef = useRef<ListenAudioCaptureEngine | null>(null);
  const activeSessionRef = useRef<ListenSession | null>(null);
  const durationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const onSegmentPersistedRef = useRef(onSegmentPersisted);
  onSegmentPersistedRef.current = onSegmentPersisted;
  const onPcmFrameRef = useRef(onPcmFrame);
  onPcmFrameRef.current = onPcmFrame;
  const onSessionStoppedRef = useRef(onSessionStopped);
  onSessionStoppedRef.current = onSessionStopped;

  // Recover any interrupted 'recording' sessions on startup
  useEffect(() => {
    let cancelled = false;
    if (!userId.trim() || typeof indexedDB === 'undefined') {
      return;
    }
    void recoverInterruptedSessions(userId, sessionStoreRef.current, audioStoreRef.current)
      .then((recovered) => {
        if (!cancelled && recovered.length > 0) {
          setRecoveredSessions(recovered);
        }
      })
      .catch(() => {
        // Ignore recovery probe error when IndexedDB is restricted
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const stopDurationTicker = useCallback(() => {
    if (durationTimerRef.current !== null) {
      clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
  }, []);

  const startDurationTicker = useCallback(() => {
    stopDurationTicker();
    durationTimerRef.current = setInterval(() => {
      if (engineRef.current) {
        setActiveDurationMs(engineRef.current.getActiveDurationMs());
      }
    }, 250);
  }, [stopDurationTicker]);

  // Emergency segment flush on tab hide or unload
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && engineRef.current) {
        void engineRef.current.flushEmergency();
      }
    };
    const handleBeforeUnload = () => {
      if (engineRef.current) {
        void engineRef.current.flushEmergency();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handleBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handleBeforeUnload);
    };
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    const audioStore = audioStoreRef.current;
    return () => {
      stopDurationTicker();
      if (engineRef.current) {
        void engineRef.current.stop();
        engineRef.current = null;
      }
      audioStore.revokeAllPlaybackUrls();
    };
  }, [stopDurationTicker]);

  const startRecording = useCallback(
    async (options: StartListenRecordingOptions): Promise<ListenSession> => {
      if (!options.consentConfirmed) {
        const err = new Error('Participant recording consent must be confirmed before activating Listen.');
        setError(err.message);
        setRecorderState('error');
        throw err;
      }
      if (!userId.trim()) {
        const err = new Error('Cannot start Listen session without an active user ID.');
        setError(err.message);
        setRecorderState('error');
        throw err;
      }
      if (engineRef.current) {
        await engineRef.current.stop();
        engineRef.current = null;
      }

      setError(null);
      setRecorderState('requesting_mic');

      const nowIso = new Date().toISOString();
      const sessionId = createListenDeterministicId(
        'session',
        `${userId}:${nowIso}:${Math.random().toString(36).slice(2, 8)}`,
      );
      const customTitle = options.title?.trim();
      const session: ListenSession = {
        sessionId,
        userId,
        title: customTitle || buildInitialListenSessionTitle(options.type, nowIso),
        type: options.type,
        status: 'recording',
        startedAt: nowIso,
        endedAt: null,
        activeDurationMs: 0,
        audioRetentionPolicy: options.audioRetentionPolicy ?? 'retain_indefinitely',
        consentConfirmedAt: nowIso,
        chunkIds: [],
        overview: '',
        summary: '',
        mainTopics: [],
        importantDiscussions: [],
        findings: [],
        decisions: [],
        actionItems: [],
        questions: [],
        bookmarks: [],
        annotations: [],
        pendingTasksCount: 0,
        failedTasksCount: 0,
        updatedAt: nowIso,
      };

      await sessionStoreRef.current.saveSession(session);
      activeSessionRef.current = session;
      setActiveSession(session);
      setActiveDurationMs(0);
      setAudioLevel(0);
      setAudioFrequencies([0, 0, 0, 0, 0]);
      setIsMutedState(false);
      setSegmentCount(0);

      const engine = new ListenAudioCaptureEngine({
        sessionId,
        userId,
        audioStore: audioStoreRef.current,
        segmentDurationMs: options.segmentDurationMs,
        callbacks: {
          onAudioLevel: (lvl) => setAudioLevel(lvl),
          onAudioFrequencies: (bands) => setAudioFrequencies(bands),
          onPcmFrame: (frame, activeMs) => {
            onPcmFrameRef.current?.(frame, activeMs, sessionId);
          },
          onSegmentPersisted: async (segment) => {
            setSegmentCount((prev) => prev + 1);
            const job: ListenPendingJob = {
              jobId: createListenDeterministicId('segment', `job:${sessionId}:${segment.segId}`),
              sessionId,
              userId,
              kind: 'transcribe_segment',
              targetId: segment.segId,
              status: 'pending',
              attempts: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            await sessionStoreRef.current.upsertPendingJob(job);

            const current = activeSessionRef.current;
            if (current && current.sessionId === sessionId) {
              const updated: ListenSession = {
                ...current,
                activeDurationMs: Math.max(current.activeDurationMs, segment.endMs),
                pendingTasksCount: current.pendingTasksCount + 1,
                updatedAt: new Date().toISOString(),
              };
              activeSessionRef.current = updated;
              setActiveSession(updated);
              await sessionStoreRef.current.saveSession(updated);
              await onSegmentPersistedRef.current?.(segment, updated);
            }
          },
          onError: (err) => {
            setError(err.message);
          },
        },
      });

      try {
        await engine.start();
        engineRef.current = engine;
        setRecorderState('recording');
        startDurationTicker();
        return session;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to access microphone.';
        setError(message);
        setRecorderState('error');
        await sessionStoreRef.current.deleteSession(sessionId).catch(() => {});
        activeSessionRef.current = null;
        setActiveSession(null);
        throw err;
      }
    },
    [startDurationTicker, userId],
  );

  const setMuted = useCallback((muted: boolean) => {
    setIsMutedState(muted);
    engineRef.current?.setMuted(muted);
    if (muted) {
      setAudioLevel(0);
      setAudioFrequencies([0, 0, 0, 0, 0]);
    }
  }, []);

  const toggleMuted = useCallback(() => {
    setIsMutedState((prev) => {
      const next = !prev;
      engineRef.current?.setMuted(next);
      if (next) {
        setAudioLevel(0);
        setAudioFrequencies([0, 0, 0, 0, 0]);
      }
      return next;
    });
  }, []);

  const pauseRecording = useCallback(async () => {
    if (!engineRef.current || recorderState !== 'recording') return;
    stopDurationTicker();
    const activeMs = await engineRef.current.pause();
    setActiveDurationMs(activeMs);
    setAudioLevel(0);
    setAudioFrequencies([0, 0, 0, 0, 0]);
    setRecorderState('paused');

    const current = activeSessionRef.current;
    if (current) {
      const updated: ListenSession = {
        ...current,
        activeDurationMs: activeMs,
        updatedAt: new Date().toISOString(),
      };
      activeSessionRef.current = updated;
      setActiveSession(updated);
      await sessionStoreRef.current.saveSession(updated);
    }
  }, [recorderState, stopDurationTicker]);

  const resumeRecording = useCallback(async () => {
    if (!engineRef.current || recorderState !== 'paused') return;
    await engineRef.current.resume();
    setRecorderState('recording');
    startDurationTicker();
  }, [recorderState, startDurationTicker]);

  const stopRecording = useCallback(async (): Promise<ListenSession | null> => {
    const engine = engineRef.current;
    const current = activeSessionRef.current;
    if (!engine || !current) return null;

    setRecorderState('stopping');
    stopDurationTicker();

    const { activeDurationMs: finalDurationMs } = await engine.stop();
    engineRef.current = null;
    setAudioLevel(0);
    setAudioFrequencies([0, 0, 0, 0, 0]);
    setIsMutedState(false);

    const segments = await audioStoreRef.current.listSessionSegments(current.sessionId);
    const pendingTranscriptions = segments.filter(
      (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
    ).length;
    const failedTranscriptions = segments.filter(
      (s) => s.transcriptionStatus === 'failed',
    ).length;

    const nextStatus = deriveListenSessionStatus({
      isRecording: false,
      pendingTranscriptionCount: pendingTranscriptions,
      failedTranscriptionCount: failedTranscriptions,
      pendingChunkCount: 0,
      failedChunkCount: 0,
      hasCompletedSynthesis: false,
    });

    const endedAt = new Date().toISOString();
    const latest = (await sessionStoreRef.current.getSession(current.sessionId, userId)) ?? current;
    const finalizedSession: ListenSession = {
      ...latest,
      status: nextStatus,
      endedAt,
      activeDurationMs: Math.max(latest.activeDurationMs, finalDurationMs),
      pendingTasksCount: pendingTranscriptions,
      failedTasksCount: failedTranscriptions,
      updatedAt: endedAt,
    };

    await sessionStoreRef.current.saveSession(finalizedSession);
    activeSessionRef.current = null;
    setActiveSession(null);
    setActiveDurationMs(0);
    setSegmentCount(0);
    setRecorderState('idle');
    onSessionStoppedRef.current?.(finalizedSession);
    return finalizedSession;
  }, [stopDurationTicker, userId]);

  return {
    recorderState,
    activeSession,
    activeDurationMs,
    audioLevel,
    audioFrequencies,
    isMuted,
    segmentCount,
    recoveredSessions,
    error,
    audioStore: audioStoreRef.current,
    sessionStore: sessionStoreRef.current,
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    setMuted,
    toggleMuted,
  };
}
