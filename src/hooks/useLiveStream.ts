import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GoogleGenAI,
  InteractionStatus,
  Modality,
  ThinkingLevel,
  type FunctionDeclaration,
  type LiveConnectConfig,
  type LiveServerMessage,
  type LiveSendToolResponseParameters,
  type Session,
} from '@google/genai';
import {
  computeRmsAmplitude,
  downsampleFloat32,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from '../lib/audio';
import { mapRmsToVoiceEnergy } from '../lib/orbMath';
import type { MemoryStoreSnapshot } from '../memory/store';
import type { PueRepositorySnapshot } from '../pue/transport';
import type { ListenMemoryTransportSnapshot } from '../listen/contextAdapter';
import type { ListenSourceCitation } from '../listen/search';
import type { MicStatus } from './useVoiceListener';

export type LiveSessionState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

export interface LiveIncomingMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
}

export interface LiveContextEnvelope {
  sessionId?: string;
  messages?: LiveIncomingMessage[];
  contextSummary?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  userId?: string;
  enabledToolkits?: string[];
  clientOrigin?: string;
  clientNowIso?: string;
  clientTimeZone?: string;
}

interface LiveTokenPayload {
  token: string;
  model: string;
  tierId: string;
  apiVersion: 'v1alpha';
  expiresAt: string;
  candidateCount?: number;
  activeToolkits?: string[];
  supportsNonBlockingTools?: boolean;
  requiresClientConfig?: boolean;
  clientConfig?: {
    responseModalities: ['AUDIO'];
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: string;
        };
      };
    };
    inputAudioTranscription: Record<string, never>;
    outputAudioTranscription: Record<string, never>;
    systemInstruction: string;
    thinkingLevel?: 'MEDIUM';
    tools?: Array<{ functionDeclarations: FunctionDeclaration[] }>;
  };
}

interface UseLiveStreamOptions {
  onTurnMessage?: (
    role: 'user' | 'assistant',
    content: string,
    listenCitations?: ListenSourceCitation[],
  ) => void;
  onMemorySync?: (
    snapshot: MemoryStoreSnapshot,
    pueSnapshot?: PueRepositorySnapshot,
    pueProfileDeleted?: boolean,
  ) => void;
  getLiveContext?: () => LiveContextEnvelope;
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // Reject invalid or non-HTTP(S) schemes
  }
  return null;
}

function createAudioContextWithFallback(preferredSampleRate: number): AudioContext {
  try {
    return new AudioContext({ sampleRate: preferredSampleRate });
  } catch {
    return new AudioContext();
  }
}

export function useLiveStream({
  onTurnMessage,
  onMemorySync,
  getLiveContext,
}: UseLiveStreamOptions = {}) {
  const [liveState, setLiveState] = useState<LiveSessionState>('idle');
  const [micStatus, setMicStatus] = useState<MicStatus>('idle');
  const [isConnected, setIsConnected] = useState(false);
  const [isMicActive, setIsMicActive] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);
  const [interimUserText, setInterimUserText] = useState('');
  const [interimAssistantText, setInterimAssistantText] = useState('');
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveToolStatus, setLiveToolStatus] = useState<string | null>(null);
  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);

  const onTurnMessageRef = useRef(onTurnMessage);
  onTurnMessageRef.current = onTurnMessage;
  const onMemorySyncRef = useRef(onMemorySync);
  onMemorySyncRef.current = onMemorySync;
  const getLiveContextRef = useRef(getLiveContext);
  getLiveContextRef.current = getLiveContext;

  const wsRef = useRef<WebSocket | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const transportModeRef = useRef<'ws' | 'token' | null>(null);
  const supportsLiveWsRef = useRef<boolean | null>(null);

  const sessionGenerationRef = useRef<number>(0);
  const isClosingRef = useRef<boolean>(false);
  const isConnectingRef = useRef<boolean>(false);
  const awaitingTurnRef = useRef<boolean>(false);
  const receivedTurnOutputRef = useRef<boolean>(false);
  const receivedAnyServerMessageRef = useRef<boolean>(false);
  const lastPendingTextRef = useRef<string | null>(null);
  const contextSummaryRef = useRef<string>('');
  const messagesRef = useRef<LiveIncomingMessage[]>([]);
  const sessionIdRef = useRef<string>('default_stream');
  const memorySnapshotRef = useRef<MemoryStoreSnapshot | undefined>(undefined);
  const pueSnapshotRef = useRef<PueRepositorySnapshot | undefined>(undefined);
  const listenSnapshotRef = useRef<ListenMemoryTransportSnapshot | undefined>(undefined);
  const pinnedListenSessionIdRef = useRef<string | null | undefined>(undefined);
  const latestListenCitationsRef = useRef<ListenSourceCitation[]>([]);
  const userIdRef = useRef<string>('miruo-default-user');
  const enabledToolkitsRef = useRef<string[]>([]);
  const clientOriginRef = useRef<string>('');
  const clientNowIsoRef = useRef<string>('');
  const clientTimeZoneRef = useRef<string>('');
  const failedModelsRef = useRef<Set<string>>(new Set());
  const failoverInProgressRef = useRef<boolean>(false);
  const failoverCountRef = useRef<number>(0);
  const withMicDesiredRef = useRef<boolean>(true);

  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMutedRef = useRef<boolean>(false);
  const isMicActiveRef = useRef<boolean>(false);
  const isConnectedRef = useRef<boolean>(false);
  const interimUserRef = useRef<string>('');
  const interimAssistantRef = useRef<string>('');
  const pendingTextRef = useRef<string | null>(null);
  const cycleStepRef = useRef<number>(0);

  const clearPendingAuthUrl = useCallback(() => {
    setPendingAuthUrl(null);
  }, []);

  const applyContextEnvelope = useCallback((env?: LiveContextEnvelope) => {
    if (!env) return;
    if (typeof env.contextSummary === 'string') {
      contextSummaryRef.current = env.contextSummary;
    }
    if (Array.isArray(env.messages)) {
      messagesRef.current = env.messages;
    }
    if (typeof env.sessionId === 'string' && env.sessionId.trim()) {
      sessionIdRef.current = env.sessionId.trim();
    }
    if (env.memorySnapshot) {
      memorySnapshotRef.current = env.memorySnapshot;
    }
    if (env.pueSnapshot) {
      pueSnapshotRef.current = env.pueSnapshot;
    }
    if (env.listenSnapshot) {
      listenSnapshotRef.current = env.listenSnapshot;
    }
    if (env.pinnedListenSessionId !== undefined) {
      pinnedListenSessionIdRef.current = env.pinnedListenSessionId;
    }
    if (typeof env.userId === 'string' && env.userId.trim()) {
      userIdRef.current = env.userId.trim();
    }
    if (Array.isArray(env.enabledToolkits)) {
      enabledToolkitsRef.current = env.enabledToolkits;
    }
    if (typeof env.clientOrigin === 'string' && env.clientOrigin.trim()) {
      clientOriginRef.current = env.clientOrigin.trim();
    }
    if (typeof env.clientNowIso === 'string' && env.clientNowIso.trim()) {
      clientNowIsoRef.current = env.clientNowIso.trim();
    }
    if (typeof env.clientTimeZone === 'string' && env.clientTimeZone.trim()) {
      clientTimeZoneRef.current = env.clientTimeZone.trim();
    }
  }, []);

  const refreshFromLiveContext = useCallback(() => {
    const latest = getLiveContextRef.current?.();
    if (latest) {
      applyContextEnvelope(latest);
    }
  }, [applyContextEnvelope]);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    isMicActiveRef.current = isMicActive;
  }, [isMicActive]);

  useEffect(() => {
    isConnectedRef.current = isConnected;
  }, [isConnected]);

  const ensureOutputAudioContext = useCallback(() => {
    try {
      if (!outputAudioCtxRef.current || outputAudioCtxRef.current.state === 'closed') {
        outputAudioCtxRef.current = createAudioContextWithFallback(24000);
      }
      if (outputAudioCtxRef.current.state === 'suspended') {
        void outputAudioCtxRef.current.resume().catch(() => {});
      }
      return outputAudioCtxRef.current;
    } catch {
      return null;
    }
  }, []);

  const stopPlayback = useCallback(() => {
    for (const source of activeSourcesRef.current) {
      try {
        source.stop();
      } catch {
        // Ignore already stopped sources
      }
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    setOutputLevel(0);
  }, []);

  const stopMicCapture = useCallback(() => {
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (silentGainRef.current) {
      try {
        silentGainRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      silentGainRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    isMicActiveRef.current = false;
    setIsMicActive(false);
    setInputLevel(0);
  }, []);

  const flushUserTranscript = useCallback(() => {
    const finalUser = interimUserRef.current.trim();
    if (finalUser) {
      onTurnMessageRef.current?.('user', finalUser);
      interimUserRef.current = '';
      setInterimUserText('');
    }
  }, []);

  const flushAssistantTranscript = useCallback(() => {
    const finalAssistant = interimAssistantRef.current.trim();
    if (finalAssistant) {
      const citations = latestListenCitationsRef.current;
      onTurnMessageRef.current?.(
        'assistant',
        finalAssistant,
        citations.length > 0 ? citations : undefined,
      );
      interimAssistantRef.current = '';
      setInterimAssistantText('');
    }
  }, []);

  const closeActiveTransportOnly = useCallback(() => {
    sessionGenerationRef.current += 1;
    transportModeRef.current = null;
    isConnectedRef.current = false;
    setIsConnected(false);

    const existingWs = wsRef.current;
    wsRef.current = null;
    if (existingWs) {
      isClosingRef.current = true;
      try {
        if (existingWs.readyState === WebSocket.OPEN) {
          existingWs.send(JSON.stringify({ type: 'stop' }));
        }
        existingWs.close();
      } catch {
        // Ignore close errors
      } finally {
        isClosingRef.current = false;
      }
    }

    const existingSession = sessionRef.current;
    sessionRef.current = null;
    if (existingSession) {
      isClosingRef.current = true;
      try {
        existingSession.close();
      } catch {
        // Ignore close errors
      } finally {
        isClosingRef.current = false;
      }
    }
  }, []);

  const playPcm24kChunk = useCallback(
    (base64Pcm: string) => {
      const samples = pcm16Base64ToFloat32(base64Pcm);
      if (samples.length === 0) return;

      const rms = computeRmsAmplitude(samples);
      setOutputLevel(mapRmsToVoiceEnergy(rms));
      setLiveState('speaking');

      try {
        const ctx = ensureOutputAudioContext();
        if (!ctx) return;

        const audioBuffer = ctx.createBuffer(1, samples.length, 24000);
        audioBuffer.copyToChannel(new Float32Array(samples), 0);

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(ctx.destination);

        const startTime = Math.max(ctx.currentTime, nextStartTimeRef.current);
        source.start(startTime);
        nextStartTimeRef.current = startTime + audioBuffer.duration;
        activeSourcesRef.current.add(source);

        source.onended = () => {
          activeSourcesRef.current.delete(source);
          if (activeSourcesRef.current.size === 0) {
            setOutputLevel(0);
            setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
          }
        };
      } catch {
        // Ignore AudioContext playback failures in restricted/headless environments
      }
    },
    [ensureOutputAudioContext],
  );

  const endSession = useCallback(
    (nextMicStatus: MicStatus = 'idle', keepOutputAudio = false) => {
      pendingTextRef.current = null;
      lastPendingTextRef.current = null;
      awaitingTurnRef.current = false;
      receivedTurnOutputRef.current = false;
      receivedAnyServerMessageRef.current = false;
      isConnectingRef.current = false;
      failoverInProgressRef.current = false;
      failoverCountRef.current = 0;
      failedModelsRef.current.clear();

      stopMicCapture();
      stopPlayback();
      flushUserTranscript();
      flushAssistantTranscript();
      closeActiveTransportOnly();

      if (!keepOutputAudio && outputAudioCtxRef.current) {
        outputAudioCtxRef.current.close().catch(() => {});
        outputAudioCtxRef.current = null;
      }

      setIsMuted(false);
      setMicStatus(nextMicStatus);
      setLiveState('idle');
      setLiveError(null);
      setLiveToolStatus(null);
      setPendingAuthUrl(null);
      interimUserRef.current = '';
      interimAssistantRef.current = '';
      setInterimUserText('');
      setInterimAssistantText('');
    },
    [
      closeActiveTransportOnly,
      flushAssistantTranscript,
      flushUserTranscript,
      stopMicCapture,
      stopPlayback,
    ],
  );

  const startMicPipeline = useCallback(async (expectedGen?: number) => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setMicStatus('unavailable');
      return false;
    }

    try {
      const inputCtx = createAudioContextWithFallback(16000);
      if (inputCtx.state === 'suspended') {
        void inputCtx.resume().catch(() => {});
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (typeof expectedGen === 'number' && expectedGen !== sessionGenerationRef.current) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        inputCtx.close().catch(() => {});
        return false;
      }

      micStreamRef.current = stream;
      inputAudioCtxRef.current = inputCtx;
      if (inputCtx.state === 'suspended') {
        await inputCtx.resume().catch(() => {});
      }

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      const silentGain = inputCtx.createGain();
      silentGain.gain.value = 0;
      processorRef.current = processor;
      silentGainRef.current = silentGain;

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(inputCtx.destination);

      processor.onaudioprocess = (event) => {
        if (isMutedRef.current) {
          setInputLevel(0);
          return;
        }
        const raw = event.inputBuffer.getChannelData(0);
        const resampled = downsampleFloat32(raw, inputCtx.sampleRate, 16000);
        const rms = computeRmsAmplitude(resampled);
        setInputLevel(mapRmsToVoiceEnergy(rms));

        if (!isConnectedRef.current || isClosingRef.current) return;
        const base64 = float32ToPcm16Base64(resampled);

        const ws = wsRef.current;
        if (transportModeRef.current === 'ws' && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'audio', data: base64 }));
          } catch {
            // Ignore transient send errors
          }
          return;
        }

        const session = sessionRef.current;
        if (transportModeRef.current === 'token' && session) {
          try {
            session.sendRealtimeInput({
              audio: {
                data: base64,
                mimeType: 'audio/pcm;rate=16000',
              },
            });
          } catch {
            // Ignore transient send errors
          }
        }
      };

      isMicActiveRef.current = true;
      setIsMicActive(true);
      setIsMuted(false);
      setMicStatus('listening');
      return true;
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setMicStatus('denied');
      } else {
        setMicStatus('unavailable');
      }
      return false;
    }
  }, []);

  const dispatchTextToTokenSession = useCallback((session: Session, text: string) => {
    awaitingTurnRef.current = true;
    receivedTurnOutputRef.current = false;
    lastPendingTextRef.current = text;
    setLiveState('thinking');
    try {
      session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      });
    } catch {
      session.sendRealtimeInput({ text });
    }
  }, []);

  const detectLiveWsSupport = useCallback(async (): Promise<boolean> => {
    if (supportsLiveWsRef.current !== null) {
      return supportsLiveWsRef.current;
    }
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as { liveWs?: boolean };
        const supported = Boolean(data.liveWs);
        supportsLiveWsRef.current = supported;
        return supported;
      }
    } catch {
      // Ignore probe error
    }
    supportsLiveWsRef.current = false;
    return false;
  }, []);

  const connectViaLiveWebSocket = useCallback(
    async (
      opts: {
        withMic: boolean;
        replayText: string | null;
        cycleStep: number;
        contextSummary: string;
      },
      myGen: number,
      micPromise: Promise<boolean>,
    ): Promise<boolean> => {
      return new Promise<boolean>((resolve) => {
        if (myGen !== sessionGenerationRef.current) {
          resolve(false);
          return;
        }

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/live`);
        wsRef.current = ws;
        transportModeRef.current = 'ws';

        let settledReady = false;

        ws.onopen = () => {
          if (myGen !== sessionGenerationRef.current) {
            ws.close();
            resolve(false);
            return;
          }
          const origin =
            clientOriginRef.current ||
            (typeof window !== 'undefined' ? window.location.origin : '');
          ws.send(
            JSON.stringify({
              type: 'start',
              cycleStep: opts.cycleStep,
              contextSummary: opts.contextSummary,
              messages: messagesRef.current,
              sessionId: sessionIdRef.current,
              userId: userIdRef.current,
              enabledToolkits: enabledToolkitsRef.current,
              clientOrigin: origin,
              clientNowIso: clientNowIsoRef.current || new Date().toISOString(),
              ...(clientTimeZoneRef.current ? { clientTimeZone: clientTimeZoneRef.current } : {}),
              ...(memorySnapshotRef.current ? { memorySnapshot: memorySnapshotRef.current } : {}),
              ...(pueSnapshotRef.current ? { pueSnapshot: pueSnapshotRef.current } : {}),
              ...(listenSnapshotRef.current ? { listenSnapshot: listenSnapshotRef.current } : {}),
              ...(pinnedListenSessionIdRef.current !== undefined
                ? { pinnedListenSessionId: pinnedListenSessionIdRef.current }
                : {}),
            }),
          );
        };

        ws.onmessage = async (event) => {
          if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(event.data as string) as Record<string, unknown>;
          } catch {
            return;
          }

          const msgType = data.type as string;
          if (msgType === 'ready') {
            settledReady = true;
            isConnectingRef.current = false;
            isConnectedRef.current = true;
            setIsConnected(true);
            setLiveError(null);
            if (Array.isArray(data.listenCitations)) {
              latestListenCitationsRef.current = data.listenCitations as ListenSourceCitation[];
            }

            const micOk = await micPromise;
            if (myGen !== sessionGenerationRef.current) {
              resolve(true);
              return;
            }

            const queued = opts.replayText ?? pendingTextRef.current;
            pendingTextRef.current = null;
            if (queued && ws.readyState === WebSocket.OPEN) {
              awaitingTurnRef.current = true;
              receivedTurnOutputRef.current = false;
              lastPendingTextRef.current = queued;
              setLiveState('thinking');
              const origin =
                clientOriginRef.current ||
                (typeof window !== 'undefined' ? window.location.origin : '');
              ws.send(
                JSON.stringify({
                  type: 'text',
                  text: queued,
                  contextSummary: contextSummaryRef.current,
                  messages: messagesRef.current,
                  sessionId: sessionIdRef.current,
                  userId: userIdRef.current,
                  enabledToolkits: enabledToolkitsRef.current,
                  clientOrigin: origin,
                  clientNowIso: new Date().toISOString(),
                  ...(clientTimeZoneRef.current ? { clientTimeZone: clientTimeZoneRef.current } : {}),
                  ...(memorySnapshotRef.current ? { memorySnapshot: memorySnapshotRef.current } : {}),
                  ...(pueSnapshotRef.current ? { pueSnapshot: pueSnapshotRef.current } : {}),
                  ...(listenSnapshotRef.current ? { listenSnapshot: listenSnapshotRef.current } : {}),
                  ...(pinnedListenSessionIdRef.current !== undefined
                    ? { pinnedListenSessionId: pinnedListenSessionIdRef.current }
                    : {}),
                }),
              );
            } else if (micOk && !isMutedRef.current) {
              setLiveState('listening');
            } else {
              setLiveState('idle');
            }
            resolve(true);
          } else if (msgType === 'audio' && typeof data.data === 'string') {
            receivedTurnOutputRef.current = true;
            flushUserTranscript();
            playPcm24kChunk(data.data);
          } else if (msgType === 'interim_input_transcript' && typeof data.text === 'string') {
            interimUserRef.current = data.text;
            setInterimUserText(data.text);
          } else if (msgType === 'input_transcript' && typeof data.text === 'string') {
            interimUserRef.current = (interimUserRef.current + ' ' + data.text).trim();
            setInterimUserText(interimUserRef.current);
          } else if (msgType === 'output_transcript' && typeof data.text === 'string') {
            receivedTurnOutputRef.current = true;
            flushUserTranscript();
            interimAssistantRef.current = (interimAssistantRef.current + data.text).trimStart();
            setInterimAssistantText(interimAssistantRef.current);
          } else if (msgType === 'output_text' && typeof data.text === 'string') {
            receivedTurnOutputRef.current = true;
            flushUserTranscript();
            interimAssistantRef.current = (interimAssistantRef.current + data.text).trimStart();
            setInterimAssistantText(interimAssistantRef.current);
          } else if (msgType === 'interaction_status') {
            if (data.status === 'in_progress') {
              setLiveState((prev) => (prev === 'speaking' ? prev : 'thinking'));
            } else if (data.status === 'idle') {
              flushAssistantTranscript();
              if (activeSourcesRef.current.size === 0) {
                setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
              }
            }
          } else if (msgType === 'tool_status') {
            setLiveToolStatus(
              typeof data.status === 'string' && data.status.trim() ? data.status.trim() : null,
            );
          } else if (msgType === 'tool_auth_url') {
            const safeUrl = sanitizeHttpUrl(data.url);
            if (safeUrl) {
              setPendingAuthUrl(safeUrl);
            }
          } else if (msgType === 'turn_complete') {
            awaitingTurnRef.current = false;
            lastPendingTextRef.current = null;
            setLiveToolStatus(null);
            flushUserTranscript();
            flushAssistantTranscript();
            if (activeSourcesRef.current.size === 0) {
              setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
            }
          } else if (
            msgType === 'listen_citations' &&
            (Array.isArray(data.citations) || Array.isArray(data.listenCitations))
          ) {
            latestListenCitationsRef.current = (
              Array.isArray(data.citations) ? data.citations : data.listenCitations
            ) as ListenSourceCitation[];
          } else if (msgType === 'memory_sync' && data.memorySnapshot) {
            const syncedSnapshot = data.memorySnapshot as MemoryStoreSnapshot;
            const syncedPueSnapshot = data.pueSnapshot as PueRepositorySnapshot | undefined;
            const pueProfileDeleted = Boolean(data.pueProfileDeleted);
            memorySnapshotRef.current = syncedSnapshot;
            if (syncedPueSnapshot) {
              pueSnapshotRef.current = syncedPueSnapshot;
            }
            onMemorySyncRef.current?.(syncedSnapshot, syncedPueSnapshot, pueProfileDeleted);
          } else if (msgType === 'interrupted') {
            stopPlayback();
            setLiveToolStatus(null);
            flushAssistantTranscript();
            setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
          } else if (msgType === 'error' && typeof data.message === 'string') {
            setLiveToolStatus(null);
            if (!settledReady) {
              settledReady = true;
              ws.close();
              wsRef.current = null;
              transportModeRef.current = null;
              setLiveError(data.message);
              resolve(false);
              return;
            }
            setLiveError(data.message);
            setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
          } else if (msgType === 'closed') {
            setLiveToolStatus(null);
            flushUserTranscript();
            flushAssistantTranscript();
            wsRef.current = null;
            transportModeRef.current = null;
            isConnectingRef.current = false;
            isConnectedRef.current = false;
            setIsConnected(false);
            if (typeof data.reason === 'string' && data.reason) {
              setLiveError(data.reason);
            }
            if (activeSourcesRef.current.size === 0) {
              setLiveState('idle');
            }
            if (!settledReady) {
              settledReady = true;
              resolve(false);
            }
          }
        };

        ws.onerror = () => {
          if (!settledReady) {
            settledReady = true;
            wsRef.current = null;
            transportModeRef.current = null;
            supportsLiveWsRef.current = false;
            resolve(false);
            return;
          }
          if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
          isConnectingRef.current = false;
          isConnectedRef.current = false;
          setIsConnected(false);
          setLiveState('idle');
          setLiveError('Live connection error. Please try again.');
        };

        ws.onclose = () => {
          if (!settledReady) {
            settledReady = true;
            wsRef.current = null;
            transportModeRef.current = null;
            supportsLiveWsRef.current = false;
            resolve(false);
            return;
          }
          if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
          wsRef.current = null;
          transportModeRef.current = null;
          isConnectingRef.current = false;
          isConnectedRef.current = false;
          setIsConnected(false);
          stopMicCapture();
          if (activeSourcesRef.current.size === 0) {
            setLiveState('idle');
          }
        };
      });
    },
    [
      flushAssistantTranscript,
      flushUserTranscript,
      playPcm24kChunk,
      stopMicCapture,
      stopPlayback,
    ],
  );

  const connectViaEphemeralToken = useCallback(
    async (
      opts: {
        withMic: boolean;
        replayText: string | null;
        cycleStep: number;
        contextSummary: string;
      },
      myGen: number,
      micPromise: Promise<boolean>,
    ) => {
      let lastConnectError: string | null = null;
      let maxAttempts = 8;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (myGen !== sessionGenerationRef.current) {
          return;
        }

        let tokenData: LiveTokenPayload;
        try {
          refreshFromLiveContext();
          const origin =
            clientOriginRef.current ||
            (typeof window !== 'undefined' ? window.location.origin : '');
          const res = await fetch('/api/live-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cycleStep: attempt === 0 ? opts.cycleStep : 0,
              contextSummary: contextSummaryRef.current || opts.contextSummary,
              messages: messagesRef.current,
              excludeModels: Array.from(failedModelsRef.current),
              sessionId: sessionIdRef.current,
              userId: userIdRef.current,
              enabledToolkits: enabledToolkitsRef.current,
              clientOrigin: origin,
              clientNowIso: clientNowIsoRef.current || new Date().toISOString(),
              ...(clientTimeZoneRef.current ? { clientTimeZone: clientTimeZoneRef.current } : {}),
              ...(memorySnapshotRef.current ? { memorySnapshot: memorySnapshotRef.current } : {}),
              ...(pueSnapshotRef.current ? { pueSnapshot: pueSnapshotRef.current } : {}),
              ...(opts.replayText ? { queryText: opts.replayText } : {}),
            }),
          });
          if (!res.ok) {
            let errMsg = `Voice service unavailable (${res.status}).`;
            try {
              const errJson = (await res.json()) as { error?: string };
              if (errJson.error) errMsg = errJson.error;
            } catch {
              // Keep status fallback
            }
            throw new Error(errMsg);
          }
          tokenData = (await res.json()) as LiveTokenPayload;
          if (typeof tokenData.candidateCount === 'number' && tokenData.candidateCount > 0) {
            maxAttempts = Math.min(10, attempt + tokenData.candidateCount);
          }
        } catch (err) {
          if (myGen === sessionGenerationRef.current) {
            isConnectingRef.current = false;
            isConnectedRef.current = false;
            setIsConnected(false);
            setLiveState('idle');
            setLiveError(
              lastConnectError ??
                (err instanceof Error
                  ? err.message
                  : 'Unable to reach Miruo live voice right now.'),
            );
          }
          return;
        }

        if (myGen !== sessionGenerationRef.current) {
          return;
        }

        const attemptSilentFailover = async () => {
          if (
            isClosingRef.current ||
            failoverInProgressRef.current ||
            myGen !== sessionGenerationRef.current ||
            failoverCountRef.current >= 7
          ) {
            return false;
          }
          failoverInProgressRef.current = true;
          failoverCountRef.current += 1;
          failedModelsRef.current.add(tokenData.model);
          const textToReplay = lastPendingTextRef.current ?? pendingTextRef.current;
          closeActiveTransportOnly();
          refreshFromLiveContext();
          const nextGen = sessionGenerationRef.current;
          try {
            await connectViaEphemeralToken(
              {
                withMic: isMicActiveRef.current || withMicDesiredRef.current,
                replayText: textToReplay,
                cycleStep: 0,
                contextSummary: contextSummaryRef.current,
              },
              nextGen,
              Promise.resolve(isMicActiveRef.current),
            );
            return true;
          } finally {
            failoverInProgressRef.current = false;
          }
        };

        try {
          const ai = new GoogleGenAI({
            apiKey: tokenData.token,
            httpOptions: { apiVersion: tokenData.apiVersion },
          });

          const connectConfig: LiveConnectConfig = tokenData.requiresClientConfig && tokenData.clientConfig
            ? {
                responseModalities: [Modality.AUDIO],
                speechConfig: tokenData.clientConfig.speechConfig,
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                systemInstruction: tokenData.clientConfig.systemInstruction,
                ...(tokenData.clientConfig.thinkingLevel === 'MEDIUM'
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }
                  : {}),
                ...(tokenData.clientConfig.tools ? { tools: tokenData.clientConfig.tools } : {}),
              }
            : {};

          receivedAnyServerMessageRef.current = false;

          const session = await ai.live.connect({
            model: tokenData.model,
            config: connectConfig,
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                receivedAnyServerMessageRef.current = true;

                if (message.toolCallCancellation) {
                  setLiveToolStatus(null);
                }

                const functionCalls = message.toolCall?.functionCalls;
                if (Array.isArray(functionCalls) && functionCalls.length > 0) {
                  setLiveToolStatus('Working with connected apps...');
                  setLiveState((prev) => (prev === 'speaking' ? prev : 'thinking'));

                  const origin =
                    clientOriginRef.current ||
                    (typeof window !== 'undefined' ? window.location.origin : '');
                  void (async () => {
                    try {
                      const toolRes = await fetch('/api/live-tool', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          userId: userIdRef.current,
                          enabledToolkits: enabledToolkitsRef.current,
                          clientOrigin: origin,
                          nonBlocking: Boolean(tokenData.supportsNonBlockingTools),
                          calls: functionCalls.map((fc) => ({
                            id: fc.id,
                            name: fc.name,
                            args: fc.args,
                          })),
                        }),
                      });

                      if (
                        isClosingRef.current ||
                        myGen !== sessionGenerationRef.current ||
                        sessionRef.current !== session
                      ) {
                        return;
                      }

                      if (toolRes.ok) {
                        const toolData = (await toolRes.json()) as {
                          functionResponses?: LiveSendToolResponseParameters['functionResponses'];
                          authUrls?: unknown[];
                        };
                        if (Array.isArray(toolData.authUrls)) {
                          for (const rawUrl of toolData.authUrls) {
                            const safeUrl = sanitizeHttpUrl(rawUrl);
                            if (safeUrl) {
                              setPendingAuthUrl(safeUrl);
                            }
                          }
                        }
                        if (Array.isArray(toolData.functionResponses)) {
                          session.sendToolResponse({
                            functionResponses: toolData.functionResponses,
                          });
                        }
                      } else {
                        let errMsg = 'Unable to run connected app tool.';
                        try {
                          const errBody = (await toolRes.json()) as { error?: string };
                          if (errBody.error) errMsg = errBody.error;
                        } catch {
                          // Keep default message
                        }
                        session.sendToolResponse({
                          functionResponses: functionCalls.map((fc) => ({
                            ...(fc.id ? { id: fc.id } : {}),
                            name: fc.name ?? 'unknown_tool',
                            response: { result: { error: errMsg } },
                          })),
                        });
                      }
                    } catch {
                      if (
                        !isClosingRef.current &&
                        myGen === sessionGenerationRef.current &&
                        sessionRef.current === session
                      ) {
                        try {
                          session.sendToolResponse({
                            functionResponses: functionCalls.map((fc) => ({
                              ...(fc.id ? { id: fc.id } : {}),
                              name: fc.name ?? 'unknown_tool',
                              response: { result: { error: 'Tool connection failed.' } },
                            })),
                          });
                        } catch {
                          // Ignore send errors on closed session
                        }
                      }
                    } finally {
                      if (myGen === sessionGenerationRef.current) {
                        setLiveToolStatus(null);
                      }
                    }
                  })();
                }

                const content = message.serverContent;
                if (!content) return;

                if (content.interrupted) {
                  stopPlayback();
                  setLiveToolStatus(null);
                  flushAssistantTranscript();
                  setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
                }

                if (content.interimInputTranscription?.text) {
                  interimUserRef.current = content.interimInputTranscription.text;
                  setInterimUserText(content.interimInputTranscription.text);
                }

                if (content.inputTranscription?.text) {
                  interimUserRef.current = (
                    interimUserRef.current +
                    ' ' +
                    content.inputTranscription.text
                  ).trim();
                  setInterimUserText(interimUserRef.current);
                }

                if (content.outputTranscription?.text) {
                  receivedTurnOutputRef.current = true;
                  flushUserTranscript();
                  interimAssistantRef.current = (
                    interimAssistantRef.current + content.outputTranscription.text
                  ).trimStart();
                  setInterimAssistantText(interimAssistantRef.current);
                }

                for (const part of content.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    receivedTurnOutputRef.current = true;
                    flushUserTranscript();
                    playPcm24kChunk(part.inlineData.data);
                  }
                  if (part.text) {
                    receivedTurnOutputRef.current = true;
                    flushUserTranscript();
                    interimAssistantRef.current = (
                      interimAssistantRef.current + part.text
                    ).trimStart();
                    setInterimAssistantText(interimAssistantRef.current);
                  }
                }

                if (content.interactionStatus) {
                  if (content.interactionStatus === InteractionStatus.IN_PROGRESS) {
                    setLiveState((prev) => (prev === 'speaking' ? prev : 'thinking'));
                  } else if (content.interactionStatus === InteractionStatus.IDLE) {
                    flushAssistantTranscript();
                    if (activeSourcesRef.current.size === 0) {
                      setLiveState(
                        isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle',
                      );
                    }
                  }
                }

                if (content.turnComplete) {
                  awaitingTurnRef.current = false;
                  lastPendingTextRef.current = null;
                  flushUserTranscript();
                  flushAssistantTranscript();
                  if (activeSourcesRef.current.size === 0) {
                    setLiveState(
                      isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle',
                    );
                  }
                }
              },
              onerror: (event: ErrorEvent) => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                if (
                  !receivedAnyServerMessageRef.current ||
                  (awaitingTurnRef.current && !receivedTurnOutputRef.current)
                ) {
                  void attemptSilentFailover().then((didFailover) => {
                    if (!didFailover && myGen === sessionGenerationRef.current) {
                      isConnectingRef.current = false;
                      isConnectedRef.current = false;
                      setIsConnected(false);
                      setLiveState('idle');
                      setLiveError(event?.message || 'Unable to maintain live voice connection.');
                    }
                  });
                  return;
                }
                isConnectingRef.current = false;
                isConnectedRef.current = false;
                setIsConnected(false);
                setLiveState('idle');
                if (event?.message) {
                  setLiveError(event.message);
                }
              },
              onclose: (event: CloseEvent) => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                const abnormalClose = Boolean(event && event.code !== 1000 && event.code !== 1001);
                if (
                  (abnormalClose && !receivedAnyServerMessageRef.current) ||
                  (awaitingTurnRef.current && !receivedTurnOutputRef.current)
                ) {
                  void attemptSilentFailover().then((didFailover) => {
                    if (!didFailover && myGen === sessionGenerationRef.current) {
                      flushUserTranscript();
                      flushAssistantTranscript();
                      sessionRef.current = null;
                      transportModeRef.current = null;
                      isConnectingRef.current = false;
                      isConnectedRef.current = false;
                      setIsConnected(false);
                      stopMicCapture();
                      setLiveState('idle');
                      if (abnormalClose) {
                        setLiveError(event?.reason || `Live voice disconnected (${event.code}).`);
                      }
                    }
                  });
                  return;
                }
                flushUserTranscript();
                flushAssistantTranscript();
                sessionRef.current = null;
                transportModeRef.current = null;
                isConnectingRef.current = false;
                isConnectedRef.current = false;
                setIsConnected(false);
                stopMicCapture();
                if (activeSourcesRef.current.size === 0) {
                  setLiveState('idle');
                }
                if (abnormalClose && event?.reason) {
                  setLiveError(event.reason);
                }
              },
            },
          });

          if (myGen !== sessionGenerationRef.current) {
            try {
              session.close();
            } catch {
              // Ignore stale close
            }
            return;
          }

          sessionRef.current = session;
          transportModeRef.current = 'token';
          isConnectingRef.current = false;
          isConnectedRef.current = true;
          setIsConnected(true);
          setLiveError(null);

          const queued = opts.replayText ?? pendingTextRef.current;
          pendingTextRef.current = null;

          const micOk = await micPromise;
          if (myGen !== sessionGenerationRef.current) {
            return;
          }

          if (queued) {
            dispatchTextToTokenSession(session, queued);
          } else if (micOk && !isMutedRef.current) {
            setLiveState('listening');
          } else {
            setLiveState('idle');
          }
          return;
        } catch (err) {
          failedModelsRef.current.add(tokenData.model);
          lastConnectError =
            err instanceof Error ? err.message : 'Unable to establish live voice session.';
        }
      }

      if (myGen === sessionGenerationRef.current) {
        isConnectingRef.current = false;
        isConnectedRef.current = false;
        transportModeRef.current = null;
        setIsConnected(false);
        setLiveState('idle');
        if (lastConnectError) {
          setLiveError(lastConnectError);
        }
      }
    },
    [
      closeActiveTransportOnly,
      dispatchTextToTokenSession,
      flushAssistantTranscript,
      flushUserTranscript,
      playPcm24kChunk,
      refreshFromLiveContext,
      stopMicCapture,
      stopPlayback,
    ],
  );

  const connectLiveSession = useCallback(
    async (opts: {
      withMic: boolean;
      replayText: string | null;
      cycleStep: number;
      contextSummary: string;
    }) => {
      const myGen = ++sessionGenerationRef.current;
      isConnectingRef.current = true;
      setLiveError(null);

      // Start mic acquisition immediately inside the user click gesture
      const micPromise =
        opts.withMic && !isMicActiveRef.current
          ? startMicPipeline(myGen)
          : Promise.resolve(isMicActiveRef.current);

      const useWs = await detectLiveWsSupport();
      if (myGen !== sessionGenerationRef.current) return;

      if (useWs) {
        const wsConnected = await connectViaLiveWebSocket(opts, myGen, micPromise);
        if (wsConnected || myGen !== sessionGenerationRef.current) {
          return;
        }
      }

      await connectViaEphemeralToken(opts, myGen, micPromise);
    },
    [
      connectViaEphemeralToken,
      connectViaLiveWebSocket,
      detectLiveWsSupport,
      startMicPipeline,
    ],
  );

  const startSession = useCallback(
    async (
      options: LiveContextEnvelope & {
        withMic?: boolean;
        initialText?: string;
        cycleStep?: number;
      } = { withMic: true },
    ) => {
      ensureOutputAudioContext();
      endSession('idle', true);
      refreshFromLiveContext();
      applyContextEnvelope(options);
      pendingTextRef.current = options.initialText ?? null;
      withMicDesiredRef.current = options.withMic ?? true;
      const requestedStep = options.cycleStep ?? cycleStepRef.current;
      setLiveError(null);
      setLiveToolStatus(null);
      setPendingAuthUrl(null);
      setLiveState('connecting');

      await connectLiveSession({
        withMic: options.withMic ?? true,
        replayText: options.initialText ?? null,
        cycleStep: requestedStep,
        contextSummary: contextSummaryRef.current,
      });
    },
    [
      applyContextEnvelope,
      connectLiveSession,
      endSession,
      ensureOutputAudioContext,
      refreshFromLiveContext,
    ],
  );

  const sendTextPrompt = useCallback(
    async (
      text: string,
      contextSummary?: string,
      memoryContext?: LiveContextEnvelope,
    ) => {
      const trimmed = text.trim();
      if (!trimmed) return;

      ensureOutputAudioContext();
      stopPlayback();
      setLiveError(null);
      interimAssistantRef.current = '';
      setInterimAssistantText('');
      onTurnMessageRef.current?.('user', trimmed);
      refreshFromLiveContext();
      applyContextEnvelope({
        ...memoryContext,
        ...(typeof contextSummary === 'string' ? { contextSummary } : {}),
      });

      const ws = wsRef.current;
      if (transportModeRef.current === 'ws' && ws && ws.readyState === WebSocket.OPEN && isConnectedRef.current) {
        awaitingTurnRef.current = true;
        receivedTurnOutputRef.current = false;
        lastPendingTextRef.current = trimmed;
        setLiveState('thinking');
        const origin =
          clientOriginRef.current ||
          (typeof window !== 'undefined' ? window.location.origin : '');
        ws.send(
          JSON.stringify({
            type: 'text',
            text: trimmed,
            contextSummary: contextSummaryRef.current,
            messages: messagesRef.current,
            sessionId: sessionIdRef.current,
            userId: userIdRef.current,
            enabledToolkits: enabledToolkitsRef.current,
            clientOrigin: origin,
            ...(memorySnapshotRef.current ? { memorySnapshot: memorySnapshotRef.current } : {}),
            ...(pueSnapshotRef.current ? { pueSnapshot: pueSnapshotRef.current } : {}),
            ...(listenSnapshotRef.current ? { listenSnapshot: listenSnapshotRef.current } : {}),
            ...(pinnedListenSessionIdRef.current !== undefined
              ? { pinnedListenSessionId: pinnedListenSessionIdRef.current }
              : {}),
          }),
        );
        return;
      }

      const activeSession = sessionRef.current;
      if (transportModeRef.current === 'token' && activeSession && isConnectedRef.current) {
        try {
          dispatchTextToTokenSession(activeSession, trimmed);
          return;
        } catch {
          // Fall through to reconnect
        }
      }

      if (isConnectingRef.current) {
        pendingTextRef.current = trimmed;
        setLiveState('thinking');
        return;
      }

      await startSession({
        withMic: isMicActiveRef.current,
        initialText: trimmed,
        contextSummary: contextSummaryRef.current,
      });
    },
    [
      applyContextEnvelope,
      dispatchTextToTokenSession,
      ensureOutputAudioContext,
      refreshFromLiveContext,
      startSession,
      stopPlayback,
    ],
  );

  const toggleMic = useCallback(async () => {
    if (!isMicActiveRef.current) {
      if ((wsRef.current || sessionRef.current) && isConnectedRef.current) {
        const ok = await startMicPipeline();
        if (ok && !isMutedRef.current) {
          setLiveState('listening');
        }
      } else {
        refreshFromLiveContext();
        await startSession({
          withMic: true,
          contextSummary: contextSummaryRef.current,
        });
      }
      return;
    }

    setIsMuted((prev) => {
      const next = !prev;
      setMicStatus(next ? 'paused' : 'listening');
      if (next) {
        setInputLevel(0);
        setLiveState('idle');
      } else {
        setLiveState('listening');
      }
      return next;
    });
  }, [refreshFromLiveContext, startMicPipeline, startSession]);

  useEffect(() => {
    return () => {
      endSession('idle');
    };
  }, [endSession]);

  const isListening = isMicActive && !isMuted && micStatus === 'listening';
  const audioLevel = Math.max(isMuted ? 0 : inputLevel, outputLevel);
  const interimText = interimUserText || interimAssistantText;

  return {
    liveState,
    micStatus,
    isConnected,
    isListening,
    isMuted,
    audioLevel,
    interimText,
    liveError,
    liveToolStatus,
    pendingAuthUrl,
    clearPendingAuthUrl,
    startSession,
    endSession,
    sendTextPrompt,
    toggleMic,
  };
}
