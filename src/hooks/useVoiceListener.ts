import { useCallback, useEffect, useRef, useState } from 'react';

export type MicStatus = 'idle' | 'listening' | 'paused' | 'denied' | 'unavailable';

interface SpeechRecognitionResultItem {
  transcript: string;
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionResultItem;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResult;
  };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Failed to read recorded audio.'));
    reader.readAsDataURL(blob);
  });
}

interface UseVoiceListenerOptions {
  onCommitTranscript: (text: string) => void;
}

export function useVoiceListener({ onCommitTranscript }: UseVoiceListenerOptions) {
  const [micStatus, setMicStatus] = useState<MicStatus>('idle');
  const [audioLevel, setAudioLevel] = useState(0);
  const [interimText, setInterimText] = useState('');
  const [isTranscribing, setIsTranscribing] = useState(false);

  const onCommitRef = useRef(onCommitTranscript);
  onCommitRef.current = onCommitTranscript;

  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const activeSessionRef = useRef(false);
  const lastLevelUpdateRef = useRef(0);

  const teardownAudio = useCallback(() => {
    activeSessionRef.current = false;

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (recognitionRef.current) {
      try {
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore stop race
      }
      recognitionRef.current = null;
    }

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    if (audioContextRef.current) {
      void audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }

    setAudioLevel(0);
    setInterimText('');
  }, []);

  const stopAndTranscribeFallback = useCallback(async () => {
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (!recorder || recorder.state === 'inactive') {
      return;
    }

    const recordedBlob = await new Promise<Blob | null>((resolve) => {
      recorder.onstop = () => {
        const mimeType = recorder.mimeType || 'audio/webm';
        if (chunksRef.current.length === 0) {
          resolve(null);
          return;
        }
        resolve(new Blob(chunksRef.current, { type: mimeType }));
      };
      try {
        recorder.stop();
      } catch {
        resolve(null);
      }
    });

    chunksRef.current = [];
    if (!recordedBlob || recordedBlob.size < 1024) {
      return;
    }

    setIsTranscribing(true);
    try {
      const base64 = await blobToBase64(recordedBlob);
      const response = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mimeType: recordedBlob.type || 'audio/webm',
          data: base64,
        }),
      });
      if (response.ok) {
        const data = (await response.json()) as { text?: string };
        if (data.text && data.text.trim()) {
          onCommitRef.current(data.text.trim());
        }
      }
    } catch {
      // Non-fatal fallback failure; user can continue typing seamlessly
    } finally {
      setIsTranscribing(false);
    }
  }, []);

  const stopListening = useCallback(
    async (nextStatus: MicStatus = 'idle') => {
      await stopAndTranscribeFallback();
      teardownAudio();
      setMicStatus(nextStatus);
    },
    [stopAndTranscribeFallback, teardownAudio],
  );

  const startListening = useCallback(async () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setMicStatus('unavailable');
      return;
    }

    teardownAudio();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      activeSessionRef.current = true;
      setMicStatus('listening');

      // Real-time microphone amplitude sampler ("hear up")
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

      if (AudioCtx) {
        const ctx = new AudioCtx();
        audioContextRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        const tick = (now: number) => {
          if (!activeSessionRef.current) return;
          if (now - lastLevelUpdateRef.current >= 48) {
            analyser.getByteFrequencyData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
              sum += dataArray[i];
            }
            const avg = sum / dataArray.length;
            const normalized = Math.min(1, Math.max(0, (avg - 6) / 68));
            setAudioLevel(normalized);
            lastLevelUpdateRef.current = now;
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      }

      const SpeechCtor = getSpeechRecognitionCtor();
      if (SpeechCtor) {
        const recognition = new SpeechCtor();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = navigator.language || 'en-US';

        recognition.onresult = (event) => {
          let interim = '';
          let committed = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            const transcript = result[0]?.transcript ?? '';
            if (result.isFinal) {
              committed += `${transcript} `;
            } else {
              interim += transcript;
            }
          }
          if (committed.trim()) {
            onCommitRef.current(committed.trim());
          }
          setInterimText(interim.trim());
        };

        recognition.onerror = (event) => {
          if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
            teardownAudio();
            setMicStatus('denied');
          }
        };

        recognition.onend = () => {
          if (activeSessionRef.current) {
            try {
              recognition.start();
            } catch {
              // Ignore restart race
            }
          }
        };

        recognitionRef.current = recognition;
        try {
          recognition.start();
        } catch {
          // Speech recognition may fail silently while audio analyzer stays active
        }
      } else if (typeof MediaRecorder !== 'undefined') {
        chunksRef.current = [];
        try {
          const recorder = new MediaRecorder(stream);
          recorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              chunksRef.current.push(ev.data);
            }
          };
          recorder.start(500);
          mediaRecorderRef.current = recorder;
        } catch {
          // Non-fatal fallback
        }
      }
    } catch (err) {
      teardownAudio();
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setMicStatus('denied');
      } else {
        setMicStatus('unavailable');
      }
    }
  }, [teardownAudio]);

  const toggleListening = useCallback(async () => {
    if (micStatus === 'listening') {
      await stopListening('paused');
    } else {
      await startListening();
    }
  }, [micStatus, startListening, stopListening]);

  useEffect(() => {
    return () => {
      teardownAudio();
    };
  }, [teardownAudio]);

  return {
    micStatus,
    isListening: micStatus === 'listening',
    isTranscribing,
    audioLevel,
    interimText,
    startListening,
    stopListening,
    toggleListening,
  };
}
