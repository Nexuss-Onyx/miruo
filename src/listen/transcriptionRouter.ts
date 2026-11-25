/**
 * MIRUO Listen — Phase 3 (L3) Transcription Router, 20K TPM Pacer & Rollover Manager
 * Pure TypeScript, browser-safe module enforcing:
 *   - Exclusive use of `gemini-3.5-transcribe-live` (strictly prohibiting `gemini-3.5-transcribe`)
 *   - Sliding 60-second `20,000 TPM` headroom protection (prioritizing live capture over backfill)
 *   - Seamless WebSocket session rollover with monotonic stitched timestamps
 *   - Confidence/uncertainty preservation & non-identifying diarization (`Speaker 1`, `Speaker 2`)
 */

import {
  estimateAudioChunkTokens,
  estimateTextTokens,
  type TierModelConfig,
} from '../lib/rateRouter.js';
import {
  createListenDeterministicId,
  LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
  LISTEN_TRANSCRIPTION_MODEL,
  LISTEN_TRANSCRIPTION_TPM_LIMIT,
  sanitizeSpeakerLabel,
  type ListenConfidenceLevel,
  type TranscriptPassage,
} from './contracts.js';

export type ListenUsageStreamKind = 'live' | 'backfill';

export const DEFAULT_LISTEN_LIVE_RESERVE_TPM = 4_000;
export const DEFAULT_LIVE_ROLLOVER_INTERVAL_MS = 10 * 60_000;
const ONE_MINUTE_MS = 60_000;

export const LISTEN_TRANSCRIPTION_TIER: TierModelConfig = {
  id: LISTEN_TRANSCRIPTION_MODEL,
  apiModel: LISTEN_TRANSCRIPTION_MODEL,
  tierOrder: 1,
  rpmLimit: null,
  tpmLimit: LISTEN_TRANSCRIPTION_TPM_LIMIT,
  rpdLimit: null,
  supportsThinkingConfig: false,
};

function normalizeModelToken(raw: string): string {
  return raw.replace(/^models\//, '').trim().toLowerCase();
}

/**
 * Enforces the Miruo Listen model policy:
 * only `gemini-3.5-transcribe-live` is permitted; `gemini-3.5-transcribe` is strictly prohibited.
 */
export function assertAllowedListenTranscriptionModel(modelName: string): typeof LISTEN_TRANSCRIPTION_MODEL {
  const normalized = normalizeModelToken(modelName);
  if ((LISTEN_PROHIBITED_TRANSCRIPTION_MODELS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Prohibited Listen transcription model "${modelName}". Only "${LISTEN_TRANSCRIPTION_MODEL}" is allowed.`,
    );
  }
  if (normalized !== LISTEN_TRANSCRIPTION_MODEL) {
    throw new Error(
      `Unsupported Listen transcription model "${modelName}". Expected "${LISTEN_TRANSCRIPTION_MODEL}".`,
    );
  }
  return LISTEN_TRANSCRIPTION_MODEL;
}

export function estimatePcm16DurationTokens(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 1;
  // Live API 16kHz PCM consumes ~32 audio tokens per second
  return Math.max(1, Math.ceil((durationMs / 1000) * 32));
}

export function estimateEncodedAudioSegmentTokens(
  byteLength: number,
  durationMs?: number,
): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return estimatePcm16DurationTokens(durationMs);
  }
  if (!Number.isFinite(byteLength) || byteLength <= 0) return 1;
  // Compressed codecs (WebM/Opus ~3-6KB/s) vs uncompressed PCM (32KB/s): conservative 8KB/s fallback
  const approxSec = byteLength / 8_000;
  return Math.max(16, Math.ceil(approxSec * 32));
}

export function estimateListenPcmFrameTokens(base64Length: number): number {
  return estimateAudioChunkTokens(base64Length);
}

// ---------------------------------------------------------------------------
// Sliding 60-Second 20K TPM Pacer (Live Priority + Backfill Throttling)
// ---------------------------------------------------------------------------

interface ListenTokenSample {
  timestamp: number;
  tokens: number;
  kind: ListenUsageStreamKind;
}

export interface ListenTpmBudgetSnapshot {
  model: typeof LISTEN_TRANSCRIPTION_MODEL;
  limitTpm: number;
  liveReserveTpm: number;
  usedTpm: number;
  liveTpm: number;
  backfillTpm: number;
  remainingTpm: number;
  backfillHeadroomTpm: number;
  waitMsForLive: number;
  waitMsForBackfill: number;
}

export interface ListenDispatchDecision {
  allowed: boolean;
  waitMs: number;
  reason?: string;
  snapshot: ListenTpmBudgetSnapshot;
}

export class ListenTranscriptionTpmPacer {
  private readonly limitTpm: number;
  private readonly liveReserveTpm: number;
  private readonly samples: ListenTokenSample[] = [];
  private activeLiveStreamUntilMs = 0;

  constructor(options: { limitTpm?: number; liveReserveTpm?: number } = {}) {
    this.limitTpm = Math.max(1_000, options.limitTpm ?? LISTEN_TRANSCRIPTION_TPM_LIMIT);
    this.liveReserveTpm = Math.max(
      0,
      Math.min(this.limitTpm - 500, options.liveReserveTpm ?? DEFAULT_LISTEN_LIVE_RESERVE_TPM),
    );
  }

  private prune(now: number): void {
    const cutoff = now - ONE_MINUTE_MS;
    while (this.samples.length > 0 && this.samples[0].timestamp <= cutoff) {
      this.samples.shift();
    }
  }

  /** Marks whether a live capture stream has recently been active so backfill preserves headroom. */
  public markLiveActivity(now: number = Date.now(), holdMs: number = 10_000): void {
    this.activeLiveStreamUntilMs = Math.max(this.activeLiveStreamUntilMs, now + Math.max(0, holdMs));
  }

  public getBudgetSnapshot(now: number = Date.now()): ListenTpmBudgetSnapshot {
    this.prune(now);
    let liveTpm = 0;
    let backfillTpm = 0;
    for (const sample of this.samples) {
      if (sample.kind === 'live') {
        liveTpm += sample.tokens;
      } else {
        backfillTpm += sample.tokens;
      }
    }
    const usedTpm = liveTpm + backfillTpm;
    const remainingTpm = Math.max(0, this.limitTpm - usedTpm);
    const liveActive = now <= this.activeLiveStreamUntilMs || liveTpm > 0;
    const effectiveReserve = liveActive ? this.liveReserveTpm : 0;
    const backfillCeiling = Math.max(0, this.limitTpm - effectiveReserve);
    const backfillHeadroomTpm = Math.max(0, backfillCeiling - usedTpm);

    return {
      model: LISTEN_TRANSCRIPTION_MODEL,
      limitTpm: this.limitTpm,
      liveReserveTpm: effectiveReserve,
      usedTpm,
      liveTpm,
      backfillTpm,
      remainingTpm,
      backfillHeadroomTpm,
      waitMsForLive: this.computeWaitMsForNeededTokens(1, this.limitTpm, now),
      waitMsForBackfill: this.computeWaitMsForNeededTokens(1, backfillCeiling, now),
    };
  }

  private computeWaitMsForNeededTokens(
    neededTokens: number,
    ceilingTpm: number,
    now: number,
  ): number {
    this.prune(now);
    let used = this.samples.reduce((sum, s) => sum + s.tokens, 0);
    if (used + neededTokens <= ceilingTpm) {
      return 0;
    }
    for (const sample of this.samples) {
      used -= sample.tokens;
      if (used + neededTokens <= ceilingTpm) {
        return Math.max(1, sample.timestamp + ONE_MINUTE_MS - now);
      }
    }
    return this.samples.length > 0
      ? Math.max(1, this.samples[0].timestamp + ONE_MINUTE_MS - now)
      : ONE_MINUTE_MS;
  }

  public canDispatchLive(
    estimatedTokens: number,
    now: number = Date.now(),
  ): ListenDispatchDecision {
    this.markLiveActivity(now);
    const tokens = Math.max(1, Math.ceil(estimatedTokens));
    const snapshot = this.getBudgetSnapshot(now);
    if (snapshot.usedTpm + tokens <= this.limitTpm) {
      return { allowed: true, waitMs: 0, snapshot };
    }
    const waitMs = this.computeWaitMsForNeededTokens(tokens, this.limitTpm, now);
    return {
      allowed: false,
      waitMs,
      reason: `Live transcription TPM limit (${this.limitTpm}) temporarily saturated; wait ${waitMs}ms.`,
      snapshot,
    };
  }

  public canDispatchBackfill(
    estimatedTokens: number,
    now: number = Date.now(),
  ): ListenDispatchDecision {
    const tokens = Math.max(1, Math.ceil(estimatedTokens));
    const snapshot = this.getBudgetSnapshot(now);
    const ceiling = Math.max(0, this.limitTpm - snapshot.liveReserveTpm);

    // Prevent deadlock when a single segment exceeds ceiling while completely idle
    const effectiveCeiling =
      snapshot.usedTpm === 0 && tokens <= this.limitTpm ? this.limitTpm : ceiling;

    if (snapshot.usedTpm + tokens <= effectiveCeiling) {
      return { allowed: true, waitMs: 0, snapshot };
    }

    const waitMs = this.computeWaitMsForNeededTokens(tokens, effectiveCeiling, now);
    return {
      allowed: false,
      waitMs,
      reason:
        snapshot.liveReserveTpm > 0
          ? `Backfill throttled to preserve ${snapshot.liveReserveTpm} TPM live-stream headroom.`
          : `Transcription TPM ceiling (${this.limitTpm}) reached; retry in ${waitMs}ms.`,
      snapshot,
    };
  }

  public recordUsage(
    kind: ListenUsageStreamKind,
    tokens: number,
    now: number = Date.now(),
  ): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    if (kind === 'live') {
      this.markLiveActivity(now);
    }
    this.prune(now);
    this.samples.push({
      timestamp: now,
      tokens: Math.ceil(tokens),
      kind,
    });
  }

  public recordTranscriptOutput(
    kind: ListenUsageStreamKind,
    text: string,
    now: number = Date.now(),
  ): number {
    if (!text.trim()) return 0;
    const tokens = estimateTextTokens(text);
    this.recordUsage(kind, tokens, now);
    return tokens;
  }

  public reset(): void {
    this.samples.length = 0;
    this.activeLiveStreamUntilMs = 0;
  }
}

// ---------------------------------------------------------------------------
// Live Session Rollover & Monotonic Timestamp Stitcher
// ---------------------------------------------------------------------------

export interface ListenRolloverState {
  sessionId: string;
  generation: number;
  connectionOpenedAtMs: number;
  sessionOffsetMs: number;
  lastCommittedEndMs: number;
}

export class ListenLiveRolloverManager {
  private readonly sessionId: string;
  private readonly maxConnectionMs: number;
  private generation = 0;
  private connectionOpenedAtMs = 0;
  private sessionOffsetMs = 0;
  private lastCommittedEndMs = 0;
  private currentAudioAnchorMs = 0;

  constructor(options: {
    sessionId: string;
    initialOffsetMs?: number;
    maxConnectionMs?: number;
  }) {
    this.sessionId = options.sessionId;
    this.maxConnectionMs = Math.max(30_000, options.maxConnectionMs ?? DEFAULT_LIVE_ROLLOVER_INTERVAL_MS);
    const initOffset = Math.max(0, Math.round(options.initialOffsetMs ?? 0));
    this.sessionOffsetMs = initOffset;
    this.lastCommittedEndMs = initOffset;
    this.currentAudioAnchorMs = initOffset;
  }

  public beginGeneration(anchorActiveMs: number, wallNowMs: number = Date.now()): ListenRolloverState {
    this.generation += 1;
    this.connectionOpenedAtMs = wallNowMs;
    const safeAnchor = Math.max(this.lastCommittedEndMs, Math.round(anchorActiveMs));
    this.sessionOffsetMs = safeAnchor;
    this.currentAudioAnchorMs = safeAnchor;
    return this.getState();
  }

  public noteAudioProgress(activeMs: number): void {
    if (!Number.isFinite(activeMs)) return;
    const rounded = Math.max(this.sessionOffsetMs, Math.round(activeMs));
    if (rounded > this.currentAudioAnchorMs) {
      this.currentAudioAnchorMs = rounded;
    }
  }

  public needsProactiveRollover(wallNowMs: number = Date.now()): boolean {
    if (this.generation === 0 || this.connectionOpenedAtMs <= 0) return false;
    return wallNowMs - this.connectionOpenedAtMs >= this.maxConnectionMs;
  }

  /**
   * Maps a relative timestamp (or live utterance duration) onto monotonic session time
   * across WebSocket rollovers without drifting backward or creating duplicate ranges.
   */
  public allocatePassageTiming(options: {
    relativeStartMs?: number;
    relativeEndMs?: number;
    spokenText?: string;
  } = {}): { startMs: number; endMs: number } {
    const hasExplicitRelStart =
      typeof options.relativeStartMs === 'number' && Number.isFinite(options.relativeStartMs);
    const hasExplicitRelEnd =
      typeof options.relativeEndMs === 'number' && Number.isFinite(options.relativeEndMs);

    const estWordDurationMs = options.spokenText
      ? Math.max(400, Math.min(12_000, options.spokenText.trim().split(/\s+/).length * 380))
      : 800;

    let startMs: number;
    let endMs: number;

    if (hasExplicitRelStart) {
      startMs = Math.max(
        this.lastCommittedEndMs,
        this.sessionOffsetMs + Math.max(0, Math.round(options.relativeStartMs!)),
      );
    } else {
      startMs = Math.max(
        this.lastCommittedEndMs,
        Math.max(this.sessionOffsetMs, this.currentAudioAnchorMs - estWordDurationMs),
      );
    }

    if (hasExplicitRelEnd) {
      endMs = Math.max(
        startMs + 100,
        this.sessionOffsetMs + Math.max(0, Math.round(options.relativeEndMs!)),
      );
    } else {
      endMs = Math.max(startMs + 250, this.currentAudioAnchorMs, startMs + estWordDurationMs);
    }

    this.lastCommittedEndMs = endMs;
    return { startMs, endMs };
  }

  public getState(): ListenRolloverState {
    return {
      sessionId: this.sessionId,
      generation: this.generation,
      connectionOpenedAtMs: this.connectionOpenedAtMs,
      sessionOffsetMs: this.sessionOffsetMs,
      lastCommittedEndMs: this.lastCommittedEndMs,
    };
  }
}

// ---------------------------------------------------------------------------
// Passage Normalization, Confidence Tagging & Anonymous Diarization
// ---------------------------------------------------------------------------

const UNCERTAIN_CUE_PATTERNS: readonly RegExp[] = [
  /\[(inaudible|unclear|unintelligible|crosstalk|noise|static|muffled|garbled|music)\]/i,
  /\((inaudible|unclear|unintelligible|crosstalk)\)/i,
  /\?{3,}/,
  /<unk>/i,
];

const LEADING_SPEAKER_PREFIX_PATTERN = /^\s*(Speaker\s+(?:\d{1,3}|[A-Z])|S\d{1,2})\s*:\s*/i;
const NAMED_SPEAKER_PREFIX_PATTERN = /^\s*([A-Z][a-zA-Z]{1,24}(?:\s+[A-Z][a-zA-Z]{1,24})?)\s*:\s+/;

export function detectTranscriptConfidence(
  text: string,
  explicitScore?: unknown,
): ListenConfidenceLevel {
  if (typeof explicitScore === 'number' && Number.isFinite(explicitScore)) {
    if (explicitScore < 0.55) return 'uncertain';
    if (explicitScore < 0.72) return 'low';
    if (explicitScore < 0.88) return 'medium';
    return 'high';
  }
  if (typeof explicitScore === 'string') {
    const lower = explicitScore.trim().toLowerCase();
    if (lower === 'uncertain' || lower === 'low' || lower === 'medium' || lower === 'high') {
      return lower;
    }
  }

  const trimmed = text.trim();
  if (!trimmed) return 'uncertain';
  for (const pattern of UNCERTAIN_CUE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return 'uncertain';
    }
  }
  if (trimmed.replace(/[^a-zA-Z0-9\p{L}\p{N}]/gu, '').length <= 1) {
    return 'uncertain';
  }
  return 'high';
}

export interface ParsedListenTranscriptTurn {
  text: string;
  rawText: string;
  speakerLabel?: string;
  confidence: ListenConfidenceLevel;
}

export function parseListenTranscriptTurn(
  rawInput: string,
  options: {
    explicitSpeaker?: unknown;
    explicitConfidence?: unknown;
  } = {},
): ParsedListenTranscriptTurn {
  const rawText = rawInput.trim().replace(/\s+/g, ' ');
  let body = rawText;
  let speakerLabel = sanitizeSpeakerLabel(options.explicitSpeaker);

  const anonMatch = body.match(LEADING_SPEAKER_PREFIX_PATTERN);
  if (anonMatch) {
    const rawTag = anonMatch[1].replace(/^S(\d+)$/i, 'Speaker $1');
    speakerLabel = sanitizeSpeakerLabel(rawTag) ?? speakerLabel;
    body = body.slice(anonMatch[0].length).trim();
  } else {
    // Strip any accidental non-anonymous voice-guessed person label while preserving content
    const namedMatch = body.match(NAMED_SPEAKER_PREFIX_PATTERN);
    if (namedMatch) {
      const candidate = namedMatch[1];
      if (!sanitizeSpeakerLabel(candidate)) {
        body = body.slice(namedMatch[0].length).trim();
      }
    }
  }

  const confidence = detectTranscriptConfidence(body || rawText, options.explicitConfidence);
  return {
    text: body || rawText,
    rawText,
    ...(speakerLabel ? { speakerLabel } : {}),
    confidence,
  };
}

export function buildTranscriptPassage(params: {
  sessionId: string;
  segmentId: string;
  sequenceKey: string;
  startMs: number;
  endMs: number;
  rawText: string;
  explicitSpeaker?: unknown;
  explicitConfidence?: unknown;
  createdAt?: string;
}): TranscriptPassage | null {
  const parsed = parseListenTranscriptTurn(params.rawText, {
    explicitSpeaker: params.explicitSpeaker,
    explicitConfidence: params.explicitConfidence,
  });
  if (!parsed.text) return null;

  const startMs = Math.max(0, Math.round(params.startMs));
  const endMs = Math.max(startMs, Math.round(params.endMs));
  const passageId = createListenDeterministicId(
    'passage',
    `${params.sessionId}:${params.segmentId}:${params.sequenceKey}:${startMs}`,
  );

  return {
    passageId,
    sessionId: params.sessionId,
    segmentId: params.segmentId,
    startMs,
    endMs,
    ...(parsed.speakerLabel ? { speakerLabel: parsed.speakerLabel } : {}),
    text: parsed.text,
    rawText: parsed.rawText,
    userEdited: false,
    confidence: parsed.confidence,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}
