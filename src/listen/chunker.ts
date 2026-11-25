/**
 * MIRUO Listen — Phase 4 (L4) Incremental Contextual Segmenter
 * Browser-safe module (zero Node fs/path imports) that:
 *   - Buffers rolling chronological TranscriptPassage items with trailing context overlap
 *   - Evaluates semantic boundaries using topic shifts, speaker turns, pause gaps,
 *     and hard upper token/duration safety caps (never naive fixed-word splitting)
 *   - Locks ContextualChunk records deterministically (`lsn_chk_*`) and idempotently
 *     without duplicating existing chunks on retries
 */

import { estimateTextTokens } from '../lib/rateRouter.js';
import { type ListenAudioStoreAdapter } from './audioStore.js';
import {
  createListenDeterministicId,
  deriveListenSessionStatus,
  type ContextSegmentationProposal,
  type ListenSession,
  type ListenSessionType,
  type ProposedContextBoundary,
  type TranscriptPassage,
  validateContextSegmentationProposal,
} from './contracts.js';
import {
  type ListenPendingJob,
  type ListenSessionStoreAdapter,
  type StoredContextualChunkRecord,
} from './sessionStore.js';

// ---------------------------------------------------------------------------
// Limits & Configuration
// ---------------------------------------------------------------------------

export interface ChunkerLimits {
  minPassagesPerChunk: number;
  minChunkDurationMs: number;
  targetChunkDurationMs: number;
  maxChunkDurationMs: number;
  maxChunkTokens: number;
  pauseGapBoundaryMs: number;
  overlapPassageCount: number;
  overlapMaxTokens: number;
}

export const DEFAULT_CHUNKER_LIMITS: ChunkerLimits = {
  minPassagesPerChunk: 2,
  minChunkDurationMs: 45_000,
  targetChunkDurationMs: 180_000,
  maxChunkDurationMs: 420_000, // 7 minutes hard safety cap
  maxChunkTokens: 2_400, // hard token safety cap
  pauseGapBoundaryMs: 4_500, // 4.5s meaningful conversational pause
  overlapPassageCount: 2,
  overlapMaxTokens: 180,
};

export interface ContextSegmentationTransportInput {
  sessionId: string;
  sessionType: ListenSessionType;
  existingChunkSummaries: Array<{
    chunkId: string;
    index: number;
    title: string;
    startMs: number;
    endMs: number;
  }>;
  overlapPassages: TranscriptPassage[];
  candidatePassages: TranscriptPassage[];
  flushFinal: boolean;
  limits: ChunkerLimits;
}

export interface ContextSegmentationTransportResult {
  proposal: ContextSegmentationProposal;
  model?: string;
}

export type ContextSegmentationTransport = (
  input: ContextSegmentationTransportInput,
) => Promise<ContextSegmentationTransportResult>;

export interface IncrementalSegmenterOptions {
  userId: string;
  sessionId: string;
  sessionStore: ListenSessionStoreAdapter;
  audioStore?: ListenAudioStoreAdapter;
  transport?: ContextSegmentationTransport;
  limits?: Partial<ChunkerLimits>;
  onChunksCreated?: (chunks: StoredContextualChunkRecord[]) => void;
  onSessionUpdated?: (session: ListenSession) => void;
}

export interface IncrementalSegmentationResult {
  createdChunks: StoredContextualChunkRecord[];
  heldBackPassagesCount: number;
  usedFallbackHeuristic: boolean;
  session: ListenSession | null;
}

// ---------------------------------------------------------------------------
// Discourse & Formatting Helpers
// ---------------------------------------------------------------------------

const TOPIC_SHIFT_PATTERNS: readonly RegExp[] = [
  /\b(moving on to|next topic|switching gears|let'?s talk about|turning to|on another note|another topic|second point|third point|next question|to wrap up|in summary|let'?s move to)\b/i,
];

function endsWithCompleteThought(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return /[.!?]["')\]]*$/.test(trimmed);
}

function hasTopicShiftMarker(text: string): boolean {
  return TOPIC_SHIFT_PATTERNS.some((pattern) => pattern.test(text));
}

export function formatTimestampMmSs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function formatChunkTranscript(
  passages: readonly TranscriptPassage[],
  overlapPassages: readonly TranscriptPassage[] = [],
): string {
  const lines: string[] = [];
  if (overlapPassages.length > 0) {
    lines.push('[Prior Context Overlap]');
    for (const p of overlapPassages) {
      const speaker = p.speakerLabel ? `${p.speakerLabel}: ` : '';
      lines.push(`[${formatTimestampMmSs(p.startMs)}] ${speaker}${p.text.trim()}`);
    }
    lines.push('[Section Transcript]');
  }
  for (const p of passages) {
    const speaker = p.speakerLabel ? `${p.speakerLabel}: ` : '';
    const uncertainTag = p.confidence === 'uncertain' ? ' [uncertain]' : '';
    lines.push(`[${formatTimestampMmSs(p.startMs)}] ${speaker}${p.text.trim()}${uncertainTag}`);
  }
  return lines.join('\n').trim();
}

export function estimatePassagesTokens(passages: readonly TranscriptPassage[]): number {
  let total = 0;
  for (const p of passages) {
    total += estimateTextTokens(p.text) + 6;
  }
  return total;
}

function deriveHeuristicBoundaryTitle(
  passages: readonly TranscriptPassage[],
  index: number,
  reason: string,
): string {
  const firstMeaningful = passages.find((p) => p.text.trim().length > 0)?.text.trim() ?? '';
  if (!firstMeaningful) {
    return `Section ${index + 1}`;
  }
  const firstSentence = firstMeaningful.split(/(?<=[.!?])\s+/)[0] ?? firstMeaningful;
  const cleaned = firstSentence.replace(/[^\w\s,'-]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length >= 3) {
    const snippet = words.slice(0, 7).join(' ');
    return snippet.length > 56 ? `${snippet.slice(0, 53).trim()}...` : snippet;
  }
  return reason ? `${reason} (${index + 1})` : `Section ${index + 1}`;
}

// ---------------------------------------------------------------------------
// Uncovered Passage Discovery & Overlap Selection
// ---------------------------------------------------------------------------

export function selectTrailingOverlapPassages(
  priorPassages: readonly TranscriptPassage[],
  limits: ChunkerLimits = DEFAULT_CHUNKER_LIMITS,
): TranscriptPassage[] {
  if (priorPassages.length === 0 || limits.overlapPassageCount <= 0) {
    return [];
  }
  const selected: TranscriptPassage[] = [];
  let tokenBudget = 0;
  for (
    let i = priorPassages.length - 1;
    i >= 0 && selected.length < limits.overlapPassageCount;
    i--
  ) {
    const candidate = priorPassages[i];
    const tokens = estimateTextTokens(candidate.text) + 6;
    if (selected.length > 0 && tokenBudget + tokens > limits.overlapMaxTokens) {
      break;
    }
    selected.unshift(candidate);
    tokenBudget += tokens;
  }
  return selected;
}

export function findUncoveredPassages(
  allPassages: readonly TranscriptPassage[],
  existingChunks: readonly StoredContextualChunkRecord[],
): {
  uncoveredPassages: TranscriptPassage[];
  priorOverlapPassages: TranscriptPassage[];
} {
  const sortedPassages = [...allPassages].sort(
    (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
  );
  const coveredIds = new Set<string>();
  for (const chunk of existingChunks) {
    for (const pid of chunk.passageIds) {
      coveredIds.add(pid);
    }
  }

  const uncoveredPassages = sortedPassages.filter((p) => !coveredIds.has(p.passageId));
  if (existingChunks.length === 0) {
    return { uncoveredPassages, priorOverlapPassages: [] };
  }

  const sortedChunks = [...existingChunks].sort(
    (a, b) => a.index - b.index || a.startMs - b.startMs,
  );
  const lastChunk = sortedChunks[sortedChunks.length - 1];
  const passageById = new Map(sortedPassages.map((p) => [p.passageId, p]));
  const lastChunkPassages = lastChunk.passageIds
    .map((id) => passageById.get(id))
    .filter((p): p is TranscriptPassage => Boolean(p));

  return {
    uncoveredPassages,
    priorOverlapPassages: selectTrailingOverlapPassages(lastChunkPassages),
  };
}

// ---------------------------------------------------------------------------
// Semantic Boundary Detection & Heuristic Fallback
// ---------------------------------------------------------------------------

export interface BoundaryScore {
  score: number;
  reason: string;
}

/**
 * Scores how suitable it is to close a contextual chunk right AFTER `prev`
 * and open a new contextual chunk AT `next`.
 */
export function scoreSemanticBoundaryBetween(
  prev: TranscriptPassage,
  next: TranscriptPassage,
  accumulatedDurationMs: number,
  accumulatedTokens: number,
  limits: ChunkerLimits = DEFAULT_CHUNKER_LIMITS,
): BoundaryScore {
  let score = 0;
  const reasons: string[] = [];

  const gapMs = Math.max(0, next.startMs - prev.endMs);
  if (gapMs >= limits.pauseGapBoundaryMs) {
    score += 4;
    reasons.push(`pause gap (${Math.round(gapMs / 1000)}s)`);
  } else if (gapMs >= limits.pauseGapBoundaryMs * 0.5) {
    score += 1.5;
    reasons.push('brief pause');
  }

  if (prev.speakerLabel && next.speakerLabel && prev.speakerLabel !== next.speakerLabel) {
    score += 2;
    reasons.push(`speaker transition (${prev.speakerLabel} -> ${next.speakerLabel})`);
  }

  if (hasTopicShiftMarker(next.text)) {
    score += 4;
    reasons.push('topic transition phrase');
  }

  if (endsWithCompleteThought(prev.text)) {
    score += 1.5;
  } else {
    // Penalize splitting mid-sentence so fixed limits never chop mid-thought prematurely
    score -= 2.5;
  }

  if (accumulatedDurationMs >= limits.targetChunkDurationMs) {
    score += 2;
  }
  if (accumulatedTokens >= limits.maxChunkTokens * 0.75) {
    score += 2;
  }

  return {
    score,
    reason: reasons.length > 0 ? reasons.join(', ') : 'Topic continuity boundary',
  };
}

/**
 * Deterministic semantic segmenter used both as fallback when LLM segmentation fails
 * and to split any oversized LLM boundary that violates hard token/duration caps.
 */
export function buildHeuristicContextBoundaries(input: {
  passages: readonly TranscriptPassage[];
  priorOverlapPassages?: readonly TranscriptPassage[];
  limits?: Partial<ChunkerLimits>;
  startChunkIndex?: number;
}): ProposedContextBoundary[] {
  const limits: ChunkerLimits = { ...DEFAULT_CHUNKER_LIMITS, ...input.limits };
  const passages = [...input.passages].sort(
    (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
  );
  if (passages.length === 0) return [];

  const boundaries: ProposedContextBoundary[] = [];
  let groupStartIdx = 0;
  let prevGroupPassages: TranscriptPassage[] = [...(input.priorOverlapPassages ?? [])];

  const flushGroup = (endIdxInclusive: number, reason: string) => {
    const slice = passages.slice(groupStartIdx, endIdxInclusive + 1);
    if (slice.length === 0) return;
    const overlap = selectTrailingOverlapPassages(prevGroupPassages, limits);
    const startMs = slice[0].startMs;
    const endMs = Math.max(startMs, slice[slice.length - 1].endMs);
    const boundaryIdx = (input.startChunkIndex ?? 0) + boundaries.length;

    boundaries.push({
      title: deriveHeuristicBoundaryTitle(slice, boundaryIdx, reason),
      passageIds: slice.map((p) => p.passageId),
      overlapPassageIds: overlap.map((p) => p.passageId),
      boundaryReason: reason || 'Topic continuity boundary',
      startMs,
      endMs,
    });
    prevGroupPassages = slice;
    groupStartIdx = endIdxInclusive + 1;
  };

  while (groupStartIdx < passages.length) {
    let bestNaturalCutIdx = -1;
    let bestNaturalScore = -Infinity;
    let bestNaturalReason = 'Topic continuity boundary';

    let tokens = 0;
    const startMs = passages[groupStartIdx].startMs;

    for (let i = groupStartIdx; i < passages.length; i++) {
      const current = passages[i];
      tokens += estimateTextTokens(current.text) + 6;
      const durationMs = Math.max(0, current.endMs - startMs);
      const countInGroup = i - groupStartIdx + 1;

      if (i === passages.length - 1) {
        flushGroup(i, 'Session segment completion');
        break;
      }

      const next = passages[i + 1];
      const nextTokens = estimateTextTokens(next.text) + 6;
      const nextDurationMs = Math.max(0, next.endMs - startMs);

      const boundaryEval = scoreSemanticBoundaryBetween(
        current,
        next,
        durationMs,
        tokens,
        limits,
      );

      // Track best natural cut point inside this window in case we later hit a hard cap
      if (countInGroup >= 1 && boundaryEval.score >= bestNaturalScore) {
        bestNaturalScore = boundaryEval.score;
        bestNaturalCutIdx = i;
        bestNaturalReason = boundaryEval.reason;
      }

      const meetsMinimum =
        countInGroup >= limits.minPassagesPerChunk &&
        (durationMs >= limits.minChunkDurationMs ||
          boundaryEval.score >= 5.5 ||
          tokens >= limits.maxChunkTokens * 0.5);

      const strongSemanticBreak =
        meetsMinimum &&
        boundaryEval.score >= 4 &&
        endsWithCompleteThought(current.text);

      if (strongSemanticBreak) {
        flushGroup(i, boundaryEval.reason);
        break;
      }

      // Hard upper safety caps: snap back to best natural boundary rather than slicing mid-thought
      const wouldExceedHardCap =
        tokens + nextTokens > limits.maxChunkTokens ||
        nextDurationMs > limits.maxChunkDurationMs;

      if (wouldExceedHardCap) {
        if (bestNaturalCutIdx >= groupStartIdx && bestNaturalScore > -2) {
          flushGroup(
            bestNaturalCutIdx,
            `${bestNaturalReason}; bounded before safety cap`,
          );
        } else {
          flushGroup(i, 'Safety capacity boundary at natural passage end');
        }
        break;
      }
    }
  }

  return boundaries;
}

// ---------------------------------------------------------------------------
// Boundary Validation, Coverage Repair & Deterministic Chunk Materialization
// ---------------------------------------------------------------------------

/**
 * Validates LLM segmentation output, enforces hard upper token/duration caps,
 * and guarantees every passage in `candidatePassages` is covered chronologically
 * with zero duplicates or dropped passages.
 */
export function validateAndRepairBoundaries(params: {
  rawProposal: unknown;
  candidatePassages: readonly TranscriptPassage[];
  priorOverlapPassages?: readonly TranscriptPassage[];
  limits?: Partial<ChunkerLimits>;
  startChunkIndex?: number;
}): { boundaries: ProposedContextBoundary[]; repaired: boolean } {
  const limits: ChunkerLimits = { ...DEFAULT_CHUNKER_LIMITS, ...params.limits };
  const sortedPassages = [...params.candidatePassages].sort(
    (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
  );
  if (sortedPassages.length === 0) {
    return { boundaries: [], repaired: false };
  }

  const passageById = new Map(sortedPassages.map((p) => [p.passageId, p]));
  const validIds = new Set(sortedPassages.map((p) => p.passageId));
  const validated = validateContextSegmentationProposal(params.rawProposal, validIds);

  if (!validated.ok) {
    return {
      boundaries: buildHeuristicContextBoundaries({
        passages: sortedPassages,
        priorOverlapPassages: params.priorOverlapPassages,
        limits,
        startChunkIndex: params.startChunkIndex,
      }),
      repaired: true,
    };
  }

  const assigned = new Set<string>();
  const finalBoundaries: ProposedContextBoundary[] = [];
  let prevPassages: TranscriptPassage[] = [...(params.priorOverlapPassages ?? [])];
  let repaired = false;

  const priorOverlapIds = new Set((params.priorOverlapPassages ?? []).map((p) => p.passageId));

  for (const rawB of validated.value.boundaries) {
    const uniquePassages = rawB.passageIds
      .filter((id) => {
        if (assigned.has(id)) {
          repaired = true;
          return false;
        }
        return passageById.has(id);
      })
      .map((id) => passageById.get(id)!)
      .sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));

    if (uniquePassages.length === 0) {
      repaired = true;
      continue;
    }

    for (const p of uniquePassages) {
      assigned.add(p.passageId);
    }

    const totalTokens = estimatePassagesTokens(uniquePassages);
    const totalDuration = Math.max(
      0,
      uniquePassages[uniquePassages.length - 1].endMs - uniquePassages[0].startMs,
    );

    if (totalTokens > limits.maxChunkTokens || totalDuration > limits.maxChunkDurationMs) {
      repaired = true;
      const splitSubBoundaries = buildHeuristicContextBoundaries({
        passages: uniquePassages,
        priorOverlapPassages: prevPassages,
        limits,
        startChunkIndex: (params.startChunkIndex ?? 0) + finalBoundaries.length,
      });
      for (const sub of splitSubBoundaries) {
        finalBoundaries.push(sub);
      }
      prevPassages = uniquePassages;
      continue;
    }

    const validOverlapIds = rawB.overlapPassageIds.filter(
      (id) => priorOverlapIds.has(id) || prevPassages.some((p) => p.passageId === id),
    );
    const overlapIds =
      validOverlapIds.length > 0
        ? validOverlapIds
        : selectTrailingOverlapPassages(prevPassages, limits).map((p) => p.passageId);

    const startMs = uniquePassages[0].startMs;
    const endMs = Math.max(startMs, uniquePassages[uniquePassages.length - 1].endMs);

    finalBoundaries.push({
      title: rawB.title,
      passageIds: uniquePassages.map((p) => p.passageId),
      overlapPassageIds: overlapIds,
      boundaryReason: rawB.boundaryReason,
      startMs,
      endMs,
    });
    prevPassages = uniquePassages;
  }

  // Ensure zero dropped passages if LLM omitted any tail/middle passages
  const missingPassages = sortedPassages.filter((p) => !assigned.has(p.passageId));
  if (missingPassages.length > 0) {
    repaired = true;
    const tailBoundaries = buildHeuristicContextBoundaries({
      passages: missingPassages,
      priorOverlapPassages: prevPassages,
      limits,
      startChunkIndex: (params.startChunkIndex ?? 0) + finalBoundaries.length,
    });
    finalBoundaries.push(...tailBoundaries);
  }

  if (finalBoundaries.length === 0) {
    return {
      boundaries: buildHeuristicContextBoundaries({
        passages: sortedPassages,
        priorOverlapPassages: params.priorOverlapPassages,
        limits,
        startChunkIndex: params.startChunkIndex,
      }),
      repaired: true,
    };
  }

  return { boundaries: finalBoundaries, repaired };
}

/**
 * Converts validated `ProposedContextBoundary[]` into deterministic `StoredContextualChunkRecord[]`.
 * Idempotent: if an existing chunk already covers the same passage span, preserves the existing
 * chunk record (including its `status`, `structured`, and `retryCount`) without duplicating.
 */
export function materializeContextualChunks(params: {
  sessionId: string;
  boundaries: readonly ProposedContextBoundary[];
  allPassages: readonly TranscriptPassage[];
  existingChunks: readonly StoredContextualChunkRecord[];
}): {
  newChunks: StoredContextualChunkRecord[];
  allChunks: StoredContextualChunkRecord[];
} {
  const passageById = new Map(params.allPassages.map((p) => [p.passageId, p]));
  const existingSorted = [...params.existingChunks].sort(
    (a, b) => a.index - b.index || a.startMs - b.startMs,
  );
  const existingById = new Map(existingSorted.map((c) => [c.chunkId, c]));
  const claimedPassageIds = new Set<string>();
  for (const chunk of existingSorted) {
    for (const pid of chunk.passageIds) {
      claimedPassageIds.add(pid);
    }
  }

  const newChunks: StoredContextualChunkRecord[] = [];
  let nextIndex =
    existingSorted.length > 0
      ? Math.max(...existingSorted.map((c) => c.index)) + 1
      : 0;

  for (const boundary of params.boundaries) {
    const cleanPassageIds = boundary.passageIds.filter((pid) => passageById.has(pid));
    if (cleanPassageIds.length === 0) continue;

    // Idempotent deduplication: skip if majority/any passages are already in an existing chunk
    const alreadyClaimedCount = cleanPassageIds.filter((pid) => claimedPassageIds.has(pid)).length;
    if (alreadyClaimedCount === cleanPassageIds.length || alreadyClaimedCount > 0) {
      // Only create a chunk for truly unclaimed passages if partially overlapping
      const unclaimedOnly = cleanPassageIds.filter((pid) => !claimedPassageIds.has(pid));
      if (unclaimedOnly.length === 0) {
        continue;
      }
      const chunkSeed = `${params.sessionId}:${unclaimedOnly[0]}:${unclaimedOnly[unclaimedOnly.length - 1]}`;
      const chunkId = createListenDeterministicId('chunk', chunkSeed);
      if (existingById.has(chunkId)) continue;

      const chunkPassages = unclaimedOnly
        .map((id) => passageById.get(id)!)
        .sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));
      const overlapPassages = boundary.overlapPassageIds
        .map((id) => passageById.get(id))
        .filter((p): p is TranscriptPassage => Boolean(p));
      const segmentIds = Array.from(new Set(chunkPassages.map((p) => p.segmentId)));
      const startMs = chunkPassages[0].startMs;
      const endMs = Math.max(startMs, chunkPassages[chunkPassages.length - 1].endMs);

      const record: StoredContextualChunkRecord = {
        chunkId,
        sessionId: params.sessionId,
        index: nextIndex++,
        title: boundary.title,
        startMs,
        endMs,
        passageIds: chunkPassages.map((p) => p.passageId),
        segmentIds,
        transcript: formatChunkTranscript(chunkPassages, overlapPassages),
        status: 'pending',
        retryCount: 0,
        ...(overlapPassages.length > 0
          ? { overlapPassageIds: overlapPassages.map((p) => p.passageId) }
          : {}),
      };
      newChunks.push(record);
      existingById.set(chunkId, record);
      for (const pid of record.passageIds) claimedPassageIds.add(pid);
      continue;
    }

    const chunkSeed = `${params.sessionId}:${cleanPassageIds[0]}:${cleanPassageIds[cleanPassageIds.length - 1]}`;
    const chunkId = createListenDeterministicId('chunk', chunkSeed);
    if (existingById.has(chunkId)) {
      continue;
    }

    const chunkPassages = cleanPassageIds
      .map((id) => passageById.get(id)!)
      .sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));
    const overlapPassages = boundary.overlapPassageIds
      .map((id) => passageById.get(id))
      .filter((p): p is TranscriptPassage => Boolean(p));
    const segmentIds = Array.from(new Set(chunkPassages.map((p) => p.segmentId)));
    const startMs = Math.min(boundary.startMs, chunkPassages[0].startMs);
    const endMs = Math.max(boundary.endMs, chunkPassages[chunkPassages.length - 1].endMs);

    const record: StoredContextualChunkRecord = {
      chunkId,
      sessionId: params.sessionId,
      index: nextIndex++,
      title: boundary.title,
      startMs,
      endMs,
      passageIds: chunkPassages.map((p) => p.passageId),
      segmentIds,
      transcript: formatChunkTranscript(chunkPassages, overlapPassages),
      status: 'pending',
      retryCount: 0,
      ...(overlapPassages.length > 0
        ? { overlapPassageIds: overlapPassages.map((p) => p.passageId) }
        : {}),
    };

    newChunks.push(record);
    existingById.set(chunkId, record);
    for (const pid of record.passageIds) {
      claimedPassageIds.add(pid);
    }
  }

  const allChunks = [...existingSorted, ...newChunks].sort(
    (a, b) => a.index - b.index || a.startMs - b.startMs,
  );
  return { newChunks, allChunks };
}

// ---------------------------------------------------------------------------
// Default Browser Fetch Transport for Context Segmentation
// ---------------------------------------------------------------------------

export const fetchContextSegmentationTransport: ContextSegmentationTransport = async (input) => {
  const response = await fetch('/api/listen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'segment_context',
      sessionId: input.sessionId,
      sessionType: input.sessionType,
      existingChunkSummaries: input.existingChunkSummaries,
      overlapPassages: input.overlapPassages,
      candidatePassages: input.candidatePassages,
      flushFinal: input.flushFinal,
      limits: input.limits,
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    proposal?: ContextSegmentationProposal;
    model?: string;
    error?: string;
  };
  if (!response.ok || !payload.proposal) {
    throw new Error(payload.error || 'Contextual segmentation request failed.');
  }
  return {
    proposal: payload.proposal,
    model: payload.model,
  };
};

// ---------------------------------------------------------------------------
// Incremental Contextual Segmenter Orchestrator
// ---------------------------------------------------------------------------

export class IncrementalContextSegmenter {
  private readonly userId: string;
  private readonly sessionId: string;
  private readonly sessionStore: ListenSessionStoreAdapter;
  private readonly audioStore?: ListenAudioStoreAdapter;
  private readonly transport: ContextSegmentationTransport;
  private readonly limits: ChunkerLimits;
  private readonly onChunksCreated?: (chunks: StoredContextualChunkRecord[]) => void;
  private readonly onSessionUpdated?: (session: ListenSession) => void;
  private inFlight: Promise<IncrementalSegmentationResult> | null = null;

  constructor(options: IncrementalSegmenterOptions) {
    this.userId = options.userId;
    this.sessionId = options.sessionId;
    this.sessionStore = options.sessionStore;
    this.audioStore = options.audioStore;
    this.transport = options.transport ?? fetchContextSegmentationTransport;
    this.limits = { ...DEFAULT_CHUNKER_LIMITS, ...options.limits };
    this.onChunksCreated = options.onChunksCreated;
    this.onSessionUpdated = options.onSessionUpdated;
  }

  /**
   * Evaluates buffered uncovered passages and locks new `ContextualChunk` records
   * whenever enough semantic context has accumulated (or immediately when `flushFinal: true`).
   */
  public async segmentIncremental(options: {
    flushFinal?: boolean;
    nowIso?: string;
  } = {}): Promise<IncrementalSegmentationResult> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const op = this.runSegmentation(options);
    this.inFlight = op;
    try {
      return await op;
    } finally {
      this.inFlight = null;
    }
  }

  private async runSegmentation(options: {
    flushFinal?: boolean;
    nowIso?: string;
  }): Promise<IncrementalSegmentationResult> {
    const flushFinal = Boolean(options.flushFinal);
    const nowIso = options.nowIso ?? new Date().toISOString();

    const session = await this.sessionStore.getSession(this.sessionId, this.userId);
    if (!session) {
      return {
        createdChunks: [],
        heldBackPassagesCount: 0,
        usedFallbackHeuristic: false,
        session: null,
      };
    }

    const allPassages = await this.sessionStore.listPassages(this.sessionId);
    const existingChunks = await this.sessionStore.listChunks(this.sessionId);
    const { uncoveredPassages, priorOverlapPassages } = findUncoveredPassages(
      allPassages,
      existingChunks,
    );

    if (uncoveredPassages.length === 0) {
      return {
        createdChunks: [],
        heldBackPassagesCount: 0,
        usedFallbackHeuristic: false,
        session,
      };
    }

    const totalDurationMs = Math.max(
      0,
      uncoveredPassages[uncoveredPassages.length - 1].endMs - uncoveredPassages[0].startMs,
    );
    const totalTokens = estimatePassagesTokens(uncoveredPassages);

    // While recording continues, buffer until we have enough material for a coherent chunk
    if (!flushFinal) {
      const hasEnoughPassages = uncoveredPassages.length >= this.limits.minPassagesPerChunk;
      const hasEnoughDuration = totalDurationMs >= this.limits.minChunkDurationMs;
      const hasEnoughTokens = totalTokens >= Math.round(this.limits.maxChunkTokens * 0.45);
      const hasTopicShift = uncoveredPassages.some((p, idx) => idx > 0 && hasTopicShiftMarker(p.text));
      const hasLongPause = uncoveredPassages.some(
        (p, idx) =>
          idx > 0 &&
          p.startMs - uncoveredPassages[idx - 1].endMs >= this.limits.pauseGapBoundaryMs,
      );

      if (!hasEnoughPassages || (!hasEnoughDuration && !hasEnoughTokens && !hasTopicShift && !hasLongPause)) {
        return {
          createdChunks: [],
          heldBackPassagesCount: uncoveredPassages.length,
          usedFallbackHeuristic: false,
          session,
        };
      }
    }

    // While actively recording, keep trailing unfinished thought in buffer unless flushFinal
    let candidatePassages = uncoveredPassages;
    let heldBackPassagesCount = 0;
    if (!flushFinal && uncoveredPassages.length > this.limits.minPassagesPerChunk) {
      const last = uncoveredPassages[uncoveredPassages.length - 1];
      const prev = uncoveredPassages[uncoveredPassages.length - 2];
      const trailingGapMs = last.startMs - prev.endMs;
      if (
        !endsWithCompleteThought(last.text) &&
        trailingGapMs < this.limits.pauseGapBoundaryMs &&
        totalTokens < this.limits.maxChunkTokens * 0.8
      ) {
        candidatePassages = uncoveredPassages.slice(0, -1);
        heldBackPassagesCount = 1;
      }
    }

    let rawProposal: unknown;
    let usedFallbackHeuristic = false;
    try {
      const transportResult = await this.transport({
        sessionId: this.sessionId,
        sessionType: session.type,
        existingChunkSummaries: existingChunks.map((c) => ({
          chunkId: c.chunkId,
          index: c.index,
          title: c.title,
          startMs: c.startMs,
          endMs: c.endMs,
        })),
        overlapPassages: priorOverlapPassages,
        candidatePassages,
        flushFinal,
        limits: this.limits,
      });
      rawProposal = transportResult.proposal;
    } catch {
      usedFallbackHeuristic = true;
      rawProposal = {
        boundaries: buildHeuristicContextBoundaries({
          passages: candidatePassages,
          priorOverlapPassages,
          limits: this.limits,
          startChunkIndex: existingChunks.length,
        }),
      } satisfies ContextSegmentationProposal;
    }

    const { boundaries, repaired } = validateAndRepairBoundaries({
      rawProposal,
      candidatePassages,
      priorOverlapPassages,
      limits: this.limits,
      startChunkIndex: existingChunks.length,
    });
    if (repaired) {
      usedFallbackHeuristic = true;
    }

    // If recording is still active and the final LLM boundary was too tiny without a break,
    // we still lock what was validated unless flushFinal is false & only 1 tiny passage exists.
    const { newChunks, allChunks } = materializeContextualChunks({
      sessionId: this.sessionId,
      boundaries,
      allPassages,
      existingChunks,
    });

    if (newChunks.length === 0) {
      return {
        createdChunks: [],
        heldBackPassagesCount,
        usedFallbackHeuristic,
        session,
      };
    }

    await this.sessionStore.upsertChunks(newChunks);

    // Enqueue idempotent structure_chunk jobs for every new chunk
    for (const chunk of newChunks) {
      const jobId = createListenDeterministicId('chunk', `job:${this.sessionId}:${chunk.chunkId}`);
      const job: ListenPendingJob = {
        jobId,
        sessionId: this.sessionId,
        userId: this.userId,
        kind: 'structure_chunk',
        targetId: chunk.chunkId,
        status: 'pending',
        attempts: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await this.sessionStore.upsertPendingJob(job);
    }

    const updatedSession = await this.syncSessionAfterChunking(
      session,
      allChunks,
      nowIso,
    );
    this.onChunksCreated?.(newChunks);
    this.onSessionUpdated?.(updatedSession);

    return {
      createdChunks: newChunks,
      heldBackPassagesCount,
      usedFallbackHeuristic,
      session: updatedSession,
    };
  }

  private async syncSessionAfterChunking(
    session: ListenSession,
    allChunks: readonly StoredContextualChunkRecord[],
    nowIso: string,
  ): Promise<ListenSession> {
    const segments = this.audioStore
      ? await this.audioStore.listSessionSegments(this.sessionId)
      : [];
    const pendingTranscriptions = segments.filter(
      (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
    ).length;
    const failedTranscriptions = segments.filter(
      (s) => s.transcriptionStatus === 'failed',
    ).length;

    const pendingChunks = allChunks.filter(
      (c) => c.status === 'pending' || c.status === 'running',
    ).length;
    const failedChunks = allChunks.filter((c) => c.status === 'failed').length;

    const nextStatus = deriveListenSessionStatus({
      isRecording: session.status === 'recording',
      pendingTranscriptionCount: pendingTranscriptions,
      failedTranscriptionCount: failedTranscriptions,
      pendingChunkCount: pendingChunks,
      failedChunkCount: failedChunks,
      hasCompletedSynthesis: Boolean(session.summary.trim()),
    });

    const updated: ListenSession = {
      ...session,
      chunkIds: allChunks.map((c) => c.chunkId),
      status: nextStatus,
      pendingTasksCount: pendingTranscriptions + pendingChunks,
      failedTasksCount: failedTranscriptions + failedChunks,
      updatedAt: nowIso,
    };

    await this.sessionStore.saveSession(updated);
    return updated;
  }
}
