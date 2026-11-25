/**
 * MIRUO Listen — Phase 3 (L3) Incremental Segment Retry & Reconciliation Queue
 * Browser-safe orchestrator that:
 *   - Retries failed/missed technical audio segments cleanly via `gemini-3.5-transcribe-live`
 *   - Honors the 20K TPM budget & live capture priority headroom
 *   - Reconciles passages idempotently without duplicating text or shifting timestamps
 *   - Decodes persisted WAV / WebM / MP4 / OGG segments into 16kHz PCM16 streams on demand
 */

import {
  bytesToBase64,
  downsampleFloat32,
  float32ToPcm16Bytes,
} from '../lib/audio.js';
import { type ListenAudioStoreAdapter } from './audioStore.js';
import {
  createListenDeterministicId,
  deriveListenSessionStatus,
  LISTEN_TRANSCRIPTION_MODEL,
  type AudioSegmentRecord,
  type ListenSession,
  type TranscriptPassage,
} from './contracts.js';
import {
  type ListenPendingJob,
  type ListenSessionStoreAdapter,
} from './sessionStore.js';
import {
  assertAllowedListenTranscriptionModel,
  estimateEncodedAudioSegmentTokens,
  type ListenTranscriptionTpmPacer,
} from './transcriptionRouter.js';

export interface SegmentTranscribeTransportInput {
  userId: string;
  sessionId: string;
  segment: AudioSegmentRecord;
  pcm16Base64: string;
  mimeType: string;
  languageCodes?: string[];
}

export interface SegmentTranscribeTransportResult {
  model: string;
  passages: TranscriptPassage[];
}

export type SegmentTranscribeTransport = (
  input: SegmentTranscribeTransportInput,
) => Promise<SegmentTranscribeTransportResult>;

export interface ListenPipelineQueueOptions {
  userId: string;
  sessionId: string;
  audioStore: ListenAudioStoreAdapter;
  sessionStore: ListenSessionStoreAdapter;
  tpmPacer: ListenTranscriptionTpmPacer;
  transport: SegmentTranscribeTransport;
  maxRetries?: number;
  baseBackoffMs?: number;
  decodeAudio?: (bytes: Uint8Array, mimeType: string) => Promise<{ pcm16Base64: string; mimeType: string }>;
  onPassagesReconciled?: (passages: TranscriptPassage[]) => void;
  onSessionUpdated?: (session: ListenSession) => void;
}

export interface ProcessNextResult {
  status: 'processed' | 'idle' | 'throttled' | 'failed' | 'skipped_covered';
  segId?: string;
  waitMs?: number;
  passagesAdded?: number;
  error?: string;
}

// ---------------------------------------------------------------------------
// Pure TypeScript WAV RIFF Parser & Browser AudioDecoder -> 16kHz Mono PCM16
// ---------------------------------------------------------------------------

/**
 * Extracts raw 16kHz mono PCM-16 bytes from a standard RIFF WAVE file in pure TypeScript
 * (supports 8k/16k/24k/44.1k/48kHz 16-bit PCM mono/stereo WAV without DOM APIs).
 */
export function tryExtractPcm16FromWavBytes(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Check "RIFF" and "WAVE"
  if (
    view.getUint32(0, false) !== 0x52494646 ||
    view.getUint32(8, false) !== 0x57415645
  ) {
    return null;
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 1;
  let sampleRate = 16_000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 0x666d7420 && chunkSize >= 16 && bodyStart + 16 <= bytes.byteLength) {
      // "fmt "
      audioFormat = view.getUint16(bodyStart, true);
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === 0x64617461) {
      // "data"
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, bytes.byteLength - bodyStart);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || dataSize <= 0 || audioFormat !== 1 || bitsPerSample !== 16) {
    return null;
  }

  const frameBytes = channels * 2;
  const frameCount = Math.floor(dataSize / frameBytes);
  const monoFloat = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const sample = view.getInt16(dataStart + i * frameBytes + ch * 2, true);
      sum += sample < 0 ? sample / 0x8000 : sample / 0x7fff;
    }
    monoFloat[i] = sum / channels;
  }

  const resampled = downsampleFloat32(monoFloat, sampleRate, 16_000);
  return float32ToPcm16Bytes(resampled);
}

/**
 * Decodes an `AudioSegmentRecord` binary payload into `audio/pcm;rate=16000` base64.
 * Runs cleanly on WAV/PCM in pure TS and uses `AudioContext.decodeAudioData` in browsers
 * for compressed containers (WebM/Opus, MP4/AAC, OGG).
 */
export async function decodeAudioBytesToPcm16Base64(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ pcm16Base64: string; mimeType: string }> {
  const lowerMime = mimeType.trim().toLowerCase();

  if (lowerMime.startsWith('audio/pcm')) {
    return {
      pcm16Base64: bytesToBase64(bytes),
      mimeType: 'audio/pcm;rate=16000',
    };
  }

  if (lowerMime.includes('wav')) {
    const wavPcm = tryExtractPcm16FromWavBytes(bytes);
    if (wavPcm) {
      return {
        pcm16Base64: bytesToBase64(wavPcm),
        mimeType: 'audio/pcm;rate=16000',
      };
    }
  }

  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    throw new Error(
      `Cannot decode compressed segment (${mimeType}) into 16kHz PCM without browser AudioContext.`,
    );
  }

  const ctx = new AudioCtx();
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const audioBuffer = await ctx.decodeAudioData(copy.buffer);
    const length = audioBuffer.length;
    const numChannels = Math.max(1, audioBuffer.numberOfChannels);
    const mono = new Float32Array(length);

    for (let ch = 0; ch < numChannels; ch++) {
      const chData = audioBuffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        mono[i] += chData[i] / numChannels;
      }
    }

    const downsampled = downsampleFloat32(mono, audioBuffer.sampleRate, 16_000);
    const pcmBytes = float32ToPcm16Bytes(downsampled);
    return {
      pcm16Base64: bytesToBase64(pcmBytes),
      mimeType: 'audio/pcm;rate=16000',
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Passage Reconciliation (No Duplicates, No Timestamp Drift)
// ---------------------------------------------------------------------------

function normalizePassageFingerprint(text: string): string {
  return text.trim().toLowerCase().replace(/[^a-z0-9\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ');
}

export function reconcileSegmentPassages(
  existingPassages: readonly TranscriptPassage[],
  incomingPassages: readonly TranscriptPassage[],
  segment: AudioSegmentRecord,
): { merged: TranscriptPassage[]; replacedUncertainCount: number; skippedDuplicates: number } {
  const result = [...existingPassages];
  let replacedUncertainCount = 0;
  let skippedDuplicates = 0;

  for (const incoming of incomingPassages) {
    // 1. Exact ID upsert — preserves user edits if user already corrected this passage
    const sameIdIdx = result.findIndex((p) => p.passageId === incoming.passageId);
    if (sameIdIdx >= 0) {
      if (result[sameIdIdx].userEdited) {
        skippedDuplicates += 1;
        continue;
      }
      result[sameIdIdx] = incoming;
      continue;
    }

    // 2. Same segment or overlapping [startMs, endMs] window check
    const incomingNorm = normalizePassageFingerprint(incoming.text);
    const overlapIdx = result.findIndex((existing) => {
      if (existing.segmentId === segment.segId) {
        const overlapsTime =
          Math.min(existing.endMs, incoming.endMs) > Math.max(existing.startMs, incoming.startMs) - 350;
        if (overlapsTime && normalizePassageFingerprint(existing.text) === incomingNorm) {
          return true;
        }
        if (overlapsTime && existing.confidence === 'uncertain' && incoming.confidence !== 'uncertain') {
          return true;
        }
      } else {
        const strictOverlap =
          Math.min(existing.endMs, incoming.endMs) - Math.max(existing.startMs, incoming.startMs) >= 400;
        if (strictOverlap && normalizePassageFingerprint(existing.text) === incomingNorm) {
          return true;
        }
      }
      return false;
    });

    if (overlapIdx >= 0) {
      const existing = result[overlapIdx];
      if (!existing.userEdited && existing.confidence === 'uncertain' && incoming.confidence !== 'uncertain') {
        // Upgrade uncertain live region with reconciled higher-confidence backfill, keeping timeline continuity
        result[overlapIdx] = {
          ...incoming,
          passageId: existing.passageId,
          startMs: existing.startMs,
          endMs: Math.max(existing.endMs, incoming.endMs),
        };
        replacedUncertainCount += 1;
      } else {
        skippedDuplicates += 1;
      }
      continue;
    }

    result.push(incoming);
  }

  result.sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));
  return { merged: result, replacedUncertainCount, skippedDuplicates };
}

// ---------------------------------------------------------------------------
// Incremental Retry & Reconciliation Queue
// ---------------------------------------------------------------------------

export class ListenTranscriptionPipelineQueue {
  private readonly userId: string;
  private readonly sessionId: string;
  private readonly audioStore: ListenAudioStoreAdapter;
  private readonly sessionStore: ListenSessionStoreAdapter;
  private readonly tpmPacer: ListenTranscriptionTpmPacer;
  private readonly transport: SegmentTranscribeTransport;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly decodeAudio: (
    bytes: Uint8Array,
    mimeType: string,
  ) => Promise<{ pcm16Base64: string; mimeType: string }>;
  private readonly onPassagesReconciled?: (passages: TranscriptPassage[]) => void;
  private readonly onSessionUpdated?: (session: ListenSession) => void;
  private readonly retryAfterBySegId = new Map<string, number>();

  constructor(options: ListenPipelineQueueOptions) {
    this.userId = options.userId;
    this.sessionId = options.sessionId;
    this.audioStore = options.audioStore;
    this.sessionStore = options.sessionStore;
    this.tpmPacer = options.tpmPacer;
    this.transport = options.transport;
    this.maxRetries = Math.max(1, options.maxRetries ?? 4);
    this.baseBackoffMs = Math.max(200, options.baseBackoffMs ?? 1_500);
    this.decodeAudio = options.decodeAudio ?? decodeAudioBytesToPcm16Base64;
    this.onPassagesReconciled = options.onPassagesReconciled;
    this.onSessionUpdated = options.onSessionUpdated;
  }

  /**
   * Marks a persisted segment as already cleanly transcribed by live streaming
   * so backfill queue will skip redundant API calls unless uncertain gaps exist.
   */
  public async markSegmentCoveredByLive(
    segId: string,
    passagesForSegment: readonly TranscriptPassage[],
  ): Promise<void> {
    const segment = await this.audioStore.getSegmentRecord(segId);
    if (!segment || segment.sessionId !== this.sessionId) return;

    const hasUncertain = passagesForSegment.some((p) => p.confidence === 'uncertain');
    const nextStatus = passagesForSegment.length > 0 && !hasUncertain ? 'completed' : 'pending';
    await this.audioStore.updateSegmentTranscriptionStatus(segId, nextStatus, segment.retryCount);

    const jobId = createListenDeterministicId('segment', `job:${this.sessionId}:${segId}`);
    const nowIso = new Date().toISOString();
    await this.sessionStore.upsertPendingJob({
      jobId,
      sessionId: this.sessionId,
      userId: this.userId,
      kind: 'transcribe_segment',
      targetId: segId,
      status: nextStatus,
      attempts: segment.retryCount,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  public async enqueueSegmentIfNeeded(segId: string, nowIso: string = new Date().toISOString()): Promise<ListenPendingJob> {
    const jobId = createListenDeterministicId('segment', `job:${this.sessionId}:${segId}`);
    const jobs = await this.sessionStore.listPendingJobs(this.sessionId);
    const existing = jobs.find((j) => j.jobId === jobId);
    if (existing && (existing.status === 'pending' || existing.status === 'running' || existing.status === 'completed')) {
      return existing;
    }

    const segment = await this.audioStore.getSegmentRecord(segId);
    const nextJob: ListenPendingJob = {
      jobId,
      sessionId: this.sessionId,
      userId: this.userId,
      kind: 'transcribe_segment',
      targetId: segId,
      status: 'pending',
      attempts: existing?.attempts ?? segment?.retryCount ?? 0,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    await this.sessionStore.upsertPendingJob(nextJob);
    return nextJob;
  }

  /**
   * Processes one eligible pending/failed segment backfill job strictly within
   * the `20,000 TPM` ceiling and exclusively through `gemini-3.5-transcribe-live`.
   */
  public async processNext(nowMs: number = Date.now()): Promise<ProcessNextResult> {
    const segments = await this.audioStore.listSessionSegments(this.sessionId);
    const existingPassages = await this.sessionStore.listPassages(this.sessionId);
    const jobs = await this.sessionStore.listPendingJobs(this.sessionId);
    const jobBySegId = new Map(
      jobs
        .filter((j) => j.kind === 'transcribe_segment')
        .map((j) => [j.targetId, j]),
    );

    const candidate = segments.find((seg) => {
      if (seg.transcriptionStatus === 'completed') return false;
      const retryFloor = this.retryAfterBySegId.get(seg.segId) ?? 0;
      if (nowMs < retryFloor) return false;
      const job = jobBySegId.get(seg.segId);
      const attempts = job?.attempts ?? seg.retryCount;
      return attempts < this.maxRetries;
    });

    if (!candidate) {
      return { status: 'idle' };
    }

    // Check if existing non-uncertain passages already cover the full segment cleanly
    const coveringPassages = existingPassages.filter(
      (p) =>
        p.segmentId === candidate.segId ||
        (p.startMs >= candidate.startMs && p.endMs <= candidate.endMs + 250),
    );
    if (
      coveringPassages.length > 0 &&
      coveringPassages.every((p) => p.confidence !== 'uncertain')
    ) {
      await this.markSegmentCoveredByLive(candidate.segId, coveringPassages);
      await this.syncSessionTaskCounts(nowMs);
      return { status: 'skipped_covered', segId: candidate.segId, passagesAdded: 0 };
    }

    const durationMs = Math.max(1_000, candidate.endMs - candidate.startMs);
    const estimatedTokens = estimateEncodedAudioSegmentTokens(candidate.byteLength, durationMs);
    const budget = this.tpmPacer.canDispatchBackfill(estimatedTokens, nowMs);
    if (!budget.allowed) {
      return {
        status: 'throttled',
        segId: candidate.segId,
        waitMs: budget.waitMs,
        error: budget.reason,
      };
    }

    const job = await this.enqueueSegmentIfNeeded(candidate.segId, new Date(nowMs).toISOString());
    const attemptNumber = job.attempts + 1;

    await this.audioStore.updateSegmentTranscriptionStatus(
      candidate.segId,
      'running',
      attemptNumber,
    );
    await this.sessionStore.upsertPendingJob({
      ...job,
      status: 'running',
      attempts: attemptNumber,
      updatedAt: new Date(nowMs).toISOString(),
    });

    try {
      const binary = await this.audioStore.getSegmentBinary(candidate.segId);
      if (!binary) {
        throw new Error(`Audio segment "${candidate.segId}" not found in IndexedDB.`);
      }

      const decoded = await this.decodeAudio(binary.bytes, binary.mimeType);
      this.tpmPacer.recordUsage('backfill', estimatedTokens, nowMs);

      const response = await this.transport({
        userId: this.userId,
        sessionId: this.sessionId,
        segment: candidate,
        pcm16Base64: decoded.pcm16Base64,
        mimeType: decoded.mimeType,
      });

      // Enforce exclusive gemini-3.5-transcribe-live policy
      assertAllowedListenTranscriptionModel(response.model || LISTEN_TRANSCRIPTION_MODEL);

      const stampedIncoming = response.passages.map((p, idx) => ({
        ...p,
        passageId:
          p.passageId ||
          createListenDeterministicId('passage', `${this.sessionId}:${candidate.segId}:${idx}`),
        sessionId: this.sessionId,
        segmentId: candidate.segId,
        startMs: Math.max(candidate.startMs, p.startMs),
        endMs: Math.max(Math.max(candidate.startMs, p.startMs), Math.min(candidate.endMs + 500, p.endMs)),
      }));

      for (const p of stampedIncoming) {
        this.tpmPacer.recordTranscriptOutput('backfill', p.text, nowMs);
      }

      const reconciled = reconcileSegmentPassages(existingPassages, stampedIncoming, candidate);
      await this.sessionStore.upsertPassages(reconciled.merged);
      this.onPassagesReconciled?.(reconciled.merged);

      await this.audioStore.updateSegmentTranscriptionStatus(
        candidate.segId,
        'completed',
        attemptNumber,
      );
      await this.sessionStore.upsertPendingJob({
        ...job,
        status: 'completed',
        attempts: attemptNumber,
        lastError: undefined,
        updatedAt: new Date().toISOString(),
      });
      this.retryAfterBySegId.delete(candidate.segId);

      await this.syncSessionTaskCounts(Date.now());
      return {
        status: 'processed',
        segId: candidate.segId,
        passagesAdded: Math.max(0, reconciled.merged.length - existingPassages.length) + reconciled.replacedUncertainCount,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Segment transcription retry failed.';
      const backoffMs = Math.min(60_000, this.baseBackoffMs * Math.pow(2, attemptNumber - 1));
      this.retryAfterBySegId.set(candidate.segId, nowMs + backoffMs);

      await this.audioStore.updateSegmentTranscriptionStatus(
        candidate.segId,
        'failed',
        attemptNumber,
      );
      await this.sessionStore.upsertPendingJob({
        ...job,
        status: 'failed',
        attempts: attemptNumber,
        lastError: errorMsg,
        updatedAt: new Date().toISOString(),
      });
      await this.syncSessionTaskCounts(Date.now());

      return {
        status: 'failed',
        segId: candidate.segId,
        waitMs: backoffMs,
        error: errorMsg,
      };
    }
  }

  public async drainAvailable(maxIterations = 12): Promise<ProcessNextResult[]> {
    const results: ProcessNextResult[] = [];
    for (let i = 0; i < maxIterations; i++) {
      const step = await this.processNext();
      results.push(step);
      if (step.status === 'idle' || step.status === 'throttled') {
        break;
      }
    }
    return results;
  }

  private async syncSessionTaskCounts(nowMs: number): Promise<void> {
    const session = await this.sessionStore.getSession(this.sessionId, this.userId);
    if (!session) return;

    const segments = await this.audioStore.listSessionSegments(this.sessionId);
    const chunks = await this.sessionStore.listChunks(this.sessionId);

    const pendingTranscriptionCount = segments.filter(
      (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
    ).length;
    const failedTranscriptionCount = segments.filter(
      (s) => s.transcriptionStatus === 'failed',
    ).length;
    const pendingChunkCount = chunks.filter(
      (c) => c.status === 'pending' || c.status === 'running',
    ).length;
    const failedChunkCount = chunks.filter((c) => c.status === 'failed').length;

    const nextStatus = deriveListenSessionStatus({
      isRecording: session.status === 'recording',
      pendingTranscriptionCount,
      failedTranscriptionCount,
      pendingChunkCount,
      failedChunkCount,
      hasCompletedSynthesis: Boolean(session.summary.trim()),
    });

    const updated: ListenSession = {
      ...session,
      status: nextStatus,
      pendingTasksCount: pendingTranscriptionCount + pendingChunkCount,
      failedTasksCount: failedTranscriptionCount + failedChunkCount,
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.sessionStore.saveSession(updated);
    this.onSessionUpdated?.(updated);
  }
}
