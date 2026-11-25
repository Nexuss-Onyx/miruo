/**
 * MIRUO Listen — Phase 4 (L4) Server-Side Understanding & Synthesis Workers
 * Routes all post-transcription LLM calls (`LISTEN_CONTEXT_SEGMENTER.md`,
 * `LISTEN_CHUNK_STRUCTURER.md`, `LISTEN_SESSION_SYNTHESIZER.md`) exclusively
 * through `globalChatRouter` (`CHAT_TIER_MODELS`: 500-RPD Flash Lite priority
 * stepping down to Flash / Hydrogen only when needed).
 */

import { ThinkingLevel } from '@google/genai';
import {
  estimateTextTokens,
  type TierModelConfig,
  type TieredRateAwareRouter,
} from '../lib/rateRouter.js';
import { extractJsonFromModelText } from '../memory/workers.js';
import {
  CHAT_TIER_MODELS,
  buildOrderedChatModelCandidates,
  createServerGenAIClient,
  discoverGenerateContentModels,
  extractFriendlyGeminiError,
  globalChatRouter,
  requireMiruoApiKey,
} from '../server/miruoApi.js';
import {
  DEFAULT_CHUNKER_LIMITS,
  validateAndRepairBoundaries,
  type ChunkerLimits,
} from './chunker.js';
import {
  buildInitialListenSessionTitle,
  type ContextSegmentationProposal,
  type ContextualChunk,
  type ListenSessionType,
  type SessionSynthesisProposal,
  type StructuredChunkMemory,
  type TranscriptPassage,
  validateSessionSynthesisProposal,
  validateStructuredChunkProposal,
} from './contracts.js';
import { loadListenPrompt } from './prompts.js';

export type ListenWorkerName =
  | 'listen_context_segmenter'
  | 'listen_chunk_structurer'
  | 'listen_session_synthesizer';

export interface ListenLlmRequest {
  worker: ListenWorkerName;
  systemInstruction: string;
  userPrompt: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export type ListenLlmCaller = (request: ListenLlmRequest) => Promise<string>;

export interface ListenWorkerRuntimeOptions {
  llmCaller?: ListenLlmCaller;
  router?: TieredRateAwareRouter;
  tiers?: readonly TierModelConfig[];
  nowMs?: number;
}

// ---------------------------------------------------------------------------
// Dedicated Listen Text Router (`globalChatRouter` / `CHAT_TIER_MODELS`)
// ---------------------------------------------------------------------------

export async function invokeListenStructuredWorker(
  request: ListenLlmRequest,
  options: ListenWorkerRuntimeOptions = {},
): Promise<{ parsed: unknown; model: string }> {
  if (options.llmCaller) {
    const router = options.router ?? globalChatRouter;
    const tiers = options.tiers ?? CHAT_TIER_MODELS;
    const estimatedTokens = estimateTextTokens(`${request.systemInstruction}\n${request.userPrompt}`);
    const candidates = buildOrderedChatModelCandidates({
      router,
      tiers,
      estimatedTokens,
      now: options.nowMs,
    });
    const selected = candidates[0] ?? tiers[0];
    router.recordRequest(selected.id, estimatedTokens, options.nowMs);
    const raw = await options.llmCaller(request);
    if (raw) {
      router.recordTokens(selected.id, estimateTextTokens(raw), options.nowMs);
    }
    return {
      parsed: extractJsonFromModelText(raw),
      model: selected.apiModel,
    };
  }

  const router = options.router ?? globalChatRouter;
  const tiers = options.tiers ?? CHAT_TIER_MODELS;
  const apiKey = requireMiruoApiKey('Miruo Listen structuring service requires GEMINI_API_KEY.');
  const ai = createServerGenAIClient(apiKey, 'v1beta');
  const estimatedTokens = estimateTextTokens(`${request.systemInstruction}\n${request.userPrompt}`);
  const discoveredModels = await discoverGenerateContentModels(apiKey);
  const discoveredSet = new Set(
    discoveredModels.map((m) => m.replace(/^models\//, '').trim()),
  );
  const rawCandidates = buildOrderedChatModelCandidates({
    router,
    tiers,
    discoveredModels,
    estimatedTokens,
    now: options.nowMs,
  });
  const candidates =
    discoveredSet.size > 0
      ? rawCandidates.filter((c) => discoveredSet.has(c.apiModel.replace(/^models\//, '').trim()))
      : rawCandidates;
  const selectedCandidates = candidates.length > 0 ? candidates : rawCandidates;

  let lastErr: unknown = null;
  for (const candidate of selectedCandidates) {
    router.recordRequest(candidate.id, estimatedTokens);
    try {
      const response = await ai.models.generateContent({
        model: candidate.apiModel,
        contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
        config: {
          systemInstruction: request.systemInstruction,
          responseMimeType: 'application/json',
          temperature: 0.15,
          maxOutputTokens: request.maxOutputTokens ?? 4096,
          abortSignal: AbortSignal.timeout(request.timeoutMs ?? 15_000),
          ...(candidate.supportsThinkingConfig
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
        },
      });
      const text = response.text ?? '';
      if (text) {
        router.recordTokens(candidate.id, estimateTextTokens(text));
      }
      return {
        parsed: extractJsonFromModelText(text),
        model: candidate.apiModel,
      };
    } catch (err) {
      lastErr = err;
      const errText = String(err);
      const cooldownMs =
        errText.includes('404') ||
        errText.includes('NOT_FOUND') ||
        errText.includes('no longer available')
          ? 30 * 60_000
          : 60_000;
      router.markErrorCooldown(candidate.id, cooldownMs);
    }
  }

  throw new Error(
    extractFriendlyGeminiError(lastErr ?? new Error('Listen structuring worker failed.')),
  );
}

// ---------------------------------------------------------------------------
// Worker 4.1 — Contextual Segmentation Worker (`LISTEN_CONTEXT_SEGMENTER.md`)
// ---------------------------------------------------------------------------

export interface RunContextSegmenterInput {
  sessionId: string;
  sessionType: ListenSessionType;
  existingChunkSummaries?: Array<{
    chunkId: string;
    index: number;
    title: string;
    startMs: number;
    endMs: number;
  }>;
  overlapPassages?: TranscriptPassage[];
  candidatePassages: TranscriptPassage[];
  flushFinal?: boolean;
  limits?: Partial<ChunkerLimits>;
}

export async function runListenContextSegmenterWorker(
  input: RunContextSegmenterInput,
  options: ListenWorkerRuntimeOptions = {},
): Promise<{
  proposal: ContextSegmentationProposal;
  model: string;
  usedFallback: boolean;
}> {
  const limits: ChunkerLimits = { ...DEFAULT_CHUNKER_LIMITS, ...input.limits };
  const candidatePassages = [...input.candidatePassages].sort(
    (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
  );
  const overlapPassages = input.overlapPassages ?? [];

  if (candidatePassages.length === 0) {
    return {
      proposal: { boundaries: [] },
      model: 'none',
      usedFallback: false,
    };
  }

  const systemInstruction = loadListenPrompt('context_segmenter');
  const userPrompt = JSON.stringify({
    task: 'listen_context_segmenter',
    sessionId: input.sessionId,
    sessionType: input.sessionType,
    flushFinal: Boolean(input.flushFinal),
    limits: {
      maxChunkTokens: limits.maxChunkTokens,
      maxChunkDurationMs: limits.maxChunkDurationMs,
      targetChunkDurationMs: limits.targetChunkDurationMs,
      overlapPassageCount: limits.overlapPassageCount,
    },
    existingChunks: (input.existingChunkSummaries ?? []).slice(-6),
    priorOverlapPassages: overlapPassages.map((p) => ({
      passageId: p.passageId,
      startMs: p.startMs,
      endMs: p.endMs,
      speakerLabel: p.speakerLabel ?? null,
      text: p.text,
    })),
    candidatePassages: candidatePassages.map((p, idx) => {
      const prev = idx > 0 ? candidatePassages[idx - 1] : null;
      return {
        passageId: p.passageId,
        startMs: p.startMs,
        endMs: p.endMs,
        gapFromPrevMs: prev ? Math.max(0, p.startMs - prev.endMs) : 0,
        speakerLabel: p.speakerLabel ?? null,
        confidence: p.confidence,
        text: p.text,
      };
    }),
  });

  try {
    const { parsed, model } = await invokeListenStructuredWorker(
      {
        worker: 'listen_context_segmenter',
        systemInstruction,
        userPrompt,
        maxOutputTokens: 3072,
      },
      options,
    );

    const { boundaries, repaired } = validateAndRepairBoundaries({
      rawProposal: parsed,
      candidatePassages,
      priorOverlapPassages: overlapPassages,
      limits,
      startChunkIndex: input.existingChunkSummaries?.length ?? 0,
    });

    return {
      proposal: { boundaries },
      model,
      usedFallback: repaired,
    };
  } catch {
    // Graceful degradation: deterministic semantic heuristic guarantees zero dropped passages
    const { boundaries } = validateAndRepairBoundaries({
      rawProposal: null,
      candidatePassages,
      priorOverlapPassages: overlapPassages,
      limits,
      startChunkIndex: input.existingChunkSummaries?.length ?? 0,
    });
    return {
      proposal: { boundaries },
      model: 'heuristic-fallback',
      usedFallback: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Worker 4.2 — Chunk Structurer Worker (`LISTEN_CHUNK_STRUCTURER.md`)
// ---------------------------------------------------------------------------

export interface RunChunkStructurerInput {
  sessionId: string;
  sessionType: ListenSessionType;
  chunk: Pick<
    ContextualChunk,
    'chunkId' | 'sessionId' | 'index' | 'title' | 'startMs' | 'endMs' | 'passageIds'
  >;
  passages: TranscriptPassage[];
  overlapPassages?: TranscriptPassage[];
}

function enforcePerReferenceUncertainty(
  structured: StructuredChunkMemory,
  uncertainPassageIds: ReadonlySet<string>,
): StructuredChunkMemory {
  if (uncertainPassageIds.size === 0) return structured;

  const downgradeEntry = <
    T extends {
      attribution: StructuredChunkMemory['facts'][number]['attribution'];
      confidence: StructuredChunkMemory['facts'][number]['confidence'];
      references: StructuredChunkMemory['references'];
    },
  >(
    entry: T,
  ): T => {
    const touchesUncertain = entry.references.some((r) => uncertainPassageIds.has(r.passageId));
    if (!touchesUncertain && entry.references.length > 0) {
      return entry;
    }
    return {
      ...entry,
      confidence: 'uncertain',
      attribution: entry.attribution === 'explicit' ? 'unresolved' : entry.attribution,
    };
  };

  return {
    ...structured,
    facts: structured.facts.map(downgradeEntry),
    decisions: structured.decisions.map(downgradeEntry),
    actionItems: structured.actionItems.map(downgradeEntry),
    highlights: structured.highlights.map(downgradeEntry),
    explicitVsInferred: structured.explicitVsInferred.map(downgradeEntry),
  };
}

export async function runListenChunkStructurerWorker(
  input: RunChunkStructurerInput,
  options: ListenWorkerRuntimeOptions = {},
): Promise<{
  structured: StructuredChunkMemory;
  model: string;
}> {
  const sortedPassages = [...input.passages].sort(
    (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
  );
  if (sortedPassages.length === 0) {
    throw new Error(`Chunk "${input.chunk.chunkId}" has no transcript passages to structure.`);
  }

  const uncertainPassageIds = new Set(
    sortedPassages.filter((p) => p.confidence === 'uncertain').map((p) => p.passageId),
  );
  const hasUncertainPassages = uncertainPassageIds.size > 0;
  const systemInstruction = loadListenPrompt('chunk_structurer');

  const userPrompt = JSON.stringify({
    task: 'listen_chunk_structurer',
    sessionId: input.sessionId,
    sessionType: input.sessionType,
    chunk: {
      chunkId: input.chunk.chunkId,
      index: input.chunk.index,
      suggestedTitle: input.chunk.title,
      startMs: input.chunk.startMs,
      endMs: input.chunk.endMs,
    },
    overlapContextPassages: (input.overlapPassages ?? []).map((p) => ({
      passageId: p.passageId,
      startMs: p.startMs,
      endMs: p.endMs,
      speakerLabel: p.speakerLabel ?? null,
      text: p.text,
    })),
    passages: sortedPassages.map((p) => ({
      passageId: p.passageId,
      segmentId: p.segmentId,
      startMs: p.startMs,
      endMs: p.endMs,
      speakerLabel: p.speakerLabel ?? null,
      confidence: p.confidence,
      text: p.text,
    })),
  });

  const { parsed, model } = await invokeListenStructuredWorker(
    {
      worker: 'listen_chunk_structurer',
      systemInstruction,
      userPrompt,
      maxOutputTokens: 4096,
    },
    options,
  );

  const validated = validateStructuredChunkProposal(
    parsed,
    {
      chunkId: input.chunk.chunkId,
      sessionId: input.sessionId,
      startMs: input.chunk.startMs,
      endMs: input.chunk.endMs,
      passageIds:
        input.chunk.passageIds.length > 0
          ? input.chunk.passageIds
          : sortedPassages.map((p) => p.passageId),
    },
    { hasUncertainPassages },
  );

  if (!validated.ok) {
    throw new Error(
      `Invalid structured chunk output for "${input.chunk.chunkId}": ${validated.errors.join('; ')}`,
    );
  }

  return {
    structured: enforcePerReferenceUncertainty(validated.value, uncertainPassageIds),
    model,
  };
}

// ---------------------------------------------------------------------------
// Worker 4.3 — Session-Level Synthesizer Worker (`LISTEN_SESSION_SYNTHESIZER.md`)
// ---------------------------------------------------------------------------

export interface RunSessionSynthesizerInput {
  sessionId: string;
  sessionType: ListenSessionType;
  startedAt: string;
  endedAt?: string | null;
  activeDurationMs: number;
  completedChunks: Array<{
    chunkId: string;
    index: number;
    startMs: number;
    endMs: number;
    structured: StructuredChunkMemory;
  }>;
  incompleteChunkCount?: number;
  pendingTranscriptionCount?: number;
  transcriptPreview?: string;
}

export function buildFallbackSessionSynthesis(
  input: RunSessionSynthesizerInput,
): SessionSynthesisProposal {
  const chunks = [...input.completedChunks].sort((a, b) => a.index - b.index);
  const incompleteCount =
    (input.incompleteChunkCount ?? 0) + (input.pendingTranscriptionCount ?? 0);

  if (chunks.length === 0) {
    const preview = input.transcriptPreview?.trim();
    const fallbackOverview = preview
      ? `Recording captured (${Math.round(input.activeDurationMs / 1000)}s). Transcript is preserved while structured analysis remains pending.`
      : `Recording saved (${Math.round(input.activeDurationMs / 1000)}s). Processing tasks remain pending and can be retried anytime.`;
    return {
      suggestedTitle: buildInitialListenSessionTitle(input.sessionType, input.startedAt),
      overview: fallbackOverview,
      summary: preview
        ? `${fallbackOverview}\n\nCaptured excerpt:\n${preview.slice(0, 600)}`
        : fallbackOverview,
      mainTopics: [],
      importantDiscussions: [],
      findings: [],
      decisions: [],
      actionItems: [],
      questions: [],
      referencedChunkIds: [],
    };
  }

  const allTopics = Array.from(
    new Set(chunks.flatMap((c) => c.structured.topics).filter(Boolean)),
  ).slice(0, 12);
  const topTopic = allTopics[0] ?? chunks[0].structured.title;
  const suggestedTitle = buildInitialListenSessionTitle(
    input.sessionType,
    input.startedAt,
    topTopic,
  );
  const chunkSummaries = chunks.map((c) => c.structured.summary).filter(Boolean);
  const incompleteNote =
    incompleteCount > 0
      ? ` (${incompleteCount} processing task${incompleteCount === 1 ? '' : 's'} still incomplete.)`
      : '';
  const overview = `${chunks[0].structured.summary}${incompleteNote}`.slice(0, 1800);
  const summary = chunkSummaries.join('\n\n').slice(0, 3800);

  return {
    suggestedTitle,
    overview: overview || suggestedTitle,
    summary: summary || overview || suggestedTitle,
    mainTopics: allTopics,
    importantDiscussions: chunks
      .map((c) => `${c.structured.title}: ${c.structured.summary}`)
      .slice(0, 12),
    findings: chunks.flatMap((c) => c.structured.keyPoints).slice(0, 16),
    decisions: chunks.flatMap((c) => c.structured.decisions).slice(0, 20),
    actionItems: chunks.flatMap((c) => c.structured.actionItems).slice(0, 20),
    questions: Array.from(new Set(chunks.flatMap((c) => c.structured.questions))).slice(0, 20),
    referencedChunkIds: chunks.map((c) => c.chunkId),
  };
}

export async function runListenSessionSynthesizerWorker(
  input: RunSessionSynthesizerInput,
  options: ListenWorkerRuntimeOptions = {},
): Promise<{
  synthesis: SessionSynthesisProposal;
  model: string;
  usedFallback: boolean;
}> {
  const sortedChunks = [...input.completedChunks].sort((a, b) => a.index - b.index);
  if (sortedChunks.length === 0) {
    return {
      synthesis: buildFallbackSessionSynthesis(input),
      model: 'none',
      usedFallback: true,
    };
  }

  const systemInstruction = loadListenPrompt('session_synthesizer');
  const validChunkIds = new Set(sortedChunks.map((c) => c.chunkId));
  const userPrompt = JSON.stringify({
    task: 'listen_session_synthesizer',
    sessionId: input.sessionId,
    sessionType: input.sessionType,
    startedAt: input.startedAt,
    endedAt: input.endedAt ?? null,
    activeDurationMs: input.activeDurationMs,
    incompleteChunkCount: input.incompleteChunkCount ?? 0,
    pendingTranscriptionCount: input.pendingTranscriptionCount ?? 0,
    completedChunks: sortedChunks.map((c) => ({
      chunkId: c.chunkId,
      index: c.index,
      startMs: c.startMs,
      endMs: c.endMs,
      title: c.structured.title,
      summary: c.structured.summary,
      keyPoints: c.structured.keyPoints,
      topics: c.structured.topics,
      entities: c.structured.entities,
      facts: c.structured.facts,
      decisions: c.structured.decisions,
      actionItems: c.structured.actionItems,
      questions: c.structured.questions,
      uncertainNotes: c.structured.uncertainNotes ?? [],
    })),
  });

  try {
    const { parsed, model } = await invokeListenStructuredWorker(
      {
        worker: 'listen_session_synthesizer',
        systemInstruction,
        userPrompt,
        maxOutputTokens: 4096,
      },
      options,
    );

    const validated = validateSessionSynthesisProposal(
      parsed,
      input.sessionId,
      validChunkIds,
    );
    if (!validated.ok) {
      return {
        synthesis: buildFallbackSessionSynthesis(input),
        model,
        usedFallback: true,
      };
    }

    const synthesis = validated.value;
    if (synthesis.referencedChunkIds.length === 0) {
      synthesis.referencedChunkIds = sortedChunks.map((c) => c.chunkId);
    }
    return {
      synthesis,
      model,
      usedFallback: false,
    };
  } catch {
    return {
      synthesis: buildFallbackSessionSynthesis(input),
      model: 'fallback',
      usedFallback: true,
    };
  }
}
