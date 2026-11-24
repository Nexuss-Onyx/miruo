import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GoogleGenAI,
  InteractionStatus,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  computeRmsAmplitude,
  downsampleFloat32,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from '../../lucy-ai/src/lib/audio';
import { mapRmsToVoiceEnergy } from '../../lucy-ai/src/lib/orbMath';
import { FRONTIER_TIER_MODELS } from '../../lucy-ai/src/lib/rateRouter';
import type { MicStatus } from './useVoiceListener';

export type LiveSessionState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

interface LiveTokenPayload {
  token: string;
  model: string;
  tierId: string;
  apiVersion: 'v1alpha';
  expiresAt: string;
}

interface UseLiveStreamOptions {
  onTurnMessage?: (role: 'user' | 'assistant', content: string) => void;
}

export function useLiveStream({ onTurnMessage }: UseLiveStreamOptions = {}) {
  const [liveState, setLiveState] = useState<LiveSessionState>('idle');
  const [micStatus, setMicStatus] = useState<MicStatus>('idle');
  const [isConnected, setIsConnected] = useState(false);
  const [isMicActive, setIsMicActive] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);
  const [interimUserText, setInterimUserText] = useState('');
  const [interimAssistantText, setInterimAssistantText] = useState('');

  const onTurnMessageRef = useRef(onTurnMessage);
  onTurnMessageRef.current = onTurnMessage;

  const sessionRef = useRef<Session | null>(null);
  const sessionGenerationRef = useRef<number>(0);
  const isClosingRef = useRef<boolean>(false);
  const isConnectingRef = useRef<boolean>(false);
  const awaitingTurnRef = useRef<boolean>(false);
  const receivedTurnOutputRef = useRef<boolean>(false);
  const lastPendingTextRef = useRef<string | null>(null);
  const contextSummaryRef = useRef<string>('');
  const failedTierIdsRef = useRef<Set<string>>(new Set());
  const failoverInProgressRef = useRef<boolean>(false);
  const failoverCountRef = useRef<number>(0);
  const withMicDesiredRef = useRef<boolean>(true);

  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMutedRef = useRef<boolean>(false);
  const isMicActiveRef = useRef<boolean>(false);
  const isConnectedRef = useRef<boolean>(false);
  const interimUserRef = useRef<string>('');
  const interimAssistantRef = useRef<string>('');
  const pendingTextRef = useRef<string | null>(null);
  const cycleStepRef = useRef<number>(0);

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
        outputAudioCtxRef.current = new AudioContext({ sampleRate: 24000 });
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
      onTurnMessageRef.current?.('assistant', finalAssistant);
      interimAssistantRef.current = '';
      setInterimAssistantText('');
    }
  }, []);

  const closeLiveSessionOnly = useCallback(() => {
    sessionGenerationRef.current += 1;
    const existing = sessionRef.current;
    sessionRef.current = null;
    isConnectedRef.current = false;
    setIsConnected(false);
    if (existing) {
      isClosingRef.current = true;
      try {
        existing.close();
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
      isConnectingRef.current = false;
      failoverInProgressRef.current = false;
      failoverCountRef.current = 0;
      failedTierIdsRef.current.clear();

      stopMicCapture();
      stopPlayback();
      flushUserTranscript();
      flushAssistantTranscript();
      closeLiveSessionOnly();

      if (!keepOutputAudio && outputAudioCtxRef.current) {
        outputAudioCtxRef.current.close().catch(() => {});
        outputAudioCtxRef.current = null;
      }

      setIsMuted(false);
      setMicStatus(nextMicStatus);
      setLiveState('idle');
      interimUserRef.current = '';
      interimAssistantRef.current = '';
      setInterimUserText('');
      setInterimAssistantText('');
    },
    [closeLiveSessionOnly, flushAssistantTranscript, flushUserTranscript, stopMicCapture, stopPlayback],
  );

  const startMicPipeline = useCallback(async () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setMicStatus('unavailable');
      return false;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;
      const inputCtx = new AudioContext({ sampleRate: 16000 });
      inputAudioCtxRef.current = inputCtx;
      if (inputCtx.state === 'suspended') {
        await inputCtx.resume();
      }

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.onaudioprocess = (event) => {
        if (isMutedRef.current) {
          setInputLevel(0);
          return;
        }
        const raw = event.inputBuffer.getChannelData(0);
        const resampled = downsampleFloat32(raw, inputCtx.sampleRate, 16000);
        const rms = computeRmsAmplitude(resampled);
        setInputLevel(mapRmsToVoiceEnergy(rms));

        const session = sessionRef.current;
        if (session && isConnectedRef.current && !isClosingRef.current) {
          const base64 = float32ToPcm16Base64(resampled);
          try {
            session.sendRealtimeInput({
              audio: {
                data: base64,
                mimeType: 'audio/pcm;rate=16000',
              },
            });
          } catch {
            // Ignore transient send errors when session closes
          }
        }
      };

      isMicActiveRef.current = true;
      setIsMicActive(true);
      setIsMuted(false);
      setMicStatus('listening');
      setLiveState('listening');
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

  const dispatchTextToSession = useCallback((session: Session, text: string) => {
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

  const connectLiveSession = useCallback(
    async (opts: {
      withMic: boolean;
      replayText: string | null;
      cycleStep: number;
      contextSummary: string;
    }) => {
      const myGen = ++sessionGenerationRef.current;
      isConnectingRef.current = true;

      for (let attempt = 0; attempt < FRONTIER_TIER_MODELS.length; attempt++) {
        if (myGen !== sessionGenerationRef.current) {
          return;
        }

        let tokenData: LiveTokenPayload;
        try {
          const res = await fetch('/api/live-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cycleStep: attempt === 0 ? opts.cycleStep : 0,
              contextSummary: opts.contextSummary,
              excludeIds: Array.from(failedTierIdsRef.current),
            }),
          });
          if (!res.ok) {
            throw new Error(`Token request failed (${res.status})`);
          }
          tokenData = (await res.json()) as LiveTokenPayload;
        } catch {
          if (myGen === sessionGenerationRef.current) {
            isConnectingRef.current = false;
            isConnectedRef.current = false;
            setIsConnected(false);
            setLiveState('idle');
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
            failoverCountRef.current >= FRONTIER_TIER_MODELS.length - 1
          ) {
            return false;
          }
          failoverInProgressRef.current = true;
          failoverCountRef.current += 1;
          failedTierIdsRef.current.add(tokenData.tierId);
          const textToReplay = lastPendingTextRef.current ?? pendingTextRef.current;
          closeLiveSessionOnly();
          try {
            await connectLiveSession({
              withMic: isMicActiveRef.current || withMicDesiredRef.current,
              replayText: textToReplay,
              cycleStep: 0,
              contextSummary: contextSummaryRef.current,
            });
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

          const session = await ai.live.connect({
            model: tokenData.model,
            config: {},
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                const content = message.serverContent;
                if (!content) return;

                if (content.interrupted) {
                  stopPlayback();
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
              onerror: () => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                if (awaitingTurnRef.current && !receivedTurnOutputRef.current) {
                  void attemptSilentFailover();
                  return;
                }
                isConnectingRef.current = false;
                isConnectedRef.current = false;
                setIsConnected(false);
                setLiveState('idle');
              },
              onclose: () => {
                if (isClosingRef.current || myGen !== sessionGenerationRef.current) return;
                if (awaitingTurnRef.current && !receivedTurnOutputRef.current) {
                  void attemptSilentFailover();
                  return;
                }
                flushUserTranscript();
                flushAssistantTranscript();
                sessionRef.current = null;
                isConnectingRef.current = false;
                isConnectedRef.current = false;
                setIsConnected(false);
                stopMicCapture();
                if (activeSourcesRef.current.size === 0) {
                  setLiveState('idle');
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
          isConnectingRef.current = false;
          isConnectedRef.current = true;
          setIsConnected(true);

          const queued = opts.replayText ?? pendingTextRef.current;
          pendingTextRef.current = null;

          if (opts.withMic && !isMicActiveRef.current) {
            const micOk = await startMicPipeline();
            if (!micOk && !queued) {
              setLiveState('idle');
            }
          } else if (!queued) {
            setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
          }

          if (queued) {
            dispatchTextToSession(session, queued);
          }
          return;
        } catch {
          failedTierIdsRef.current.add(tokenData.tierId);
        }
      }

      if (myGen === sessionGenerationRef.current) {
        isConnectingRef.current = false;
        isConnectedRef.current = false;
        setIsConnected(false);
        setLiveState('idle');
      }
    },
    [
      closeLiveSessionOnly,
      dispatchTextToSession,
      flushAssistantTranscript,
      flushUserTranscript,
      playPcm24kChunk,
      startMicPipeline,
      stopMicCapture,
      stopPlayback,
    ],
  );

  const startSession = useCallback(
    async (
      options: {
        withMic?: boolean;
        initialText?: string;
        cycleStep?: number;
        contextSummary?: string;
      } = { withMic: true },
    ) => {
      ensureOutputAudioContext();
      endSession('idle', true);
      pendingTextRef.current = options.initialText ?? null;
      withMicDesiredRef.current = options.withMic ?? true;
      contextSummaryRef.current = options.contextSummary ?? '';
      const requestedStep = options.cycleStep ?? cycleStepRef.current;
      setLiveState('connecting');

      await connectLiveSession({
        withMic: options.withMic ?? true,
        replayText: options.initialText ?? null,
        cycleStep: requestedStep,
        contextSummary: options.contextSummary ?? '',
      });
    },
    [connectLiveSession, endSession, ensureOutputAudioContext],
  );

  const sendTextPrompt = useCallback(
    async (text: string, contextSummary?: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;

      ensureOutputAudioContext();
      stopPlayback();
      interimAssistantRef.current = '';
      setInterimAssistantText('');
      onTurnMessageRef.current?.('user', trimmed);
      if (typeof contextSummary === 'string') {
        contextSummaryRef.current = contextSummary;
      }

      const activeSession = sessionRef.current;
      if (activeSession && isConnectedRef.current) {
        try {
          dispatchTextToSession(activeSession, trimmed);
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
    [dispatchTextToSession, ensureOutputAudioContext, startSession, stopPlayback],
  );

  const toggleMic = useCallback(async () => {
    if (!isMicActiveRef.current) {
      if (sessionRef.current && isConnectedRef.current) {
        await startMicPipeline();
      } else {
        await startSession({ withMic: true, contextSummary: contextSummaryRef.current });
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
  }, [startMicPipeline, startSession]);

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
    audioLevel,
    interimText,
    startSession,
    endSession,
    sendTextPrompt,
    toggleMic,
  };
}
