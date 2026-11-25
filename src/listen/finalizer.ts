/**
 * MIRUO Listen — Phase 4 (L4) Chunk Structuring Queue, Session Finalizer & Status State Machine
 * Browser-safe module (zero Node fs/path imports) that:
 *   - Processes completed ContextualChunks asynchronously into StructuredChunkMemory
 *   - Computes live processing status (recording -> transcribing -> structuring -> finalizing -> ready | partial)
 *   - Allows immediate finalization on Stop even when background jobs remain pending/failed
 *   - Supports "Retry incomplete tasks" on partial sessions without duplicating completed chunks
 */

import { type ListenAudioStoreAdapter } from './audioStore.js';
import {
  IncrementalContextSegmenter,
  type ContextSegmentationTransport,
} from './chunker.js';
import {
  buildInitialListenSessionTitle,
  createListenDeterministicId,
  deriveListenSessionStatus,
  type ContextualChunk,
  type ListenSession,
  type ListenSessionType,
  type SessionSynthesisProposal,
  type StructuredChunkMemory,
  type TranscriptPassage,
  validateSessionSynthesisProposal,
  validateStructuredChunkProposal,
} from './contracts.js';
import { type ListenTranscriptionPipelineQueue } from './pipelineQueue.js';
import {
  type ListenPendingJob,
  type ListenSessionStoreAdapter,
  type StoredContextualChunkRecord,
} from './sessionStore.js';

// ---------------------------------------------------------------------------
// Transport Interfaces & Browser Defaults
// ---------------------------------------------------------------------------

export interface ChunkStructuringTransportInput {
  sessionId: string;
  sessionType: ListenSessionType;
  chunk: Pick<
    ContextualChunk,
    'chunkId' | 'sessionId' | 'index' | 'title' | 'startMs' | 'endMs' | 'passageIds'
  >;
  passages: TranscriptPassage[];
  overlapPassages: TranscriptPassage[];
}

export interface ChunkStructuringTransportResult {
  structured: StructuredChunkMemory;
  model?: string;
}

export type ChunkStructuringTransport = (
  input: ChunkStructuringTransportInput,
) => Promise<ChunkStructuringTransportResult>;

export interface SessionSynthesisTransportInput {
  sessionId: string;
  sessionType: ListenSessionType;
  startedAt: string;
  endedAt: string | null;
  activeDurationMs: number;
  completedChunks: Array<{
    chunkId: string;
    index: number;
    startMs: number;
    endMs: number;
    structured: StructuredChunkMemory;
  }>;
  incompleteChunkCount: number;
  pendingTranscriptionCount: number;
  transcriptPreview?: string;
}

export interface SessionSynthesisTransportResult {
  synthesis: SessionSynthesisProposal;
  model?: string;
  usedFallback?: boolean;
}

export type SessionSynthesisTransport = (
  input: SessionSynthesisTransportInput,
) => Promise<SessionSynthesisTransportResult>;

export const fetchChunkStructuringTransport: ChunkStructuringTransport = async (input) => {
  const response = await fetch('/api/listen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'structure_chunk',
      sessionId: input.sessionId,
      sessionType: input.sessionType,
      chunk: input.chunk,
      passages: input.passages,
      overlapPassages: input.overlapPassages,
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    structured?: StructuredChunkMemory;
    model?: string;
    error?: string;
  };
  if (!response.ok || !payload.structured) {
    throw new Error(payload.error || 'Chunk structuring request failed.');
  }
  return {
    structured: payload.structured,
    model: payload.model,
  };
};

export const fetchSessionSynthesisTransport: SessionSynthesisTransport = async (input) => {
  const response = await fetch('/api/listen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'synthesize_session',
      ...input,
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    synthesis?: SessionSynthesisProposal;
    model?: string;
    usedFallback?: boolean;
    error?: string;
  };
  if (!response.ok || !payload.synthesis) {
    throw new Error(payload.error || 'Session synthesis request failed.');
  }
  return {
    synthesis: payload.synthesis,
    model: payload.model,
    usedFallback: payload.usedFallback,
  };
};

// ---------------------------------------------------------------------------
// Heuristic Partial Synthesis Fallback (Browser-Safe)
// ---------------------------------------------------------------------------

export function buildHeuristicPartialSynthesis(params: {
  session: ListenSession;
  completedChunks: readonly StoredContextualChunkRecord[];
  passages: readonly TranscriptPassage[];
  incompleteCount: number;
}): SessionSynthesisProposal {
  const sortedChunks = [...params.completedChunks]
    .filter((c): c is StoredContextualChunkRecord & { structured: StructuredChunkMemory } =>
      Boolean(c.structured),
    )
    .sort((a, b) => a.index - b.index || a.startMs - b.startMs);

  if (sortedChunks.length === 0) {
    const preview = params.passages
      .slice(0, 6)
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join(' ');
    const durationSec = Math.round(params.session.activeDurationMs / 1_000);
    const overview = preview
      ? `Captured ${durationSec}s of audio. Structured synthesis is pending while background processing completes.`
      : `Captured ${durationSec}s of audio. Original recording is preserved and ready to process.`;
    return {
      suggestedTitle: buildInitialListenSessionTitle(params.session.type, params.session.startedAt),
      overview,
      summary: preview ? `${overview}\n\nTranscript preview: ${preview.slice(0, 500)}` : overview,
      mainTopics: [],
      importantDiscussions: [],
      findings: [],
      decisions: [],
      actionItems: [],
      questions: [],
      referencedChunkIds: [],
    };
  }

  const topics = Array.from(
    new Set(sortedChunks.flatMap((c) => c.structured.topics).filter(Boolean)),
  ).slice(0, 12);
  const topicHint = topics[0] ?? sortedChunks[0].structured.title;
  const suggestedTitle = buildInitialListenSessionTitle(
    params.session.type,
    params.session.startedAt,
    topicHint,
  );
  const incompleteNote =
    params.incompleteCount > 0
      ? ` (${params.incompleteCount} task${params.incompleteCount === 1 ? '' : 's'} still incomplete.)`
      : '';
  const overview = `${sortedChunks[0].structured.summary}${incompleteNote}`.slice(0, 1800);
  const summary = sortedChunks
    .map((c) => c.structured.summary)
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 3800);

  return {
    suggestedTitle,
    overview: overview || suggestedTitle,
    summary: summary || overview || suggestedTitle,
    mainTopics: topics,
    importantDiscussions: sortedChunks
      .map((c) => `${c.structured.title}: ${c.structured.summary}`)
      .slice(0, 12),
    findings: sortedChunks.flatMap((c) => c.structured.keyPoints).slice(0, 16),
    decisions: sortedChunks.flatMap((c) => c.structured.decisions).slice(0, 20),
    actionItems: sortedChunks.flatMap((c) => c.structured.actionItems).slice(0, 20),
    questions: Array.from(new Set(sortedChunks.flatMap((c) => c.structured.questions))).slice(0, 20),
    referencedChunkIds: sortedChunks.map((c) => c.chunkId),
  };
}

// ---------------------------------------------------------------------------
// Live Session Status Synchronization Helper
// ---------------------------------------------------------------------------

export async function syncListenSessionStatus(params: {
  userId: string;
  sessionId: string;
  sessionStore: ListenSessionStoreAdapter;
  audioStore?: ListenAudioStoreAdapter;
  isFinalizing?: boolean;
  nowIso?: string;
}): Promise<ListenSession | null> {
  const session = await params.sessionStore.getSession(params.sessionId, params.userId);
  if (!session) return null;

  const segments = params.audioStore
    ? await params.audioStore.listSessionSegments(params.sessionId)
    : [];
  const chunks = await params.sessionStore.listChunks(params.sessionId);

  const pendingTranscriptions = segments.filter(
    (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
  ).length;
  const failedTranscriptions = segments.filter(
    (s) => s.transcriptionStatus === 'failed',
  ).length;

  const pendingChunks = chunks.filter(
    (c) => c.status === 'pending' || c.status === 'running',
  ).length;
  const failedChunks = chunks.filter((c) => c.status === 'failed').length;

  const nextStatus = deriveListenSessionStatus({
    isRecording: session.status === 'recording',
    pendingTranscriptionCount: pendingTranscriptions,
    failedTranscriptionCount: failedTranscriptions,
    pendingChunkCount: pendingChunks,
    failedChunkCount: failedChunks,
    isFinalizing: params.isFinalizing,
    hasCompletedSynthesis:
      Boolean(session.summary.trim()) &&
      chunks.length > 0 &&
      chunks.every((c) => c.status === 'completed' && Boolean(c.structured)),
  });

  const updated: ListenSession = {
    ...session,
    chunkIds: chunks.map((c) => c.chunkId),
    status: nextStatus,
    pendingTasksCount: pendingTranscriptions + pendingChunks,
    failedTasksCount: failedTranscriptions + failedChunks,
    updatedAt: params.nowIso ?? new Date().toISOString(),
  };

  await params.sessionStore.saveSession(updated);
  return updated;
}

// ---------------------------------------------------------------------------
// Asynchronous Chunk Structuring Queue
// ---------------------------------------------------------------------------

export interface ChunkQueueOptions {
  userId: string;
  sessionId: string;
  sessionStore: ListenSessionStoreAdapter;
  audioStore?: ListenAudioStoreAdapter;
  transport?: ChunkStructuringTransport;
  maxRetries?: number;
  baseBackoffMs?: number;
  onChunkStructured?: (chunk: StoredContextualChunkRecord) => void;
  onSessionUpdated?: (session: ListenSession) => void;
}

export interface ChunkProcessResult {
  status: 'processed' | 'idle' | 'failed';
  chunkId?: string;
  model?: string;
  error?: string;
}

export class ListenChunkStructuringQueue {
  private readonly userId: string;
  private readonly sessionId: string;
  private readonly sessionStore: ListenSessionStoreAdapter;
  private readonly audioStore?: ListenAudioStoreAdapter;
  private readonly transport: ChunkStructuringTransport;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly onChunkStructured?: (chunk: StoredContextualChunkRecord) => void;
  private readonly onSessionUpdated?: (session: ListenSession) => void;
  private readonly retryAfterByChunkId = new Map<string, number>();

  constructor(options: ChunkQueueOptions) {
    this.userId = options.userId;
    this.sessionId = options.sessionId;
    this.sessionStore = options.sessionStore;
    this.audioStore = options.audioStore;
    this.transport = options.transport ?? fetchChunkStructuringTransport;
    this.maxRetries = Math.max(1, options.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(100, options.baseBackoffMs ?? 1_000);
    this.onChunkStructured = options.onChunkStructured;
    this.onSessionUpdated = options.onSessionUpdated;
  }

  public async processNext(nowMs: number = Date.now()): Promise<ChunkProcessResult> {
    const session = await this.sessionStore.getSession(this.sessionId, this.userId);
    if (!session) return { status: 'idle' };

    const chunks = await this.sessionStore.listChunks(this.sessionId);
    const jobs = await this.sessionStore.listPendingJobs(this.sessionId);
    const jobByChunkId = new Map(
      jobs.filter((j) => j.kind === 'structure_chunk').map((j) => [j.targetId, j]),
    );

    const candidate = chunks.find((chunk) => {
      // Idempotency: never re-process an already completed & structured chunk
      if (chunk.status === 'completed' && chunk.structured) return false;
      const retryFloor = this.retryAfterByChunkId.get(chunk.chunkId) ?? 0;
      if (nowMs < retryFloor) return false;
      const job = jobByChunkId.get(chunk.chunkId);
      const attempts = job?.attempts ?? chunk.retryCount;
      return attempts < this.maxRetries;
    });

    if (!candidate) {
      return { status: 'idle' };
    }

    const nowIso = new Date(nowMs).toISOString();
    const jobId = createListenDeterministicId('chunk', `job:${this.sessionId}:${candidate.chunkId}`);
    const existingJob = jobByChunkId.get(candidate.chunkId);
    const attemptNumber = (existingJob?.attempts ?? candidate.retryCount) + 1;

    const runningChunk: StoredContextualChunkRecord = {
      ...candidate,
      status: 'running',
      retryCount: attemptNumber,
    };
    await this.sessionStore.upsertChunks([runningChunk]);
    await this.sessionStore.upsertPendingJob({
      jobId,
      sessionId: this.sessionId,
      userId: this.userId,
      kind: 'structure_chunk',
      targetId: candidate.chunkId,
      status: 'running',
      attempts: attemptNumber,
      createdAt: existingJob?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });

    const syncedBefore = await syncListenSessionStatus({
      userId: this.userId,
      sessionId: this.sessionId,
      sessionStore: this.sessionStore,
      audioStore: this.audioStore,
      nowIso,
    });
    if (syncedBefore) {
      this.onSessionUpdated?.(syncedBefore);
    }

    try {
      const allPassages = await this.sessionStore.listPassages(this.sessionId);
      const passageById = new Map(allPassages.map((p) => [p.passageId, p]));
      const chunkPassages = candidate.passageIds
        .map((id) => passageById.get(id))
        .filter((p): p is TranscriptPassage => Boolean(p));
      const overlapPassages = (candidate.overlapPassageIds ?? [])
        .map((id) => passageById.get(id))
        .filter((p): p is TranscriptPassage => Boolean(p));

      const response = await this.transport({
        sessionId: this.sessionId,
        sessionType: session.type,
        chunk: {
          chunkId: candidate.chunkId,
          sessionId: candidate.sessionId,
          index: candidate.index,
          title: candidate.title,
          startMs: candidate.startMs,
          endMs: candidate.endMs,
          passageIds: candidate.passageIds,
        },
        passages: chunkPassages,
        overlapPassages,
      });

      const hasUncertainPassages = chunkPassages.some((p) => p.confidence === 'uncertain');
      const validated = validateStructuredChunkProposal(
        response.structured,
        {
          chunkId: candidate.chunkId,
          sessionId: this.sessionId,
          startMs: candidate.startMs,
          endMs: candidate.endMs,
          passageIds: candidate.passageIds,
        },
        { hasUncertainPassages },
      );

      if (!validated.ok) {
        throw new Error(`Invalid structured chunk payload: ${validated.errors.join('; ')}`);
      }

      const completedChunk: StoredContextualChunkRecord = {
        ...candidate,
        title: validated.value.title || candidate.title,
        status: 'completed',
        retryCount: attemptNumber,
        structured: validated.value,
      };
      const doneIso = new Date().toISOString();
      await this.sessionStore.upsertChunks([completedChunk]);
      await this.sessionStore.upsertPendingJob({
        jobId,
        sessionId: this.sessionId,
        userId: this.userId,
        kind: 'structure_chunk',
        targetId: candidate.chunkId,
        status: 'completed',
        attempts: attemptNumber,
        lastError: undefined,
        createdAt: existingJob?.createdAt ?? nowIso,
        updatedAt: doneIso,
      });
      this.retryAfterByChunkId.delete(candidate.chunkId);
      this.onChunkStructured?.(completedChunk);

      const syncedAfter = await syncListenSessionStatus({
        userId: this.userId,
        sessionId: this.sessionId,
        sessionStore: this.sessionStore,
        audioStore: this.audioStore,
        nowIso: doneIso,
      });
      if (syncedAfter) {
        this.onSessionUpdated?.(syncedAfter);
      }

      return {
        status: 'processed',
        chunkId: candidate.chunkId,
        model: response.model,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Chunk structuring failed.';
      const backoffMs = Math.min(60_000, this.baseBackoffMs * Math.pow(2, attemptNumber - 1));
      this.retryAfterByChunkId.set(candidate.chunkId, nowMs + backoffMs);

      const failedIso = new Date().toISOString();
      const failedChunk: StoredContextualChunkRecord = {
        ...candidate,
        status: 'failed',
        retryCount: attemptNumber,
      };
      await this.sessionStore.upsertChunks([failedChunk]);
      await this.sessionStore.upsertPendingJob({
        jobId,
        sessionId: this.sessionId,
        userId: this.userId,
        kind: 'structure_chunk',
        targetId: candidate.chunkId,
        status: 'failed',
        attempts: attemptNumber,
        lastError: errorMsg,
        createdAt: existingJob?.createdAt ?? nowIso,
        updatedAt: failedIso,
      });

      const syncedFailed = await syncListenSessionStatus({
        userId: this.userId,
        sessionId: this.sessionId,
        sessionStore: this.sessionStore,
        audioStore: this.audioStore,
        nowIso: failedIso,
      });
      if (syncedFailed) {
        this.onSessionUpdated?.(syncedFailed);
      }

      return {
        status: 'failed',
        chunkId: candidate.chunkId,
        error: errorMsg,
      };
    }
  }

  public async drainAvailable(maxIterations = 24): Promise<ChunkProcessResult[]> {
    const results: ChunkProcessResult[] = [];
    for (let i = 0; i < maxIterations; i++) {
      const step = await this.processNext();
      results.push(step);
      if (step.status === 'idle') {
        break;
      }
    }
    return results;
  }
}

// ---------------------------------------------------------------------------
// Session-Level Finalizer & Partial Retry Orchestration
// ---------------------------------------------------------------------------

export interface FinalizeListenSessionOptions {
  userId: string;
  sessionId: string;
  sessionStore: ListenSessionStoreAdapter;
  audioStore?: ListenAudioStoreAdapter;
  segmentationTransport?: ContextSegmentationTransport;
  chunkTransport?: ChunkStructuringTransport;
  synthesisTransport?: SessionSynthesisTransport;
  /** If true, drains pending chunk jobs before synthesizing; false allows immediate Stop finalization. */
  drainPendingChunks?: boolean;
  /** If true (default), preserves custom title instead of overwriting with synthesized title. */
  preserveCustomTitle?: boolean;
  onSessionUpdated?: (session: ListenSession) => void;
  nowIso?: string;
}

export interface FinalizeListenSessionResult {
  session: ListenSession | null;
  completedChunksCount: number;
  incompleteTasksCount: number;
  usedFallbackSynthesis: boolean;
}

export async function finalizeListenSession(
  options: FinalizeListenSessionOptions,
): Promise<FinalizeListenSessionResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const initial = await options.sessionStore.getSession(options.sessionId, options.userId);
  if (!initial) {
    return {
      session: null,
      completedChunksCount: 0,
      incompleteTasksCount: 0,
      usedFallbackSynthesis: false,
    };
  }

  // Ensure session is no longer in 'recording' state when finalizer executes on Stop
  if (initial.status === 'recording' || initial.endedAt === null) {
    const stoppedSession: ListenSession = {
      ...initial,
      status: initial.status === 'recording' ? 'structuring' : initial.status,
      endedAt: initial.endedAt ?? nowIso,
      updatedAt: nowIso,
    };
    await options.sessionStore.saveSession(stoppedSession);
  }

  // Flush any trailing uncovered transcript passages into final ContextualChunks
  const segmenter = new IncrementalContextSegmenter({
    userId: options.userId,
    sessionId: options.sessionId,
    sessionStore: options.sessionStore,
    audioStore: options.audioStore,
    transport: options.segmentationTransport,
  });
  await segmenter.segmentIncremental({ flushFinal: true, nowIso });

  // Optionally process pending chunks before running synthesis
  if (options.drainPendingChunks && options.chunkTransport) {
    const chunkQueue = new ListenChunkStructuringQueue({
      userId: options.userId,
      sessionId: options.sessionId,
      sessionStore: options.sessionStore,
      audioStore: options.audioStore,
      transport: options.chunkTransport,
      onSessionUpdated: options.onSessionUpdated,
    });
    await chunkQueue.drainAvailable();
  }

  const latestSession =
    (await options.sessionStore.getSession(options.sessionId, options.userId)) ?? initial;
  const segments = options.audioStore
    ? await options.audioStore.listSessionSegments(options.sessionId)
    : [];
  const passages = await options.sessionStore.listPassages(options.sessionId);
  const chunks = await options.sessionStore.listChunks(options.sessionId);

  const pendingTranscriptions = segments.filter(
    (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
  ).length;
  const failedTranscriptions = segments.filter(
    (s) => s.transcriptionStatus === 'failed',
  ).length;

  const pendingChunks = chunks.filter(
    (c) => c.status === 'pending' || c.status === 'running',
  ).length;
  const failedChunks = chunks.filter((c) => c.status === 'failed').length;
  const completedChunks = chunks.filter(
    (c): c is StoredContextualChunkRecord & { structured: StructuredChunkMemory } =>
      c.status === 'completed' && Boolean(c.structured),
  );

  const pendingTasksCount = pendingTranscriptions + pendingChunks;
  const failedTasksCount = failedTranscriptions + failedChunks;
  const incompleteTasksCount = pendingTasksCount + failedTasksCount;

  // Signal 'finalizing' state while synthesizing session memory
  if (completedChunks.length > 0) {
    const finalizingSnapshot: ListenSession = {
      ...latestSession,
      chunkIds: chunks.map((c) => c.chunkId),
      status: 'finalizing',
      pendingTasksCount,
      failedTasksCount,
      updatedAt: nowIso,
    };
    await options.sessionStore.saveSession(finalizingSnapshot);
    options.onSessionUpdated?.(finalizingSnapshot);
  }

  const synthesisTransport = options.synthesisTransport ?? fetchSessionSynthesisTransport;
  let synthesis: SessionSynthesisProposal;
  let usedFallbackSynthesis = false;

  if (completedChunks.length === 0) {
    usedFallbackSynthesis = true;
    synthesis = buildHeuristicPartialSynthesis({
      session: latestSession,
      completedChunks,
      passages,
      incompleteCount: incompleteTasksCount,
    });
  } else {
    try {
      const response = await synthesisTransport({
        sessionId: options.sessionId,
        sessionType: latestSession.type,
        startedAt: latestSession.startedAt,
        endedAt: latestSession.endedAt,
        activeDurationMs: latestSession.activeDurationMs,
        completedChunks: completedChunks.map((c) => ({
          chunkId: c.chunkId,
          index: c.index,
          startMs: c.startMs,
          endMs: c.endMs,
          structured: c.structured,
        })),
        incompleteChunkCount: pendingChunks + failedChunks,
        pendingTranscriptionCount: pendingTranscriptions + failedTranscriptions,
        transcriptPreview: passages
          .slice(0, 6)
          .map((p) => p.text)
          .join(' ')
          .slice(0, 600),
      });
      const validChunkSet = new Set(completedChunks.map((c) => c.chunkId));
      const validated = validateSessionSynthesisProposal(
        response.synthesis,
        options.sessionId,
        validChunkSet,
      );
      if (validated.ok) {
        synthesis = validated.value;
        usedFallbackSynthesis = Boolean(response.usedFallback);
      } else {
        usedFallbackSynthesis = true;
        synthesis = buildHeuristicPartialSynthesis({
          session: latestSession,
          completedChunks,
          passages,
          incompleteCount: incompleteTasksCount,
        });
      }
    } catch {
      usedFallbackSynthesis = true;
      synthesis = buildHeuristicPartialSynthesis({
        session: latestSession,
        completedChunks,
        passages,
        incompleteCount: incompleteTasksCount,
      });
    }
  }

  // Only replace default auto-generated title unless preserveCustomTitle is false
  const defaultGeneratedTitle = buildInitialListenSessionTitle(
    latestSession.type,
    latestSession.startedAt,
  );
  const isDefaultTitle =
    !latestSession.title.trim() || latestSession.title === defaultGeneratedTitle;
  const shouldAdoptSmartTitle = options.preserveCustomTitle === false || isDefaultTitle;
  const nextTitle = shouldAdoptSmartTitle
    ? synthesis.suggestedTitle ||
      buildInitialListenSessionTitle(
        latestSession.type,
        latestSession.startedAt,
        synthesis.mainTopics[0],
      )
    : latestSession.title;

  const hasAllTasksFinished =
    pendingTasksCount === 0 &&
    failedTasksCount === 0 &&
    completedChunks.length === chunks.length &&
    !usedFallbackSynthesis;

  // Immediate finalization with incomplete tasks always marks 'partial' until tasks complete
  const nextStatus = hasAllTasksFinished
    ? deriveListenSessionStatus({
        isRecording: false,
        pendingTranscriptionCount: 0,
        failedTranscriptionCount: 0,
        pendingChunkCount: 0,
        failedChunkCount: 0,
        hasCompletedSynthesis: true,
      })
    : 'partial';

  const finalizedIso = new Date().toISOString();
  const finalizedSession: ListenSession = {
    ...latestSession,
    title: nextTitle,
    status: nextStatus,
    endedAt: latestSession.endedAt ?? finalizedIso,
    chunkIds: chunks.map((c) => c.chunkId),
    overview: synthesis.overview,
    summary: synthesis.summary,
    mainTopics: synthesis.mainTopics,
    importantDiscussions: synthesis.importantDiscussions,
    findings: synthesis.findings,
    decisions: synthesis.decisions,
    actionItems: synthesis.actionItems,
    questions: synthesis.questions,
    pendingTasksCount,
    failedTasksCount,
    updatedAt: finalizedIso,
  };

  await options.sessionStore.saveSession(finalizedSession);
  options.onSessionUpdated?.(finalizedSession);

  return {
    session: finalizedSession,
    completedChunksCount: completedChunks.length,
    incompleteTasksCount,
    usedFallbackSynthesis,
  };
}

// ---------------------------------------------------------------------------
// "Retry Incomplete Tasks" for Partial Sessions
// ---------------------------------------------------------------------------

export interface RetryIncompleteTasksOptions {
  userId: string;
  sessionId: string;
  sessionStore: ListenSessionStoreAdapter;
  audioStore?: ListenAudioStoreAdapter;
  transcriptionQueue?: ListenTranscriptionPipelineQueue;
  segmentationTransport?: ContextSegmentationTransport;
  chunkTransport?: ChunkStructuringTransport;
  synthesisTransport?: SessionSynthesisTransport;
  onSessionUpdated?: (session: ListenSession) => void;
}

export async function retryIncompleteListenTasks(
  options: RetryIncompleteTasksOptions,
): Promise<FinalizeListenSessionResult> {
  const nowIso = new Date().toISOString();

  // 1. Reset failed audio segments (without touching completed segments)
  if (options.audioStore) {
    const segments = await options.audioStore.listSessionSegments(options.sessionId);
    for (const seg of segments) {
      if (seg.transcriptionStatus === 'failed') {
        await options.audioStore.updateSegmentTranscriptionStatus(seg.segId, 'pending', 0);
        await options.sessionStore.upsertPendingJob({
          jobId: createListenDeterministicId(
            'segment',
            `job:${options.sessionId}:${seg.segId}`,
          ),
          sessionId: options.sessionId,
          userId: options.userId,
          kind: 'transcribe_segment',
          targetId: seg.segId,
          status: 'pending',
          attempts: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }
  }

  // 2. Drain transcription backfill queue if available
  if (options.transcriptionQueue) {
    await options.transcriptionQueue.drainAvailable();
  }

  // 3. Reset failed chunks (never duplicating or overwriting already completed chunks)
  const existingChunks = await options.sessionStore.listChunks(options.sessionId);
  const chunksToReset: StoredContextualChunkRecord[] = [];
  for (const chunk of existingChunks) {
    if (chunk.status === 'failed' || (chunk.status !== 'completed' && !chunk.structured)) {
      chunksToReset.push({
        ...chunk,
        status: 'pending',
        retryCount: 0,
      });
      await options.sessionStore.upsertPendingJob({
        jobId: createListenDeterministicId(
          'chunk',
          `job:${options.sessionId}:${chunk.chunkId}`,
        ),
        sessionId: options.sessionId,
        userId: options.userId,
        kind: 'structure_chunk',
        targetId: chunk.chunkId,
        status: 'pending',
        attempts: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
  }
  if (chunksToReset.length > 0) {
    await options.sessionStore.upsertChunks(chunksToReset);
  }

  // 4. Segment any newly transcribed passages, drain chunk structuring, and re-synthesize
  return finalizeListenSession({
    userId: options.userId,
    sessionId: options.sessionId,
    sessionStore: options.sessionStore,
    audioStore: options.audioStore,
    segmentationTransport: options.segmentationTransport,
    chunkTransport: options.chunkTransport ?? fetchChunkStructuringTransport,
    synthesisTransport: options.synthesisTransport,
    drainPendingChunks: true,
    onSessionUpdated: options.onSessionUpdated,
    nowIso,
  });
}
