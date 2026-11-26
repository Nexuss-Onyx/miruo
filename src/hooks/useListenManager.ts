import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LISTEN_TRANSCRIPTION_MODEL,
  type AudioSegmentRecord,
  type ListenAudioRetentionPolicy,
  type ListenSession,
  type ListenSessionType,
  type TranscriptPassage,
} from '../listen/contracts';
import { IncrementalContextSegmenter } from '../listen/chunker';
import {
  buildCompactListenTransportSnapshot,
  type ListenMemoryTransportSnapshot,
} from '../listen/contextAdapter';
import {
  finalizeListenSession,
  ListenChunkStructuringQueue,
  retryIncompleteListenTasks,
} from '../listen/finalizer';
import {
  addListenAnnotation,
  addListenBookmark,
  correctTranscriptPassage,
  deleteListenAnnotation,
  deleteListenSessionCompletely,
  enforceExpiredAudioRetention,
  loadListenTransportSnapshot,
  loadListenUserLibrary,
  removeListenBookmark,
  renameListenSession,
  updateListenAnnotation,
  updateListenRetentionPolicy,
} from '../listen/management';
import {
  ListenTranscriptionPipelineQueue,
  type SegmentTranscribeTransport,
} from '../listen/pipelineQueue';
import { type StoredContextualChunkRecord } from '../listen/sessionStore';
import { ListenTranscriptionTpmPacer } from '../listen/transcriptionRouter';
import { useListenRecorder } from './useListenRecorder';

export interface StartListenSessionInput {
  type: ListenSessionType;
  title?: string;
  consentConfirmed: boolean;
  audioRetentionPolicy: ListenAudioRetentionPolicy;
}

const fetchSegmentTranscribeTransport: SegmentTranscribeTransport = async (input) => {
  const response = await fetch('/api/listen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'transcribe_segment',
      userId: input.userId,
      sessionId: input.sessionId,
      segment: input.segment,
      pcm16Base64: input.pcm16Base64,
      mimeType: input.mimeType,
      languageCodes: input.languageCodes,
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    model?: string;
    passages?: TranscriptPassage[];
    error?: string;
  };
  if (!response.ok || !Array.isArray(payload.passages)) {
    throw new Error(payload.error || 'Segment transcription request failed.');
  }
  return {
    model: payload.model || LISTEN_TRANSCRIPTION_MODEL,
    passages: payload.passages,
  };
};

export function useListenManager(options: {
  userId: string;
  onSessionAttachedToStream?: (session: ListenSession) => void;
}) {
  const { userId, onSessionAttachedToStream } = options;

  const [sessions, setSessions] = useState<ListenSession[]>([]);
  const [chunksBySession, setChunksBySession] = useState<
    Record<string, StoredContextualChunkRecord[]>
  >({});
  const [passagesBySession, setPassagesBySession] = useState<
    Record<string, TranscriptPassage[]>
  >({});
  const [pinnedSessionId, setPinnedSessionId] = useState<string | null>(null);
  const [liveTranscriptPassages, setLiveTranscriptPassages] = useState<TranscriptPassage[]>([]);
  const [interimTranscriptText, setInterimTranscriptText] = useState('');
  const [isLoadingLibrary, setIsLoadingLibrary] = useState(false);

  const tpmPacerRef = useRef<ListenTranscriptionTpmPacer>(new ListenTranscriptionTpmPacer());
  const liveWsRef = useRef<WebSocket | null>(null);
  const liveWsReadyRef = useRef(false);
  const currentSegmentIdRef = useRef<string>('seg_live_0');
  const pipelineRunningBySessionRef = useRef<Set<string>>(new Set());
  const pendingFinalizeBySessionRef = useRef<Set<string>>(new Set());
  const onSessionAttachedRef = useRef(onSessionAttachedToStream);
  onSessionAttachedRef.current = onSessionAttachedToStream;

  const audioStoreRef = useRef<ReturnType<typeof useListenRecorder>['audioStore'] | null>(null);
  const sessionStoreRef = useRef<ReturnType<typeof useListenRecorder>['sessionStore'] | null>(null);

  const refreshLibrary = useCallback(async () => {
    const store = sessionStoreRef.current;
    if (!store || !userId.trim() || typeof indexedDB === 'undefined') {
      return;
    }
    setIsLoadingLibrary(true);
    try {
      const library = await loadListenUserLibrary(userId, store);
      setSessions(library.sessions);
      setChunksBySession(library.chunksBySession);
      setPassagesBySession(library.passagesBySession);
    } catch {
      // Non-fatal in headless / restricted IndexedDB contexts
    } finally {
      setIsLoadingLibrary(false);
    }
  }, [userId]);

  const processSessionBackgroundWork = useCallback(
    async (sessionId: string, opts?: { finalizeOnFinish?: boolean }) => {
      const sessionStore = sessionStoreRef.current;
      const audioStore = audioStoreRef.current;
      if (!sessionStore || !audioStore) return;
      if (pipelineRunningBySessionRef.current.has(sessionId)) {
        if (opts?.finalizeOnFinish) {
          pendingFinalizeBySessionRef.current.add(sessionId);
        }
        return;
      }
      pipelineRunningBySessionRef.current.add(sessionId);

      const handleSessionUpdated = () => {
        void refreshLibrary();
      };

      let shouldRunFinalizeNext = false;
      try {
        const transcriptionQueue = new ListenTranscriptionPipelineQueue({
          userId,
          sessionId,
          audioStore,
          sessionStore,
          tpmPacer: tpmPacerRef.current,
          transport: fetchSegmentTranscribeTransport,
          onPassagesReconciled: () => void refreshLibrary(),
          onSessionUpdated: handleSessionUpdated,
        });

        await transcriptionQueue.drainAvailable();

        const finalizeNow = Boolean(opts?.finalizeOnFinish) || pendingFinalizeBySessionRef.current.delete(sessionId);
        if (finalizeNow) {
          await finalizeListenSession({
            userId,
            sessionId,
            sessionStore,
            audioStore,
            drainPendingChunks: true,
            onSessionUpdated: handleSessionUpdated,
          });
          await enforceExpiredAudioRetention(userId, sessionStore, audioStore).catch(() => {});
        } else {
          const segmenter = new IncrementalContextSegmenter({
            userId,
            sessionId,
            sessionStore,
            audioStore,
            onChunksCreated: () => void refreshLibrary(),
            onSessionUpdated: handleSessionUpdated,
          });
          await segmenter.segmentIncremental({ flushFinal: false });

          const chunkQueue = new ListenChunkStructuringQueue({
            userId,
            sessionId,
            sessionStore,
            audioStore,
            onChunkStructured: () => void refreshLibrary(),
            onSessionUpdated: handleSessionUpdated,
          });
          await chunkQueue.drainAvailable();
        }
      } catch {
        // Resilient background execution; user can retry partial tasks cleanly
      } finally {
        pipelineRunningBySessionRef.current.delete(sessionId);
        if (pendingFinalizeBySessionRef.current.has(sessionId)) {
          pendingFinalizeBySessionRef.current.delete(sessionId);
          shouldRunFinalizeNext = true;
        }
        await refreshLibrary();
      }
      if (shouldRunFinalizeNext) {
        await processSessionBackgroundWork(sessionId, { finalizeOnFinish: true });
      }
    },
    [refreshLibrary, userId],
  );

  const closeLiveTranscriptionWs = useCallback(() => {
    const ws = liveWsRef.current;
    liveWsRef.current = null;
    liveWsReadyRef.current = false;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop' }));
        }
        ws.close();
      } catch {
        // Ignore socket teardown failures
      }
    }
  }, []);

  const openLiveTranscriptionWs = useCallback(
    (sessionId: string, activeOffsetMs = 0) => {
      closeLiveTranscriptionWs();
      if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
        return;
      }
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/listen-transcribe`);
        liveWsRef.current = ws;

        ws.onopen = () => {
          if (liveWsRef.current !== ws) return;
          ws.send(
            JSON.stringify({
              type: 'start',
              userId,
              sessionId,
              model: LISTEN_TRANSCRIPTION_MODEL,
              activeOffsetMs,
            }),
          );
        };

        ws.onmessage = (event) => {
          if (liveWsRef.current !== ws) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          } catch {
            return;
          }

          const type = typeof msg.type === 'string' ? msg.type : '';
          if (type === 'ready') {
            liveWsReadyRef.current = true;
          } else if (type === 'interim_transcript' && typeof msg.text === 'string') {
            setInterimTranscriptText(msg.text);
          } else if (type === 'passage' && msg.passage && typeof msg.passage === 'object') {
            const rawPassage = msg.passage as TranscriptPassage;
            const passage: TranscriptPassage = {
              ...rawPassage,
              sessionId:
                rawPassage.sessionId && rawPassage.sessionId !== 'pending'
                  ? rawPassage.sessionId
                  : sessionId,
            };
            setInterimTranscriptText('');
            setLiveTranscriptPassages((prev) => {
              if (prev.some((p) => p.passageId === passage.passageId)) return prev;
              return [...prev, passage];
            });
            const store = sessionStoreRef.current;
            if (store) {
              void store.upsertPassages([passage]).then(() => {
                void refreshLibrary();
                void processSessionBackgroundWork(sessionId, { finalizeOnFinish: false });
              });
            }
          }
        };

        ws.onerror = () => {
          liveWsReadyRef.current = false;
        };
        ws.onclose = () => {
          if (liveWsRef.current === ws) {
            liveWsReadyRef.current = false;
          }
        };
      } catch {
        liveWsReadyRef.current = false;
      }
    },
    [closeLiveTranscriptionWs, processSessionBackgroundWork, refreshLibrary, userId],
  );

  const handleSegmentPersisted = useCallback(
    async (segment: AudioSegmentRecord, session: ListenSession) => {
      currentSegmentIdRef.current = `seg_${segment.index + 1}`;
      await refreshLibrary();
      void processSessionBackgroundWork(session.sessionId, { finalizeOnFinish: false });
    },
    [processSessionBackgroundWork, refreshLibrary],
  );

  const handlePcmFrame = useCallback(
    (base64Pcm16: string, activeMs: number) => {
      const ws = liveWsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !liveWsReadyRef.current) {
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'audio',
          data: base64Pcm16,
          activeMs,
          segmentId: currentSegmentIdRef.current,
        }),
      );
    },
    [],
  );

  const handleRecorderSessionStopped = useCallback(
    (stoppedSession: ListenSession) => {
      closeLiveTranscriptionWs();
      setInterimTranscriptText('');
      setLiveTranscriptPassages([]);
      onSessionAttachedRef.current?.(stoppedSession);
      void refreshLibrary();
      void processSessionBackgroundWork(stoppedSession.sessionId, { finalizeOnFinish: true });
    },
    [closeLiveTranscriptionWs, processSessionBackgroundWork, refreshLibrary],
  );

  const recorder = useListenRecorder({
    userId,
    onSegmentPersisted: handleSegmentPersisted,
    onPcmFrame: handlePcmFrame,
    onSessionStopped: handleRecorderSessionStopped,
  });

  audioStoreRef.current = recorder.audioStore;
  sessionStoreRef.current = recorder.sessionStore;

  useEffect(() => {
    void (async () => {
      if (userId.trim() && typeof indexedDB !== 'undefined') {
        await enforceExpiredAudioRetention(
          userId,
          recorder.sessionStore,
          recorder.audioStore,
        ).catch(() => {});
      }
      await refreshLibrary();
    })();
  }, [recorder.audioStore, recorder.sessionStore, refreshLibrary, userId]);

  useEffect(() => {
    if (recorder.recoveredSessions.length > 0) {
      void refreshLibrary();
    }
  }, [recorder.recoveredSessions, refreshLibrary]);

  const startListenSession = useCallback(
    async (input: StartListenSessionInput): Promise<ListenSession> => {
      setLiveTranscriptPassages([]);
      setInterimTranscriptText('');
      currentSegmentIdRef.current = 'seg_0';
      const created = await recorder.startRecording({
        type: input.type,
        title: input.title,
        consentConfirmed: input.consentConfirmed,
        audioRetentionPolicy: input.audioRetentionPolicy,
      });
      await refreshLibrary();
      openLiveTranscriptionWs(created.sessionId, 0);
      return created;
    },
    [openLiveTranscriptionWs, recorder, refreshLibrary],
  );

  const pauseListenSession = useCallback(async () => {
    closeLiveTranscriptionWs();
    await recorder.pauseRecording();
    await refreshLibrary();
  }, [closeLiveTranscriptionWs, recorder, refreshLibrary]);

  const resumeListenSession = useCallback(async () => {
    await recorder.resumeRecording();
    if (recorder.activeSession) {
      openLiveTranscriptionWs(recorder.activeSession.sessionId, recorder.activeDurationMs);
    }
    await refreshLibrary();
  }, [openLiveTranscriptionWs, recorder, refreshLibrary]);

  const stopListenSession = useCallback(async (): Promise<ListenSession | null> => {
    const stopped = await recorder.stopRecording();
    closeLiveTranscriptionWs();
    return stopped;
  }, [closeLiveTranscriptionWs, recorder]);

  const renameSession = useCallback(
    async (sessionId: string, newTitle: string) => {
      const updated = await renameListenSession(recorder.sessionStore, sessionId, userId, newTitle);
      if (updated) {
        await refreshLibrary();
      }
      return updated;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const addBookmark = useCallback(
    async (sessionId: string, input: { timestampMs: number; label: string; passageId?: string }) => {
      const result = await addListenBookmark(recorder.sessionStore, sessionId, userId, input);
      if (result) {
        await refreshLibrary();
      }
      return result;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const removeBookmark = useCallback(
    async (sessionId: string, bookmarkId: string) => {
      const updated = await removeListenBookmark(
        recorder.sessionStore,
        sessionId,
        userId,
        bookmarkId,
      );
      if (updated) {
        await refreshLibrary();
      }
      return updated;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const addAnnotation = useCallback(
    async (
      sessionId: string,
      input: { text: string; chunkId?: string; passageId?: string; timestampMs?: number },
    ) => {
      const result = await addListenAnnotation(recorder.sessionStore, sessionId, userId, input);
      if (result) {
        await refreshLibrary();
      }
      return result;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const updateAnnotation = useCallback(
    async (sessionId: string, annotationId: string, newText: string) => {
      const updated = await updateListenAnnotation(
        recorder.sessionStore,
        sessionId,
        userId,
        annotationId,
        newText,
      );
      if (updated) {
        await refreshLibrary();
      }
      return updated;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const deleteAnnotation = useCallback(
    async (sessionId: string, annotationId: string) => {
      const updated = await deleteListenAnnotation(
        recorder.sessionStore,
        sessionId,
        userId,
        annotationId,
      );
      if (updated) {
        await refreshLibrary();
      }
      return updated;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const correctPassage = useCallback(
    async (sessionId: string, passageId: string, correctedText: string) => {
      const res = await correctTranscriptPassage(
        recorder.sessionStore,
        sessionId,
        passageId,
        correctedText,
        userId,
      );
      if (res) {
        await refreshLibrary();
      }
      return res;
    },
    [recorder.sessionStore, refreshLibrary, userId],
  );

  const updateRetention = useCallback(
    async (sessionId: string, policy: ListenAudioRetentionPolicy) => {
      const res = await updateListenRetentionPolicy(
        recorder.sessionStore,
        recorder.audioStore,
        sessionId,
        userId,
        policy,
      );
      if (res) {
        await refreshLibrary();
      }
      return res;
    },
    [recorder.audioStore, recorder.sessionStore, refreshLibrary, userId],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const removed = await deleteListenSessionCompletely(
        recorder.sessionStore,
        recorder.audioStore,
        sessionId,
        userId,
      );
      if (removed) {
        setPinnedSessionId((prev) => (prev === sessionId ? null : prev));
        await refreshLibrary();
      }
      return removed;
    },
    [recorder.audioStore, recorder.sessionStore, refreshLibrary, userId],
  );

  const retryIncompleteTasks = useCallback(
    async (sessionId: string) => {
      const transcriptionQueue = new ListenTranscriptionPipelineQueue({
        userId,
        sessionId,
        audioStore: recorder.audioStore,
        sessionStore: recorder.sessionStore,
        tpmPacer: tpmPacerRef.current,
        transport: fetchSegmentTranscribeTransport,
        onPassagesReconciled: () => void refreshLibrary(),
        onSessionUpdated: () => void refreshLibrary(),
      });

      const res = await retryIncompleteListenTasks({
        userId,
        sessionId,
        sessionStore: recorder.sessionStore,
        audioStore: recorder.audioStore,
        transcriptionQueue,
        onSessionUpdated: () => void refreshLibrary(),
      });
      await refreshLibrary();
      return res;
    },
    [recorder.audioStore, recorder.sessionStore, refreshLibrary, userId],
  );

  const getTransportSnapshot = useCallback(async (): Promise<ListenMemoryTransportSnapshot> => {
    return loadListenTransportSnapshot(userId, recorder.sessionStore, pinnedSessionId);
  }, [pinnedSessionId, recorder.sessionStore, userId]);

  const sessionMap = useMemo(() => {
    const map = new Map<string, ListenSession>();
    for (const s of sessions) {
      map.set(s.sessionId, s);
    }
    return map;
  }, [sessions]);

  const transportSnapshot = useMemo<ListenMemoryTransportSnapshot>(() => {
    return buildCompactListenTransportSnapshot({
      schemaVersion: 1,
      userId,
      updatedAt: new Date().toISOString(),
      pinnedSessionId,
      sessions,
      chunks: Object.values(chunksBySession).flat(),
      passages: Object.values(passagesBySession).flat(),
    });
  }, [chunksBySession, passagesBySession, pinnedSessionId, sessions, userId]);

  return {
    sessions,
    sessionMap,
    chunksBySession,
    passagesBySession,
    transportSnapshot,
    isLoadingLibrary,
    recorderState: recorder.recorderState,
    activeSession: recorder.activeSession,
    activeDurationMs: recorder.activeDurationMs,
    audioLevel: recorder.audioLevel,
    audioFrequencies: recorder.audioFrequencies,
    isMuted: recorder.isMuted,
    segmentCount: recorder.segmentCount,
    recorderError: recorder.error,
    liveTranscriptPassages,
    interimTranscriptText,
    pinnedSessionId,
    setPinnedSessionId,
    audioStore: recorder.audioStore,
    sessionStore: recorder.sessionStore,
    refreshLibrary,
    startListenSession,
    pauseListenSession,
    resumeListenSession,
    stopListenSession,
    setMuted: recorder.setMuted,
    toggleMuted: recorder.toggleMuted,
    renameSession,
    addBookmark,
    removeBookmark,
    addAnnotation,
    updateAnnotation,
    deleteAnnotation,
    correctPassage,
    updateRetention,
    deleteSession,
    retryIncompleteTasks,
    getTransportSnapshot,
  };
}
