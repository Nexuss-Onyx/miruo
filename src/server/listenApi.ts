/**
 * MIRUO Listen — Phase 3 (L3) Server-Side Gemini Live Transcription API & Segment Retry Service
 * Exclusively uses `gemini-3.5-transcribe-live` (`WSS BidiGenerateContent`, Unlimited RPM/RPD, 20K TPM).
 * Strictly prohibits `gemini-3.5-transcribe`.
 */

import {
  Modality,
  type GoogleGenAI,
  type LiveConnectConfig,
  type LiveServerMessage,
} from '@google/genai';
import {
  LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
  LISTEN_SESSION_TYPES,
  LISTEN_TRANSCRIPTION_MODEL,
  LISTEN_TRANSCRIPTION_TPM_LIMIT,
  type AudioSegmentRecord,
  type ContextSegmentationProposal,
  type ContextualChunk,
  type ListenConfidenceLevel,
  type ListenSessionType,
  type SessionSynthesisProposal,
  type StructuredChunkMemory,
  type TranscriptPassage,
} from '../listen/contracts.js';
import { type ChunkerLimits } from '../listen/chunker.js';
import {
  runListenChunkStructurerWorker,
  runListenContextSegmenterWorker,
  runListenSessionSynthesizerWorker,
} from '../listen/listenWorkers.js';
import { tryExtractPcm16FromWavBytes } from '../listen/pipelineQueue.js';
import {
  assertAllowedListenTranscriptionModel,
  buildTranscriptPassage,
  estimateEncodedAudioSegmentTokens,
  estimateListenPcmFrameTokens,
  ListenLiveRolloverManager,
  ListenTranscriptionTpmPacer,
  parseListenTranscriptTurn,
  type ListenTpmBudgetSnapshot,
} from '../listen/transcriptionRouter.js';
import { normalizeUserId } from './composioServer.js';
import {
  ApiHttpError,
  createServerGenAIClient,
  extractFriendlyGeminiError,
  requireMiruoApiKey,
} from './miruoApi.js';

export const globalListenTranscriptionPacer = new ListenTranscriptionTpmPacer({
  limitTpm: LISTEN_TRANSCRIPTION_TPM_LIMIT,
});

const MAX_SEGMENT_BASE64_LENGTH = 8_000_000;
const LANGUAGE_CODE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{4,128}$/;

export interface ListenLiveTokenRequest {
  action: 'live_token';
  userId?: unknown;
  sessionId?: unknown;
  model?: unknown;
  languageCodes?: unknown;
}

export interface ListenTranscribeSegmentRequest {
  action: 'transcribe_segment';
  userId?: unknown;
  sessionId?: unknown;
  model?: unknown;
  segment?: Partial<AudioSegmentRecord>;
  pcm16Base64?: unknown;
  audioBase64?: unknown;
  mimeType?: unknown;
  languageCodes?: unknown;
}

export interface ListenStatusRequest {
  action: 'status';
  model?: unknown;
}

export interface ListenSegmentContextRequest {
  action: 'segment_context';
  sessionId?: unknown;
  sessionType?: unknown;
  existingChunkSummaries?: unknown;
  overlapPassages?: unknown;
  candidatePassages?: unknown;
  flushFinal?: unknown;
  limits?: unknown;
}

export interface ListenStructureChunkRequest {
  action: 'structure_chunk';
  sessionId?: unknown;
  sessionType?: unknown;
  chunk?: unknown;
  passages?: unknown;
  overlapPassages?: unknown;
}

export interface ListenSynthesizeSessionRequest {
  action: 'synthesize_session';
  sessionId?: unknown;
  sessionType?: unknown;
  startedAt?: unknown;
  endedAt?: unknown;
  activeDurationMs?: unknown;
  completedChunks?: unknown;
  incompleteChunkCount?: unknown;
  pendingTranscriptionCount?: unknown;
  transcriptPreview?: unknown;
}

export type ListenActionRequestBody =
  | ListenLiveTokenRequest
  | ListenTranscribeSegmentRequest
  | ListenStatusRequest
  | ListenSegmentContextRequest
  | ListenStructureChunkRequest
  | ListenSynthesizeSessionRequest;

export interface ListenLiveTokenResponse {
  token: string;
  model: typeof LISTEN_TRANSCRIPTION_MODEL;
  apiVersion: 'v1alpha';
  expiresAt: string;
  tpmStatus: ListenTpmBudgetSnapshot;
  requiresClientConfig?: boolean;
  clientConfig?: {
    responseModalities: ['TEXT'];
    inputAudioTranscription: {
      languageCodes?: string[];
    };
  };
}

export interface ListenSegmentTranscriptionResponse {
  model: typeof LISTEN_TRANSCRIPTION_MODEL;
  segmentId: string;
  passages: TranscriptPassage[];
  tpmStatus: ListenTpmBudgetSnapshot;
}

export interface ListenStatusResponse {
  model: typeof LISTEN_TRANSCRIPTION_MODEL;
  prohibitedModels: readonly string[];
  tpmStatus: ListenTpmBudgetSnapshot;
}

export interface ListenSegmentContextResponse {
  proposal: ContextSegmentationProposal;
  model: string;
  usedFallback: boolean;
}

export interface ListenStructureChunkResponse {
  structured: StructuredChunkMemory;
  model: string;
}

export interface ListenSynthesizeSessionResponse {
  synthesis: SessionSynthesisProposal;
  model: string;
  usedFallback: boolean;
}

export function sanitizeLanguageCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (LANGUAGE_CODE_PATTERN.test(trimmed) && !clean.includes(trimmed)) {
      clean.push(trimmed);
      if (clean.length >= 6) break;
    }
  }
  return clean;
}

export function validateOptionalModelOverride(model: unknown): typeof LISTEN_TRANSCRIPTION_MODEL {
  if (model === undefined || model === null || model === '') {
    return LISTEN_TRANSCRIPTION_MODEL;
  }
  if (typeof model !== 'string') {
    throw new ApiHttpError(400, 'Invalid transcription model specification.');
  }
  try {
    return assertAllowedListenTranscriptionModel(model);
  } catch (err) {
    throw new ApiHttpError(
      400,
      err instanceof Error ? err.message : `Only "${LISTEN_TRANSCRIPTION_MODEL}" is supported.`,
    );
  }
}

export function buildListenLiveConnectConfig(languageCodes: string[] = []): LiveConnectConfig {
  const cleanLangs = sanitizeLanguageCodes(languageCodes);
  return {
    responseModalities: [Modality.TEXT],
    inputAudioTranscription:
      cleanLangs.length > 0 ? { languageCodes: cleanLangs } : {},
  };
}

function validateSafeSessionId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !SAFE_SESSION_ID_PATTERN.test(value)) {
    throw new ApiHttpError(400, 'A valid sessionId is required.');
  }
  return value;
}

function coercePcm16Base64(body: ListenTranscribeSegmentRequest): {
  pcmBytes: Buffer;
  estimatedTokens: number;
} {
  const rawPcm = typeof body.pcm16Base64 === 'string' ? body.pcm16Base64.trim() : '';
  const rawAudio = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';

  const payload = rawPcm || rawAudio;
  if (!payload) {
    throw new ApiHttpError(400, 'Segment audio payload (pcm16Base64 or audioBase64) is required.');
  }
  if (payload.length > MAX_SEGMENT_BASE64_LENGTH) {
    throw new ApiHttpError(413, 'Audio segment exceeds maximum single-segment payload size.');
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = Buffer.from(payload, 'base64');
  } catch {
    throw new ApiHttpError(400, 'Invalid base64 audio encoding.');
  }

  if (rawBuffer.byteLength === 0) {
    throw new ApiHttpError(400, 'Audio segment payload is empty.');
  }

  let pcmBytes = rawBuffer;
  if (!rawPcm) {
    if (mimeType.includes('wav')) {
      const extracted = tryExtractPcm16FromWavBytes(new Uint8Array(rawBuffer));
      if (!extracted) {
        throw new ApiHttpError(400, 'Unable to parse WAV audio segment into 16kHz PCM.');
      }
      pcmBytes = Buffer.from(extracted);
    } else if (mimeType && !mimeType.startsWith('audio/pcm')) {
      throw new ApiHttpError(
        422,
        `Segment mimeType "${mimeType}" must be pre-decoded to 16kHz PCM on client before streaming to ${LISTEN_TRANSCRIPTION_MODEL}.`,
      );
    }
  }

  const durationMs =
    typeof body.segment?.endMs === 'number' && typeof body.segment?.startMs === 'number'
      ? Math.max(0, body.segment.endMs - body.segment.startMs)
      : undefined;

  return {
    pcmBytes,
    estimatedTokens: estimateEncodedAudioSegmentTokens(pcmBytes.byteLength, durationMs),
  };
}

export async function createListenLiveToken(
  body: ListenLiveTokenRequest,
): Promise<ListenLiveTokenResponse> {
  validateOptionalModelOverride(body.model);
  const userId = normalizeUserId(body.userId);
  if (!userId) {
    throw new ApiHttpError(400, 'A valid userId is required.');
  }
  validateSafeSessionId(body.sessionId);

  const decision = globalListenTranscriptionPacer.canDispatchLive(320);
  if (!decision.allowed) {
    throw new ApiHttpError(
      429,
      decision.reason ?? 'Live transcription quota temporarily saturated. Retry shortly.',
    );
  }

  const apiKey = requireMiruoApiKey('Miruo Listen transcription service is not configured yet.');
  const ai = createServerGenAIClient(apiKey, 'v1alpha');
  const languageCodes = sanitizeLanguageCodes(body.languageCodes);
  const expireTime = new Date(Date.now() + 30 * 60_000).toISOString();
  const newSessionExpireTime = new Date(Date.now() + 2 * 60_000).toISOString();
  const liveConfig = buildListenLiveConnectConfig(languageCodes);

  assertAllowedListenTranscriptionModel(LISTEN_TRANSCRIPTION_MODEL);
  globalListenTranscriptionPacer.recordUsage('live', 160);

  try {
    const authToken = await ai.authTokens.create({
      config: {
        uses: 2,
        expireTime,
        newSessionExpireTime,
        liveConnectConstraints: {
          model: LISTEN_TRANSCRIPTION_MODEL,
          config: liveConfig,
        },
      },
    });

    if (!authToken.name) {
      throw new Error('Empty ephemeral transcription token returned.');
    }

    return {
      token: authToken.name,
      model: LISTEN_TRANSCRIPTION_MODEL,
      apiVersion: 'v1alpha',
      expiresAt: expireTime,
      tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
    };
  } catch (constrainedErr) {
    const errMsg =
      constrainedErr instanceof Error ? constrainedErr.message : String(constrainedErr ?? '');
    if (!errMsg.includes('NOT_FOUND') && !errMsg.includes('Requested entity was not found')) {
      try {
        const unlocked = await ai.authTokens.create({
          config: {
            uses: 2,
            expireTime,
            newSessionExpireTime,
          },
        });
        if (unlocked.name) {
          return {
            token: unlocked.name,
            model: LISTEN_TRANSCRIPTION_MODEL,
            apiVersion: 'v1alpha',
            expiresAt: expireTime,
            tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
            requiresClientConfig: true,
            clientConfig: {
              responseModalities: ['TEXT'],
              inputAudioTranscription: languageCodes.length > 0 ? { languageCodes } : {},
            },
          };
        }
      } catch (fallbackErr) {
        throw new ApiHttpError(502, extractFriendlyGeminiError(fallbackErr));
      }
    }
    throw new ApiHttpError(502, extractFriendlyGeminiError(constrainedErr));
  }
}

export async function transcribeListenSegment(
  body: ListenTranscribeSegmentRequest,
): Promise<ListenSegmentTranscriptionResponse> {
  validateOptionalModelOverride(body.model);
  const userId = normalizeUserId(body.userId);
  if (!userId) {
    throw new ApiHttpError(400, 'A valid userId is required.');
  }

  const segment = body.segment;
  if (!segment || typeof segment.segId !== 'string' || !segment.segId.trim()) {
    throw new ApiHttpError(400, 'Valid segment metadata with segId is required.');
  }
  const sessionId = validateSafeSessionId(body.sessionId ?? segment.sessionId);
  const segStartMs =
    typeof segment.startMs === 'number' && Number.isFinite(segment.startMs)
      ? Math.max(0, Math.round(segment.startMs))
      : 0;
  const segEndMs =
    typeof segment.endMs === 'number' && Number.isFinite(segment.endMs)
      ? Math.max(segStartMs, Math.round(segment.endMs))
      : segStartMs + 20_000;

  const { pcmBytes, estimatedTokens } = coercePcm16Base64(body);
  const decision = globalListenTranscriptionPacer.canDispatchBackfill(estimatedTokens);
  if (!decision.allowed) {
    throw new ApiHttpError(
      429,
      decision.reason ?? `Transcription TPM ceiling reached; wait ${decision.waitMs}ms.`,
    );
  }

  const apiKey = requireMiruoApiKey('Miruo Listen transcription service is not configured yet.');
  const ai = createServerGenAIClient(apiKey, 'v1beta');
  const languageCodes = sanitizeLanguageCodes(body.languageCodes);
  const model = assertAllowedListenTranscriptionModel(LISTEN_TRANSCRIPTION_MODEL);

  globalListenTranscriptionPacer.recordUsage('backfill', estimatedTokens);

  const collectedTexts: Array<{ text: string; confidence?: unknown }> = [];
  let interimFallback = '';
  let session: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;

  try {
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const completionPromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const resetSettleTimer = (delayMs = 1_500) => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => resolveDone(), delayMs);
    };

    session = await ai.live.connect({
      model,
      config: buildListenLiveConnectConfig(languageCodes),
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          const content = message.serverContent;
          if (!content) return;
          if (content.interimInputTranscription?.text) {
            interimFallback = content.interimInputTranscription.text;
            resetSettleTimer(1_800);
          }
          if (content.inputTranscription?.text) {
            collectedTexts.push({ text: content.inputTranscription.text });
            interimFallback = '';
            resetSettleTimer(1_200);
          }
          if (content.turnComplete) {
            if (settleTimer) clearTimeout(settleTimer);
            resolveDone();
          }
        },
        onerror: (errEvent) => {
          if (settleTimer) clearTimeout(settleTimer);
          rejectDone(new Error(errEvent?.message || 'Live transcription stream interrupted.'));
        },
        onclose: () => {
          if (settleTimer) clearTimeout(settleTimer);
          resolveDone();
        },
      },
    });

    // Stream 16kHz PCM in 800ms frames (25,600 bytes per frame)
    const FRAME_BYTES = 25_600;
    for (let offset = 0; offset < pcmBytes.byteLength; offset += FRAME_BYTES) {
      const slice = pcmBytes.subarray(offset, Math.min(pcmBytes.byteLength, offset + FRAME_BYTES));
      session.sendRealtimeInput({
        audio: {
          data: slice.toString('base64'),
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    }

    // Trailing 480ms silence pad + audioStreamEnd triggers clean final transcription flush
    const silencePad = Buffer.alloc(15_360);
    session.sendRealtimeInput({
      audio: {
        data: silencePad.toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });
    session.sendRealtimeInput({ audioStreamEnd: true });

    resetSettleTimer(3_500);
    const maxTimeout = setTimeout(() => resolveDone(), 12_000);
    try {
      await completionPromise;
    } finally {
      clearTimeout(maxTimeout);
      if (settleTimer) clearTimeout(settleTimer);
    }

    if (collectedTexts.length === 0 && interimFallback.trim()) {
      collectedTexts.push({
        text: interimFallback.trim(),
        confidence: 'uncertain' satisfies ListenConfidenceLevel,
      });
    }

    const totalSegMs = Math.max(500, segEndMs - segStartMs);
    const passages: TranscriptPassage[] = [];
    const totalCount = Math.max(1, collectedTexts.length);

    collectedTexts.forEach((entry, idx) => {
      const sliceStart = segStartMs + Math.round((idx / totalCount) * totalSegMs);
      const sliceEnd = segStartMs + Math.round(((idx + 1) / totalCount) * totalSegMs);
      const passage = buildTranscriptPassage({
        sessionId,
        segmentId: segment.segId!,
        sequenceKey: `backfill:${idx}`,
        startMs: sliceStart,
        endMs: Math.max(sliceStart + 200, sliceEnd),
        rawText: entry.text,
        explicitConfidence: entry.confidence,
      });
      if (passage) {
        globalListenTranscriptionPacer.recordTranscriptOutput('backfill', passage.text);
        passages.push(passage);
      }
    });

    return {
      model: LISTEN_TRANSCRIPTION_MODEL,
      segmentId: segment.segId,
      passages,
      tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
    };
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    throw new ApiHttpError(502, extractFriendlyGeminiError(err));
  } finally {
    if (session) {
      try {
        session.close();
      } catch {
        // Ignore close cleanup errors
      }
    }
  }
}

export function getListenTranscriptionStatus(model?: unknown): ListenStatusResponse {
  validateOptionalModelOverride(model);
  return {
    model: LISTEN_TRANSCRIPTION_MODEL,
    prohibitedModels: LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
    tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
  };
}

function normalizeListenSessionType(raw: unknown): ListenSessionType {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase() as ListenSessionType;
    if (LISTEN_SESSION_TYPES.includes(trimmed)) {
      return trimmed;
    }
  }
  return 'other';
}

function sanitizeIncomingPassages(raw: unknown): TranscriptPassage[] {
  if (!Array.isArray(raw)) return [];
  const clean: TranscriptPassage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<TranscriptPassage>;
    if (typeof obj.passageId !== 'string' || !obj.passageId.trim()) continue;
    if (typeof obj.text !== 'string') continue;
    clean.push({
      passageId: obj.passageId.trim(),
      sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : '',
      segmentId: typeof obj.segmentId === 'string' ? obj.segmentId : '',
      startMs: typeof obj.startMs === 'number' && Number.isFinite(obj.startMs) ? obj.startMs : 0,
      endMs: typeof obj.endMs === 'number' && Number.isFinite(obj.endMs) ? obj.endMs : 0,
      ...(typeof obj.speakerLabel === 'string' && obj.speakerLabel.trim()
        ? { speakerLabel: obj.speakerLabel.trim() }
        : {}),
      text: obj.text,
      rawText: typeof obj.rawText === 'string' ? obj.rawText : obj.text,
      userEdited: Boolean(obj.userEdited),
      confidence:
        obj.confidence === 'high' ||
        obj.confidence === 'medium' ||
        obj.confidence === 'low' ||
        obj.confidence === 'uncertain'
          ? obj.confidence
          : 'medium',
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    });
  }
  return clean;
}

export async function handleSegmentContextAction(
  body: ListenSegmentContextRequest,
): Promise<ListenSegmentContextResponse> {
  const sessionId = validateSafeSessionId(body.sessionId);
  const candidatePassages = sanitizeIncomingPassages(body.candidatePassages);
  if (candidatePassages.length === 0) {
    throw new ApiHttpError(400, 'candidatePassages must contain at least one transcript passage.');
  }
  const overlapPassages = sanitizeIncomingPassages(body.overlapPassages);
  const existingChunkSummaries = Array.isArray(body.existingChunkSummaries)
    ? body.existingChunkSummaries
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          chunkId: typeof item.chunkId === 'string' ? item.chunkId : `chunk_${idx}`,
          index: typeof item.index === 'number' ? item.index : idx,
          title: typeof item.title === 'string' ? item.title : `Section ${idx + 1}`,
          startMs: typeof item.startMs === 'number' ? item.startMs : 0,
          endMs: typeof item.endMs === 'number' ? item.endMs : 0,
        }))
    : [];

  return runListenContextSegmenterWorker({
    sessionId,
    sessionType: normalizeListenSessionType(body.sessionType),
    existingChunkSummaries,
    overlapPassages,
    candidatePassages,
    flushFinal: Boolean(body.flushFinal),
    limits:
      body.limits && typeof body.limits === 'object'
        ? (body.limits as Partial<ChunkerLimits>)
        : undefined,
  });
}

export async function handleStructureChunkAction(
  body: ListenStructureChunkRequest,
): Promise<ListenStructureChunkResponse> {
  const sessionId = validateSafeSessionId(body.sessionId);
  if (!body.chunk || typeof body.chunk !== 'object' || Array.isArray(body.chunk)) {
    throw new ApiHttpError(400, 'chunk metadata is required.');
  }
  const rawChunk = body.chunk as Partial<ContextualChunk>;
  if (typeof rawChunk.chunkId !== 'string' || !rawChunk.chunkId.trim()) {
    throw new ApiHttpError(400, 'chunk.chunkId is required.');
  }
  const passages = sanitizeIncomingPassages(body.passages);
  if (passages.length === 0) {
    throw new ApiHttpError(400, 'passages must contain at least one transcript passage.');
  }
  const overlapPassages = sanitizeIncomingPassages(body.overlapPassages);

  return runListenChunkStructurerWorker({
    sessionId,
    sessionType: normalizeListenSessionType(body.sessionType),
    chunk: {
      chunkId: rawChunk.chunkId.trim(),
      sessionId,
      index: typeof rawChunk.index === 'number' ? rawChunk.index : 0,
      title: typeof rawChunk.title === 'string' && rawChunk.title.trim() ? rawChunk.title : 'Section',
      startMs:
        typeof rawChunk.startMs === 'number' && Number.isFinite(rawChunk.startMs)
          ? rawChunk.startMs
          : passages[0].startMs,
      endMs:
        typeof rawChunk.endMs === 'number' && Number.isFinite(rawChunk.endMs)
          ? rawChunk.endMs
          : passages[passages.length - 1].endMs,
      passageIds: Array.isArray(rawChunk.passageIds)
        ? rawChunk.passageIds.filter((id): id is string => typeof id === 'string')
        : passages.map((p) => p.passageId),
    },
    passages,
    overlapPassages,
  });
}

export async function handleSynthesizeSessionAction(
  body: ListenSynthesizeSessionRequest,
): Promise<ListenSynthesizeSessionResponse> {
  const sessionId = validateSafeSessionId(body.sessionId);
  const completedChunks = Array.isArray(body.completedChunks)
    ? body.completedChunks
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .filter(
          (item) =>
            typeof item.chunkId === 'string' &&
            item.structured &&
            typeof item.structured === 'object',
        )
        .map((item, idx) => ({
          chunkId: String(item.chunkId),
          index: typeof item.index === 'number' ? item.index : idx,
          startMs: typeof item.startMs === 'number' ? item.startMs : 0,
          endMs: typeof item.endMs === 'number' ? item.endMs : 0,
          structured: item.structured as StructuredChunkMemory,
        }))
    : [];

  return runListenSessionSynthesizerWorker({
    sessionId,
    sessionType: normalizeListenSessionType(body.sessionType),
    startedAt:
      typeof body.startedAt === 'string' && body.startedAt.trim()
        ? body.startedAt
        : new Date().toISOString(),
    endedAt: typeof body.endedAt === 'string' ? body.endedAt : null,
    activeDurationMs:
      typeof body.activeDurationMs === 'number' && Number.isFinite(body.activeDurationMs)
        ? Math.max(0, Math.round(body.activeDurationMs))
        : 0,
    completedChunks,
    incompleteChunkCount:
      typeof body.incompleteChunkCount === 'number' && Number.isFinite(body.incompleteChunkCount)
        ? Math.max(0, Math.round(body.incompleteChunkCount))
        : 0,
    pendingTranscriptionCount:
      typeof body.pendingTranscriptionCount === 'number' &&
      Number.isFinite(body.pendingTranscriptionCount)
        ? Math.max(0, Math.round(body.pendingTranscriptionCount))
        : 0,
    transcriptPreview:
      typeof body.transcriptPreview === 'string' ? body.transcriptPreview : undefined,
  });
}

export async function handleListenActionRequest(
  rawBody: unknown,
): Promise<
  | ListenLiveTokenResponse
  | ListenSegmentTranscriptionResponse
  | ListenStatusResponse
  | ListenSegmentContextResponse
  | ListenStructureChunkResponse
  | ListenSynthesizeSessionResponse
> {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ApiHttpError(400, 'Request body must be a JSON object.');
  }
  const body = rawBody as Record<string, unknown>;
  const action = typeof body.action === 'string' ? body.action.trim() : '';

  switch (action) {
    case 'live_token':
      return createListenLiveToken(body as unknown as ListenLiveTokenRequest);
    case 'transcribe_segment':
      return transcribeListenSegment(body as unknown as ListenTranscribeSegmentRequest);
    case 'status':
      return getListenTranscriptionStatus(body.model);
    case 'segment_context':
      return handleSegmentContextAction(body as unknown as ListenSegmentContextRequest);
    case 'structure_chunk':
      return handleStructureChunkAction(body as unknown as ListenStructureChunkRequest);
    case 'synthesize_session':
      return handleSynthesizeSessionAction(body as unknown as ListenSynthesizeSessionRequest);
    default:
      throw new ApiHttpError(
        400,
        'Unsupported Listen action. Expected "live_token", "transcribe_segment", "status", "segment_context", "structure_chunk", or "synthesize_session".',
      );
  }
}

// ---------------------------------------------------------------------------
// Server WebSocket Bridge (`/listen-transcribe`) Helper for Express Node Runtime
// ---------------------------------------------------------------------------

export interface ListenWsSocketLike {
  readyState: number;
  send(data: string): void;
  on(event: 'message', listener: (raw: unknown) => void): void;
  on(event: 'close', listener: () => void): void;
}

export function attachListenTranscriptionSocket(clientWs: ListenWsSocketLike): void {
  const WS_OPEN = 1;
  const sendSafe = (payload: Record<string, unknown>) => {
    if (clientWs.readyState === WS_OPEN) {
      clientWs.send(JSON.stringify(payload));
    }
  };

  let upstreamSession: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
  let rolloverManager: ListenLiveRolloverManager | null = null;
  let connectPromise: Promise<void> | null = null;
  let generationCounter = 0;
  let isClosing = false;
  let activeSessionId = '';
  let activeUserId = '';
  let activeLanguageCodes: string[] = [];
  let activeSegmentId = 'seg_live';
  let passageSeq = 0;
  let rollingOver = false;

  const closeUpstream = () => {
    generationCounter += 1;
    if (upstreamSession) {
      try {
        upstreamSession.close();
      } catch {
        // Ignore teardown errors
      }
      upstreamSession = null;
    }
  };

  const openUpstream = async (anchorActiveMs: number): Promise<void> => {
    const apiKey = requireMiruoApiKey('Miruo Listen live transcription is not configured yet.');
    const ai = createServerGenAIClient(apiKey, 'v1beta');
    const model = assertAllowedListenTranscriptionModel(LISTEN_TRANSCRIPTION_MODEL);

    const manager =
      rolloverManager ??
      new ListenLiveRolloverManager({
        sessionId: activeSessionId,
        initialOffsetMs: anchorActiveMs,
      });
    rolloverManager = manager;
    const state = manager.beginGeneration(anchorActiveMs);
    const myGen = ++generationCounter;

    const connected = await ai.live.connect({
      model,
      config: buildListenLiveConnectConfig(activeLanguageCodes),
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          if (isClosing || myGen !== generationCounter) return;
          const content = message.serverContent;
          if (!content) return;

          if (content.interimInputTranscription?.text) {
            const parsed = parseListenTranscriptTurn(content.interimInputTranscription.text);
            const currentState = manager.getState();
            sendSafe({
              type: 'interim_transcript',
              text: parsed.text,
              rawText: parsed.rawText,
              ...(parsed.speakerLabel ? { speakerLabel: parsed.speakerLabel } : {}),
              confidence: parsed.confidence,
              startMs: currentState.lastCommittedEndMs,
              endMs: currentState.lastCommittedEndMs,
            });
          }

          if (content.inputTranscription?.text) {
            const rawText = content.inputTranscription.text;
            const timing = manager.allocatePassageTiming({ spokenText: rawText });
            passageSeq += 1;
            const passage = buildTranscriptPassage({
              sessionId: activeSessionId,
              segmentId: activeSegmentId,
              sequenceKey: `ws:${state.generation}:${passageSeq}`,
              startMs: timing.startMs,
              endMs: timing.endMs,
              rawText,
            });
            if (passage) {
              globalListenTranscriptionPacer.recordTranscriptOutput('live', passage.text);
              sendSafe({
                type: 'passage',
                passage,
                tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
              });
            }
          }
        },
        onerror: async (errEvent) => {
          if (isClosing || myGen !== generationCounter || rollingOver) return;
          sendSafe({
            type: 'error',
            retryable: true,
            message: extractFriendlyGeminiError(
              errEvent?.message || 'Listen live transcription stream interrupted.',
            ),
          });
        },
        onclose: () => {
          if (isClosing || myGen !== generationCounter || rollingOver) return;
          sendSafe({ type: 'closed' });
        },
      },
    });

    upstreamSession = connected;
  };

  const rotateUpstream = async (anchorActiveMs: number): Promise<void> => {
    if (rollingOver) return;
    rollingOver = true;
    try {
      closeUpstream();
      await openUpstream(anchorActiveMs);
      const state = rolloverManager?.getState();
      sendSafe({
        type: 'rolled_over',
        generation: state?.generation ?? 1,
        sessionOffsetMs: state?.sessionOffsetMs ?? anchorActiveMs,
      });
    } finally {
      rollingOver = false;
    }
  };

  clientWs.on('message', async (raw) => {
    let msg: Record<string, unknown>;
    try {
      const text = typeof raw === 'string' ? raw : String(raw);
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      sendSafe({ type: 'error', message: 'Invalid WebSocket message format.' });
      return;
    }

    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'start') {
      const userId = normalizeUserId(msg.userId);
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
      if (!userId || !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
        sendSafe({ type: 'error', message: 'Valid userId and sessionId are required.' });
        return;
      }
      if (msg.model !== undefined) {
        try {
          validateOptionalModelOverride(msg.model);
        } catch (err) {
          sendSafe({
            type: 'error',
            message: err instanceof Error ? err.message : 'Unsupported model.',
          });
          return;
        }
      }

      isClosing = true;
      closeUpstream();
      isClosing = false;

      activeUserId = userId;
      activeSessionId = sessionId;
      activeLanguageCodes = sanitizeLanguageCodes(msg.languageCodes);
      const anchorMs =
        typeof msg.activeOffsetMs === 'number' && Number.isFinite(msg.activeOffsetMs)
          ? Math.max(0, Math.round(msg.activeOffsetMs))
          : 0;
      rolloverManager = new ListenLiveRolloverManager({
        sessionId: activeSessionId,
        initialOffsetMs: anchorMs,
      });

      const op = (async () => {
        await openUpstream(anchorMs);
        const state = rolloverManager!.getState();
        sendSafe({
          type: 'ready',
          model: LISTEN_TRANSCRIPTION_MODEL,
          generation: state.generation,
          sessionOffsetMs: state.sessionOffsetMs,
          tpmStatus: globalListenTranscriptionPacer.getBudgetSnapshot(),
        });
      })();
      connectPromise = op;
      try {
        await op;
      } catch (err) {
        sendSafe({
          type: 'error',
          message: extractFriendlyGeminiError(err),
        });
      }
      return;
    }

    if (type === 'audio') {
      if (connectPromise) {
        await connectPromise.catch(() => {});
      }
      if (!activeUserId || !activeSessionId) {
        sendSafe({ type: 'error', message: 'Start session before streaming audio.' });
        return;
      }
      const base64Data = typeof msg.data === 'string' ? msg.data : '';
      if (!base64Data || base64Data.length > 2_000_000) {
        return;
      }
      if (typeof msg.segmentId === 'string' && msg.segmentId.trim()) {
        activeSegmentId = msg.segmentId.trim();
      }
      const activeMs =
        typeof msg.activeMs === 'number' && Number.isFinite(msg.activeMs)
          ? Math.max(0, Math.round(msg.activeMs))
          : undefined;
      if (activeMs !== undefined) {
        rolloverManager?.noteAudioProgress(activeMs);
      }

      const tokens = estimateListenPcmFrameTokens(base64Data.length);
      const decision = globalListenTranscriptionPacer.canDispatchLive(tokens);
      if (!decision.allowed) {
        sendSafe({
          type: 'error',
          retryable: true,
          retryAfterMs: decision.waitMs,
          message: decision.reason ?? 'Transcription TPM limit temporarily saturated.',
        });
        return;
      }

      if (rolloverManager?.needsProactiveRollover()) {
        await rotateUpstream(activeMs ?? rolloverManager.getState().lastCommittedEndMs);
      }

      if (!upstreamSession) return;
      globalListenTranscriptionPacer.recordUsage('live', tokens);
      upstreamSession.sendRealtimeInput({
        audio: {
          data: base64Data,
          mimeType: 'audio/pcm;rate=16000',
        },
      });
      return;
    }

    if (type === 'rollover') {
      if (connectPromise) {
        await connectPromise.catch(() => {});
      }
      if (!rolloverManager) return;
      const anchor =
        typeof msg.activeOffsetMs === 'number' && Number.isFinite(msg.activeOffsetMs)
          ? Math.max(0, Math.round(msg.activeOffsetMs))
          : rolloverManager.getState().lastCommittedEndMs;
      await rotateUpstream(anchor);
      return;
    }

    if (type === 'stop') {
      if (upstreamSession) {
        try {
          upstreamSession.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // Ignore flush error on closing upstream
        }
      }
      isClosing = true;
      closeUpstream();
      isClosing = false;
      sendSafe({ type: 'closed' });
    }
  });

  clientWs.on('close', () => {
    isClosing = true;
    closeUpstream();
  });
}
