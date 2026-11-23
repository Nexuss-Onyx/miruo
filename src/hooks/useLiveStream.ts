import { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeRmsAmplitude,
  downsampleFloat32,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from '../../lucy-ai/src/lib/audio';
import { mapRmsToVoiceEnergy } from '../../lucy-ai/src/lib/orbMath';
import type { MicStatus } from './useVoiceListener';

export type LiveSessionState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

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

  const wsRef = useRef<WebSocket | null>(null);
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
      stopMicCapture();
      stopPlayback();
      flushUserTranscript();
      flushAssistantTranscript();

      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.onmessage = null;
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.current.close();
        wsRef.current = null;
      }

      if (!keepOutputAudio && outputAudioCtxRef.current) {
        outputAudioCtxRef.current.close().catch(() => {});
        outputAudioCtxRef.current = null;
      }

      isConnectedRef.current = false;
      setIsConnected(false);
      setIsMuted(false);
      setMicStatus(nextMicStatus);
      setLiveState('idle');
      interimUserRef.current = '';
      interimAssistantRef.current = '';
      setInterimUserText('');
      setInterimAssistantText('');
    },
    [flushAssistantTranscript, flushUserTranscript, stopMicCapture, stopPlayback],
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

        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          const base64 = float32ToPcm16Base64(resampled);
          ws.send(JSON.stringify({ type: 'audio', data: base64 }));
        }
      };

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
      const requestedStep = options.cycleStep ?? cycleStepRef.current;
      setLiveState('connecting');

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/live`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'start',
            cycleStep: requestedStep,
            contextSummary: options.contextSummary ?? '',
          }),
        );
      };

      ws.onmessage = async (event) => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(event.data as string) as Record<string, unknown>;
        } catch {
          return;
        }

        const msgType = data.type as string;
        if (msgType === 'ready') {
          isConnectedRef.current = true;
          setIsConnected(true);
          if (options.withMic) {
            const micOk = await startMicPipeline();
            if (!micOk && !pendingTextRef.current) {
              setLiveState('idle');
            }
          } else {
            setLiveState('thinking');
          }

          if (pendingTextRef.current && ws.readyState === WebSocket.OPEN) {
            const queued = pendingTextRef.current;
            pendingTextRef.current = null;
            setLiveState('thinking');
            ws.send(JSON.stringify({ type: 'text', text: queued }));
          }
        } else if (msgType === 'audio' && typeof data.data === 'string') {
          flushUserTranscript();
          playPcm24kChunk(data.data);
        } else if (msgType === 'interim_input_transcript' && typeof data.text === 'string') {
          interimUserRef.current = data.text;
          setInterimUserText(data.text);
        } else if (msgType === 'input_transcript' && typeof data.text === 'string') {
          interimUserRef.current = (interimUserRef.current + ' ' + data.text).trim();
          setInterimUserText(interimUserRef.current);
        } else if (msgType === 'output_transcript' && typeof data.text === 'string') {
          flushUserTranscript();
          interimAssistantRef.current = (interimAssistantRef.current + data.text).trimStart();
          setInterimAssistantText(interimAssistantRef.current);
        } else if (msgType === 'output_text' && typeof data.text === 'string') {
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
        } else if (msgType === 'turn_complete') {
          flushUserTranscript();
          flushAssistantTranscript();
          if (activeSourcesRef.current.size === 0) {
            setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
          }
        } else if (msgType === 'interrupted') {
          stopPlayback();
          flushAssistantTranscript();
          setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
        } else if (msgType === 'error') {
          setLiveState(isMicActiveRef.current && !isMutedRef.current ? 'listening' : 'idle');
        } else if (msgType === 'closed') {
          flushUserTranscript();
          flushAssistantTranscript();
          isConnectedRef.current = false;
          setIsConnected(false);
          setLiveState('idle');
        }
      };

      ws.onerror = () => {
        isConnectedRef.current = false;
        setIsConnected(false);
        setLiveState('idle');
      };

      ws.onclose = () => {
        isConnectedRef.current = false;
        setIsConnected(false);
        stopMicCapture();
        if (activeSourcesRef.current.size === 0) {
          setLiveState('idle');
        }
      };
    },
    [
      endSession,
      ensureOutputAudioContext,
      flushAssistantTranscript,
      flushUserTranscript,
      playPcm24kChunk,
      startMicPipeline,
      stopMicCapture,
      stopPlayback,
    ],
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

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && isConnectedRef.current) {
        setLiveState('thinking');
        ws.send(JSON.stringify({ type: 'text', text: trimmed }));
        return;
      }

      if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
        pendingTextRef.current = trimmed;
        setLiveState('thinking');
        return;
      }

      await startSession({
        withMic: isMicActiveRef.current,
        initialText: trimmed,
        contextSummary,
      });
    },
    [ensureOutputAudioContext, startSession, stopPlayback],
  );

  const toggleMic = useCallback(async () => {
    if (!isMicActiveRef.current) {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        await startMicPipeline();
      } else {
        await startSession({ withMic: true });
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
