/**
 * MIRUO Listen — Phase 2 (L2) Continuous Audio Acquisition Engine
 * Captures rolling technical audio segments (15–30s default) via MediaRecorder and
 * real-time 16kHz mono PCM frames via AudioWorklet (with ScriptProcessorNode fallback).
 * Flushes every completed technical segment to IndexedDB BEFORE notifying transcription.
 */

import {
  computeRmsAmplitude,
  downsampleFloat32,
  float32ToPcm16Base64,
} from '../lib/audio.js';
import {
  createListenDeterministicId,
  type AudioSegmentRecord,
} from './contracts.js';
import {
  computeAudioChecksum,
  type ListenAudioStoreAdapter,
} from './audioStore.js';

export const DEFAULT_SEGMENT_DURATION_MS = 20_000;
export const DEFAULT_PCM_BATCH_SAMPLES = 4_000; // 250ms @ 16kHz

// ---------------------------------------------------------------------------
// Drift-Free Active Duration Tracker (Pause / Resume / Segment Boundaries)
// ---------------------------------------------------------------------------

export class ActiveDurationTracker {
  private accumulatedMs = 0;
  private activeSegmentStartActiveMs = 0;
  private runningSinceWallMs: number | null = null;
  private paused = false;

  public start(nowMs: number = Date.now()): void {
    this.accumulatedMs = 0;
    this.activeSegmentStartActiveMs = 0;
    this.runningSinceWallMs = nowMs;
    this.paused = false;
  }

  public pause(nowMs: number = Date.now()): number {
    if (this.runningSinceWallMs !== null) {
      this.accumulatedMs += Math.max(0, nowMs - this.runningSinceWallMs);
      this.runningSinceWallMs = null;
    }
    this.paused = true;
    return this.accumulatedMs;
  }

  public resume(nowMs: number = Date.now()): void {
    if (!this.paused && this.runningSinceWallMs !== null) {
      return;
    }
    this.paused = false;
    this.runningSinceWallMs = nowMs;
  }

  public stop(nowMs: number = Date.now()): number {
    if (this.runningSinceWallMs !== null) {
      this.accumulatedMs += Math.max(0, nowMs - this.runningSinceWallMs);
      this.runningSinceWallMs = null;
    }
    this.paused = false;
    return this.accumulatedMs;
  }

  public getActiveDurationMs(nowMs: number = Date.now()): number {
    if (this.runningSinceWallMs === null) {
      return this.accumulatedMs;
    }
    return this.accumulatedMs + Math.max(0, nowMs - this.runningSinceWallMs);
  }

  /**
   * Closes the current technical audio segment window in active recording time
   * and advances the next segment boundary cleanly.
   */
  public commitSegmentWindow(nowMs: number = Date.now()): {
    startMs: number;
    endMs: number;
  } {
    const endMs = Math.max(this.activeSegmentStartActiveMs, this.getActiveDurationMs(nowMs));
    const startMs = this.activeSegmentStartActiveMs;
    this.activeSegmentStartActiveMs = endMs;
    return { startMs, endMs };
  }

  public isRunning(): boolean {
    return this.runningSinceWallMs !== null;
  }

  public isPaused(): boolean {
    return this.paused;
  }
}

// ---------------------------------------------------------------------------
// Bounded 16kHz PCM Frame Batcher (Never Holds Full Session Audio in RAM)
// ---------------------------------------------------------------------------

export class PcmFrameBatcher {
  private buffer: number[] = [];
  private readonly batchSamples: number;

  constructor(batchSamples: number = DEFAULT_PCM_BATCH_SAMPLES) {
    this.batchSamples = Math.max(512, Math.trunc(batchSamples));
  }

  public push(samples16k: Float32Array): string[] {
    const frames: string[] = [];
    for (let i = 0; i < samples16k.length; i++) {
      this.buffer.push(samples16k[i]);
      if (this.buffer.length >= this.batchSamples) {
        const chunk = new Float32Array(this.buffer.splice(0, this.batchSamples));
        frames.push(float32ToPcm16Base64(chunk));
      }
    }
    return frames;
  }

  public flush(): string | null {
    if (this.buffer.length === 0) return null;
    const chunk = new Float32Array(this.buffer.splice(0, this.buffer.length));
    return float32ToPcm16Base64(chunk);
  }

  public clear(): void {
    this.buffer = [];
  }
}

// ---------------------------------------------------------------------------
// Browser MediaRecorder + AudioWorklet Acquisition Engine
// ---------------------------------------------------------------------------

export function selectSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // Ignore probe error
    }
  }
  return 'audio/webm';
}

const LISTEN_WORKLET_CODE = `
class MiruoListenPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}
registerProcessor('miruo-listen-pcm-processor', MiruoListenPcmProcessor);
`;

export interface ListenCaptureCallbacks {
  onSegmentPersisted?: (segment: AudioSegmentRecord) => void | Promise<void>;
  onPcmFrame?: (base64Pcm16: string, activeMs: number) => void;
  onAudioLevel?: (level: number) => void;
  onAudioFrequencies?: (bands: number[]) => void;
  onError?: (error: Error) => void;
}

export interface ListenCaptureOptions {
  sessionId: string;
  userId: string;
  audioStore: ListenAudioStoreAdapter;
  segmentDurationMs?: number;
  initialSegmentIndex?: number;
  callbacks?: ListenCaptureCallbacks;
}

export class ListenAudioCaptureEngine {
  private readonly sessionId: string;
  private readonly userId: string;
  private readonly audioStore: ListenAudioStoreAdapter;
  private readonly segmentDurationMs: number;
  private readonly callbacks: ListenCaptureCallbacks;
  private readonly durationTracker = new ActiveDurationTracker();
  private readonly pcmBatcher = new PcmFrameBatcher();

  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyserNode: AnalyserNode | null = null;
  private freqBuffer: Uint8Array<ArrayBuffer> | null = null;
  private freqTimer: ReturnType<typeof setInterval> | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private workletUrl: string | null = null;
  private recorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private rollTimer: ReturnType<typeof setInterval> | null = null;
  private segmentIndex: number;
  private mimeType: string = 'audio/webm';
  private persistChain: Promise<void> = Promise.resolve();
  private active = false;
  private rolling = false;
  private muted = false;
  private lastLevelEmitMs = 0;

  constructor(options: ListenCaptureOptions) {
    this.sessionId = options.sessionId;
    this.userId = options.userId;
    this.audioStore = options.audioStore;
    this.segmentDurationMs = Math.max(3_000, options.segmentDurationMs ?? DEFAULT_SEGMENT_DURATION_MS);
    this.segmentIndex = Math.max(0, options.initialSegmentIndex ?? 0);
    this.callbacks = options.callbacks ?? {};
  }

  public async start(): Promise<void> {
    if (this.active) return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      throw new Error('Microphone capture is unavailable in this browser.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.stream = stream;
    this.mimeType = selectSupportedAudioMimeType();
    this.active = true;
    this.durationTracker.start();

    await this.setupPcmStreaming(stream);
    this.startSegmentRecorder(stream);

    this.rollTimer = setInterval(() => {
      if (this.active && !this.durationTracker.isPaused()) {
        void this.rollCurrentSegment();
      }
    }, this.segmentDurationMs);
  }

  public async pause(): Promise<number> {
    if (!this.active || this.durationTracker.isPaused()) {
      return this.durationTracker.getActiveDurationMs();
    }
    await this.rollCurrentSegment(true);
    const activeMs = this.durationTracker.pause();
    const trailing = this.pcmBatcher.flush();
    if (trailing) {
      this.callbacks.onPcmFrame?.(trailing, activeMs);
    }
    this.callbacks.onAudioLevel?.(0);
    this.callbacks.onAudioFrequencies?.([0, 0, 0, 0, 0]);
    return activeMs;
  }

  public async resume(): Promise<void> {
    if (!this.active || !this.durationTracker.isPaused() || !this.stream) {
      return;
    }
    if (this.audioContext && this.audioContext.state === 'suspended') {
      await this.audioContext.resume().catch(() => {});
    }
    for (const track of this.stream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
    this.durationTracker.resume();
    this.startSegmentRecorder(this.stream);
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    if (muted) {
      this.callbacks.onAudioLevel?.(0);
      this.callbacks.onAudioFrequencies?.([0, 0, 0, 0, 0]);
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public async flushEmergency(): Promise<void> {
    if (!this.active) return;
    await this.rollCurrentSegment(this.durationTracker.isPaused());
    await this.persistChain;
  }

  public async stop(): Promise<{ activeDurationMs: number; segmentCount: number }> {
    if (!this.active) {
      return {
        activeDurationMs: this.durationTracker.getActiveDurationMs(),
        segmentCount: this.segmentIndex,
      };
    }

    if (this.rollTimer !== null) {
      clearInterval(this.rollTimer);
      this.rollTimer = null;
    }

    await this.rollCurrentSegment(true);
    this.active = false;
    const activeDurationMs = this.durationTracker.stop();

    const trailing = this.pcmBatcher.flush();
    if (trailing) {
      this.callbacks.onPcmFrame?.(trailing, activeDurationMs);
    }

    await this.persistChain;
    this.teardownMedia();

    return {
      activeDurationMs,
      segmentCount: this.segmentIndex,
    };
  }

  public getActiveDurationMs(): number {
    return this.durationTracker.getActiveDurationMs();
  }

  public getCommittedSegmentCount(): number {
    return this.segmentIndex;
  }

  private async setupPcmStreaming(stream: MediaStream): Promise<void> {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    this.audioContext = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const source = ctx.createMediaStreamSource(stream);
    const muteGain = ctx.createGain();
    muteGain.gain.value = 0;

    if (typeof ctx.createAnalyser === 'function' && this.callbacks.onAudioFrequencies) {
      try {
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.62;
        source.connect(analyser);
        this.analyserNode = analyser;
        const buf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        this.freqBuffer = buf;

        const bandsHz: ReadonlyArray<readonly [number, number]> = [
          [85, 260],
          [260, 550],
          [550, 1200],
          [1200, 2400],
          [2400, 4500],
        ];
        const sampleRate = ctx.sampleRate || 48_000;
        const binCount = analyser.frequencyBinCount;

        this.freqTimer = setInterval(() => {
          if (!this.active || this.durationTracker.isPaused() || this.muted || !this.analyserNode) {
            return;
          }
          this.analyserNode.getByteFrequencyData(buf);
          const result: number[] = bandsHz.map(([lowHz, highHz]) => {
            const startBin = Math.max(0, Math.floor((lowHz * analyser.fftSize) / sampleRate));
            const endBin = Math.min(
              binCount - 1,
              Math.max(startBin, Math.ceil((highHz * analyser.fftSize) / sampleRate)),
            );
            let sum = 0;
            let count = 0;
            for (let b = startBin; b <= endBin; b++) {
              sum += buf[b];
              count += 1;
            }
            const avg = count > 0 ? sum / count / 255 : 0;
            if (avg < 0.03) return 0;
            return Math.min(1, Math.pow(avg * 1.75, 0.78));
          });
          this.callbacks.onAudioFrequencies?.(result);
        }, 45);
      } catch {
        // Fallback silently if AnalyserNode unsupported
      }
    }

    const handleFloatSamples = (rawSamples: Float32Array) => {
      if (!this.active || this.durationTracker.isPaused() || this.muted) return;
      const rms = computeRmsAmplitude(rawSamples);
      const now = Date.now();
      if (now - this.lastLevelEmitMs >= 50) {
        this.lastLevelEmitMs = now;
        this.callbacks.onAudioLevel?.(Math.min(1, rms * 3.5));
      }
      const downsampled = downsampleFloat32(rawSamples, ctx.sampleRate, 16_000);
      const frames = this.pcmBatcher.push(downsampled);
      const activeMs = this.durationTracker.getActiveDurationMs();
      for (const frame of frames) {
        this.callbacks.onPcmFrame?.(frame, activeMs);
      }
    };

    if (ctx.audioWorklet && typeof URL.createObjectURL === 'function') {
      try {
        const blob = new Blob([LISTEN_WORKLET_CODE], { type: 'application/javascript' });
        this.workletUrl = URL.createObjectURL(blob);
        await ctx.audioWorklet.addModule(this.workletUrl);
        const worklet = new AudioWorkletNode(ctx, 'miruo-listen-pcm-processor');
        worklet.port.onmessage = (event) => {
          if (event.data instanceof Float32Array) {
            handleFloatSamples(event.data);
          }
        };
        source.connect(worklet);
        worklet.connect(muteGain);
        muteGain.connect(ctx.destination);
        this.workletNode = worklet;
        return;
      } catch {
        // Fall through cleanly to ScriptProcessorNode fallback
      }
    }

    if (typeof ctx.createScriptProcessor === 'function') {
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        handleFloatSamples(new Float32Array(channel));
      };
      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(ctx.destination);
      this.scriptNode = processor;
    }
  }

  private startSegmentRecorder(stream: MediaStream): void {
    if (typeof MediaRecorder === 'undefined') return;
    this.recordedChunks = [];
    const recorder = new MediaRecorder(stream, { mimeType: this.mimeType });
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.recordedChunks.push(ev.data);
      }
    };
    recorder.start(1000);
    this.recorder = recorder;
  }

  private async rollCurrentSegment(stopWithoutRestart = false): Promise<void> {
    if (this.rolling) return;
    this.rolling = true;

    try {
      const currentRecorder = this.recorder;
      this.recorder = null;

      if (!currentRecorder || currentRecorder.state === 'inactive') {
        return;
      }

      const blob = await new Promise<Blob | null>((resolve) => {
        currentRecorder.onstop = () => {
          if (this.recordedChunks.length === 0) {
            resolve(null);
            return;
          }
          const combined = new Blob(this.recordedChunks, {
            type: currentRecorder.mimeType || this.mimeType,
          });
          this.recordedChunks = [];
          resolve(combined);
        };
        try {
          currentRecorder.stop();
        } catch {
          resolve(null);
        }
      });

      if (!stopWithoutRestart && this.active && !this.durationTracker.isPaused() && this.stream) {
        this.startSegmentRecorder(this.stream);
      }

      if (!blob || blob.size === 0) {
        return;
      }

      const { startMs, endMs } = this.durationTracker.commitSegmentWindow();
      const index = this.segmentIndex;
      this.segmentIndex += 1;

      // Persist technical segment immediately to IndexedDB BEFORE notifying transcription
      this.persistChain = this.persistChain
        .then(async () => {
          const buffer = await blob.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          const segId = createListenDeterministicId(
            'segment',
            `${this.sessionId}:${index}:${startMs}`,
          );
          const record: AudioSegmentRecord = {
            segId,
            sessionId: this.sessionId,
            index,
            startMs,
            endMs,
            mimeType: blob.type || this.mimeType,
            byteLength: bytes.byteLength,
            checksum: computeAudioChecksum(bytes),
            storageKey: '',
            transcriptionStatus: 'pending',
            retryCount: 0,
            createdAt: new Date().toISOString(),
          };

          const persisted = await this.audioStore.putSegmentAudio(record, bytes, this.userId);
          await this.callbacks.onSegmentPersisted?.(persisted);
        })
        .catch((err) => {
          this.callbacks.onError?.(
            err instanceof Error ? err : new Error('Failed to persist Listen audio segment.'),
          );
        });

      await this.persistChain;
    } finally {
      this.rolling = false;
    }
  }

  private teardownMedia(): void {
    if (this.freqTimer !== null) {
      clearInterval(this.freqTimer);
      this.freqTimer = null;
    }

    if (this.analyserNode) {
      try {
        this.analyserNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.analyserNode = null;
    }
    this.freqBuffer = null;

    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.workletNode = null;
    }

    if (this.scriptNode) {
      try {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.scriptNode = null;
    }

    if (this.workletUrl && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(this.workletUrl);
      } catch {
        // Ignore revoke error
      }
      this.workletUrl = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }

    this.muted = false;
    this.pcmBatcher.clear();
    this.callbacks.onAudioLevel?.(0);
    this.callbacks.onAudioFrequencies?.([0, 0, 0, 0, 0]);
  }
}
