import {
  createDeterministicId,
  type ExperienceChannel,
  type RetrievalTrace,
} from './contracts.js';
import {
  BackgroundMemoryCoordinator,
  type BackgroundCycleReport,
  type CoordinatorTurnInput,
} from './backgroundCoordinator.js';
import {
  packInferenceContextWithProvider,
  type ConversationTurnInput,
  type PackedInferenceContext,
  type ProviderCountTokensHook,
} from './contextManager.js';
import { MemoryController } from './controller.js';
import {
  InMemoryMemoryStoreAdapter,
  type MemoryStoreSnapshot,
} from './store.js';
import {
  buildCompactMemoryTransportSnapshot,
  DEFAULT_STREAM_SESSION_ID,
  isValidMemorySnapshot,
  mergeMemorySnapshots,
} from './transport.js';
import type { BackgroundLlmCaller } from './workers.js';
import type { UnderstandingContext } from '../pue/contracts.js';
import {
  PueBackgroundCoordinator,
  type PueCoordinatorCycleReport,
} from '../pue/coordinator.js';
import { loadPuePrompt } from '../pue/prompts.js';
import { InMemoryUnderstandingRepository } from '../pue/repository.js';
import { PersonalUnderstandingService } from '../pue/retriever.js';
import {
  buildCompactPueTransportSnapshot,
  createEmptyPueSnapshot,
  isValidPueSnapshot,
  mergePueSnapshots,
  type PueRepositorySnapshot,
} from '../pue/transport.js';
import {
  V2SnapshotMemoryEvidenceProvider,
  type V2CompletedMemoryEvent,
} from '../pue/v2Adapters.js';

export interface ServerTurnIncomingMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
  attachment?: {
    mimeType: string;
    data?: string;
    name?: string;
  };
}

export interface PrepareServerTurnInput {
  sessionId?: string;
  userId?: string;
  channelMode: 'chat' | 'live';
  baseSystemInstruction: string;
  messages?: readonly ServerTurnIncomingMessage[];
  contextSummary?: string;
  memorySnapshot?: MemoryStoreSnapshot | null;
  pueSnapshot?: PueRepositorySnapshot | null;
  queryText?: string;
  deepRecall?: boolean;
  countTokensHook?: ProviderCountTokensHook;
  model?: string;
  llmCaller?: BackgroundLlmCaller;
  nowIso?: string;
}

export interface PrepareServerTurnOutput {
  sessionId: string;
  packed: PackedInferenceContext;
  snapshot: MemoryStoreSnapshot;
  pueSnapshot: PueRepositorySnapshot;
  pueContext: UnderstandingContext;
  controller: MemoryController;
  coordinator: BackgroundMemoryCoordinator;
}

export interface SyncServerMemoryInput {
  sessionId?: string;
  userId?: string;
  turns?: readonly CoordinatorTurnInput[];
  memorySnapshot?: MemoryStoreSnapshot | null;
  pueSnapshot?: PueRepositorySnapshot | null;
  forceConsolidation?: boolean;
  forcePueConsolidation?: boolean;
  forceSynthesis?: boolean;
  forceAudit?: boolean;
  skipLlmExtraction?: boolean;
  skipPueSync?: boolean;
  llmCaller?: BackgroundLlmCaller;
  queued?: boolean;
  nowIso?: string;
}

export interface SyncServerMemoryOutput {
  sessionId: string;
  memorySnapshot: MemoryStoreSnapshot;
  pueSnapshot: PueRepositorySnapshot;
  report: BackgroundCycleReport;
  pueReport: PueCoordinatorCycleReport | null;
  skippedDuplicateExtraction: boolean;
}

interface SessionRuntime {
  adapter: InMemoryMemoryStoreAdapter;
  controller: MemoryController;
  coordinator: BackgroundMemoryCoordinator;
  extractedExperienceIds: Set<string>;
  pueRepo: InMemoryUnderstandingRepository;
  pueEvidenceProvider: V2SnapshotMemoryEvidenceProvider;
  pueRetriever: PersonalUnderstandingService;
  pueCoordinator: PueBackgroundCoordinator;
}

const MAX_TRACE_BUFFER = 50;
const retrievalTraceBuffer: RetrievalTrace[] = [];
const sessionRuntimes = new Map<string, SessionRuntime>();

export function recordRetrievalTrace(trace: RetrievalTrace): void {
  retrievalTraceBuffer.push(trace);
  if (retrievalTraceBuffer.length > MAX_TRACE_BUFFER) {
    retrievalTraceBuffer.splice(0, retrievalTraceBuffer.length - MAX_TRACE_BUFFER);
  }
  if (process.env.MIRUO_TRACE_LOG === '1') {
    console.info(
      `[MIRUO:RetrievalTrace] id=${trace.traceId} profile=${trace.profile} scanned=${trace.scannedCount} selected=${trace.selectedIds.length} evidence=${trace.evidenceIdsLoaded.length}`,
    );
  }
}

export function getRecentRetrievalTraces(limit = 20): RetrievalTrace[] {
  const safeLimit = Math.max(1, Math.min(MAX_TRACE_BUFFER, Math.trunc(limit)));
  return retrievalTraceBuffer.slice(-safeLimit);
}

export function clearRetrievalTraces(): void {
  retrievalTraceBuffer.length = 0;
}

export function clearServerSessionStore(): void {
  sessionRuntimes.clear();
}

function resolveSessionId(sessionId?: string): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  return trimmed || DEFAULT_STREAM_SESSION_ID;
}

function resolvePueUserId(sessionId: string, userId?: string): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  return trimmed || sessionId;
}

function safeReadCompactPueSnapshot(repo: InMemoryUnderstandingRepository): PueRepositorySnapshot {
  try {
    return buildCompactPueTransportSnapshot(repo.readSnapshot());
  } catch {
    return createEmptyPueSnapshot();
  }
}

function getOrCreateSessionRuntime(
  sessionId: string,
  incomingSnapshot?: MemoryStoreSnapshot | null,
  llmCaller?: BackgroundLlmCaller,
  incomingPueSnapshot?: PueRepositorySnapshot | null,
): SessionRuntime {
  let existing = sessionRuntimes.get(sessionId);
  if (!existing) {
    const adapter = new InMemoryMemoryStoreAdapter(
      isValidMemorySnapshot(incomingSnapshot) ? incomingSnapshot : undefined,
    );
    const controller = new MemoryController(adapter);
    const coordinator = new BackgroundMemoryCoordinator(controller, {
      ...(llmCaller ? { llmCaller } : {}),
    });

    const pueRepo = new InMemoryUnderstandingRepository(
      isValidPueSnapshot(incomingPueSnapshot) ? incomingPueSnapshot : undefined,
    );
    const pueEvidenceProvider = new V2SnapshotMemoryEvidenceProvider({
      source: () => adapter.readSnapshot(),
      allowedSessionsResolver: () => new Set([sessionId]),
    });
    const pueRetriever = new PersonalUnderstandingService({ repository: pueRepo });
    const pueCoordinator = new PueBackgroundCoordinator({
      repository: pueRepo,
      evidenceProvider: pueEvidenceProvider,
      ...(llmCaller ? { llmCaller } : {}),
    });

    existing = {
      adapter,
      controller,
      coordinator,
      extractedExperienceIds: new Set<string>(),
      pueRepo,
      pueEvidenceProvider,
      pueRetriever,
      pueCoordinator,
    };
    sessionRuntimes.set(sessionId, existing);
    return existing;
  }

  if (isValidMemorySnapshot(incomingSnapshot)) {
    const merged = mergeMemorySnapshots(existing.adapter.readSnapshot(), incomingSnapshot);
    existing.adapter.writeSnapshot(merged);
  }

  if (isValidPueSnapshot(incomingPueSnapshot)) {
    try {
      const mergedPue = mergePueSnapshots(existing.pueRepo.readSnapshot(), incomingPueSnapshot);
      existing.pueRepo.writeSnapshot(mergedPue);
    } catch {
      // Non-fatal: keep existing server PUE state if incoming snapshot is malformed
    }
  }

  if (llmCaller) {
    // Recreate lightweight coordinators with injected caller for testability while keeping adapters/repositories
    existing.coordinator = new BackgroundMemoryCoordinator(existing.controller, { llmCaller });
    existing.pueCoordinator = new PueBackgroundCoordinator({
      repository: existing.pueRepo,
      evidenceProvider: existing.pueEvidenceProvider,
      llmCaller,
    });
  }

  return existing;
}

function ingestIncomingMessagesToL0(
  controller: MemoryController,
  sessionId: string,
  channel: ExperienceChannel,
  messages: readonly ServerTurnIncomingMessage[],
  nowIso: string,
): ConversationTurnInput[] {
  const recentTurns: ConversationTurnInput[] = [];
  const snap = controller.getSnapshot();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const trimmed = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!trimmed && !msg.attachment?.data) continue;

    const occurredAt =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
        ? new Date(msg.createdAt).toISOString()
        : nowIso;

    const deterministicId = msg.id
      ? createDeterministicId('message', `${sessionId}:${msg.id}:${msg.role}`)
      : createDeterministicId('message', `turn:${sessionId}:${msg.role}:${occurredAt}:${trimmed.slice(0, 120)}`);

    if (!snap.experiences[deterministicId]) {
      try {
        const exp = controller.appendExperience({
          id: deterministicId,
          sessionId,
          channel,
          role: msg.role,
          content: trimmed || `[Attachment: ${msg.attachment?.name ?? 'image'}]`,
          occurredAt,
          ...(msg.attachment?.mimeType
            ? {
                attachmentMeta: {
                  name: msg.attachment.name ?? 'attachment',
                  mimeType: msg.attachment.mimeType,
                },
              }
            : {}),
        });
        snap.experiences[exp.id] = exp;
      } catch {
        // Non-fatal: continue building recentTurns
      }
    }

    recentTurns.push({
      ...(msg.id ? { id: msg.id } : {}),
      experienceId: deterministicId,
      role: msg.role,
      content: msg.content,
      ...(typeof msg.createdAt === 'number' ? { createdAt: msg.createdAt } : {}),
      ...(msg.attachment
        ? {
            attachment: {
              mimeType: msg.attachment.mimeType,
              ...(msg.attachment.data ? { data: msg.attachment.data } : {}),
            },
          }
        : {}),
    });
  }

  return recentTurns;
}

/**
 * Prepares Layer L3 Working Memory Workspace and Layer L4 Inference Context
 * for both foreground Text Chat SSE and Live Voice (`/live` + `/api/live-token`).
 * Performs strictly read-only PUE retrieval and preserves MIRUO_PERSONA.md as the immutable constitution.
 */
export async function prepareServerTurnContext(
  input: PrepareServerTurnInput,
): Promise<PrepareServerTurnOutput> {
  const sessionId = resolveSessionId(input.sessionId);
  const pueUserId = resolvePueUserId(sessionId, input.userId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const runtime = getOrCreateSessionRuntime(
    sessionId,
    input.memorySnapshot,
    input.llmCaller,
    input.pueSnapshot,
  );

  const incomingMessages = Array.isArray(input.messages) ? input.messages : [];
  const recentTurns = ingestIncomingMessagesToL0(
    runtime.controller,
    sessionId,
    input.channelMode,
    incomingMessages,
    nowIso,
  );

  // Read-only PUE retrieval (never triggers LLM writes or blocks foreground chat/voice on failure)
  const pueQueryText =
    input.queryText ??
    [...incomingMessages].reverse().find((m) => m.role === 'user')?.content ??
    '';

  let pueContext: UnderstandingContext = { profileRevision: 0, assertions: [] };
  let pueGuidance: string | undefined;
  try {
    pueContext = await runtime.pueRetriever.retrieveRelevantUnderstanding({
      userId: pueUserId,
      query: pueQueryText,
      nowIso,
    });
    if (pueContext.assertions.length > 0) {
      pueGuidance = loadPuePrompt('inference_context_guidance');
    }
  } catch {
    pueContext = { profileRevision: 0, assertions: [] };
    pueGuidance = undefined;
  }

  let packed = await runtime.coordinator.prepareTurnContext({
    sessionId,
    channelMode: input.channelMode,
    baseSystemInstruction: input.baseSystemInstruction,
    recentTurns,
    ...(input.queryText ? { queryText: input.queryText } : {}),
    ...(typeof input.deepRecall === 'boolean' ? { deepRecall: input.deepRecall } : {}),
    ...(pueContext.assertions.length > 0
      ? {
          personalUnderstandingContext: pueContext,
          ...(pueGuidance ? { personalUnderstandingGuidance: pueGuidance } : {}),
        }
      : {}),
    nowIso,
  });

  if (input.countTokensHook) {
    packed = await packInferenceContextWithProvider(runtime.controller.getSnapshot(), {
      sessionId,
      channelMode: input.channelMode,
      baseSystemInstruction: input.baseSystemInstruction,
      recentTurns,
      ...(input.queryText ? { queryText: input.queryText } : {}),
      deepRecall: input.deepRecall,
      ...(pueContext.assertions.length > 0
        ? {
            personalUnderstandingContext: pueContext,
            ...(pueGuidance ? { personalUnderstandingGuidance: pueGuidance } : {}),
          }
        : {}),
      nowIso,
      model: input.model,
      countTokensHook: input.countTokensHook,
    });
  }

  // Backward-compatible continuity bridge: if snapshot had zero L1/L2/core memories
  // and caller passed legacy condensed `contextSummary`, attach it cleanly without altering persona.
  const trimmedSummary = typeof input.contextSummary === 'string' ? input.contextSummary.trim() : '';
  if (trimmedSummary && !packed.workspaceContextBlock.trim()) {
    packed = {
      ...packed,
      systemInstruction: `${packed.systemInstruction}\n\nContinuity notes from earlier in this lifelong conversation:\n${trimmedSummary}`,
    };
  }

  recordRetrievalTrace(packed.retrievalTrace);

  return {
    sessionId,
    packed,
    snapshot: buildCompactMemoryTransportSnapshot(runtime.controller.getSnapshot()),
    pueSnapshot: safeReadCompactPueSnapshot(runtime.pueRepo),
    pueContext,
    controller: runtime.controller,
    coordinator: runtime.coordinator,
  };
}

/**
 * Persists newly completed foreground Chat or Live turns into L0 immediately
 * and returns a compact transport snapshot (without blocking on LLM extraction).
 */
export function recordCompletedTurnExperiences(options: {
  sessionId?: string;
  channel: ExperienceChannel;
  turns: readonly CoordinatorTurnInput[];
  nowIso?: string;
}): MemoryStoreSnapshot {
  const sessionId = resolveSessionId(options.sessionId);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const runtime = getOrCreateSessionRuntime(sessionId);

  for (const turn of options.turns) {
    const content = typeof turn.content === 'string' ? turn.content.trim() : '';
    if (!content && !turn.attachmentMeta) continue;
    const occurredAt = turn.occurredAt ?? nowIso;
    const deterministicId = turn.id
      ? createDeterministicId('message', `${sessionId}:${turn.id}:${turn.role}`)
      : createDeterministicId(
          'message',
          `turn:${sessionId}:${turn.role}:${occurredAt}:${content.slice(0, 120)}`,
        );

    try {
      runtime.controller.appendExperience({
        id: deterministicId,
        sessionId,
        channel: turn.channel ?? options.channel,
        role: turn.role,
        content: content || `[Attachment: ${turn.attachmentMeta?.name ?? 'file'}]`,
        occurredAt,
        ...(turn.attachmentMeta ? { attachmentMeta: turn.attachmentMeta } : {}),
      });
    } catch {
      // Non-fatal
    }
  }

  return buildCompactMemoryTransportSnapshot(runtime.controller.getSnapshot());
}

/**
 * Executes the v2 7-worker background cognitive cycle AND v3 PUE background extraction,
 * evaluation & consolidation asynchronously (Node server) or synchronously per turn (Vercel `/api/memory-sync`),
 * never throwing or failing foreground conversation flows if PUE workers encounter errors.
 */
export async function runServerMemorySync(
  input: SyncServerMemoryInput,
): Promise<SyncServerMemoryOutput> {
  const sessionId = resolveSessionId(input.sessionId);
  const pueUserId = resolvePueUserId(sessionId, input.userId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const runtime = getOrCreateSessionRuntime(
    sessionId,
    input.memorySnapshot,
    input.llmCaller,
    input.pueSnapshot,
  );
  const turns = Array.isArray(input.turns) ? input.turns : [];

  const snap = runtime.controller.getSnapshot();
  const citedRefs = new Set<string>();
  for (const mem of Object.values(snap.memories)) {
    for (const ref of mem.metadata.source_refs) {
      citedRefs.add(ref);
    }
  }

  const turnsWithId = turns.filter((t) => Boolean(t.id));
  const turnExpIds = turnsWithId.map((t) =>
    createDeterministicId('message', `${sessionId}:${t.id}:${t.role}`),
  );
  const alreadyExtractedAllTurns =
    turnExpIds.length > 0 &&
    (turnExpIds.every((id) => runtime.extractedExperienceIds.has(id)) ||
      (turnExpIds.some((id) => citedRefs.has(id)) &&
        turnExpIds.every((id) => Boolean(snap.experiences[id]))));

  const cycleInput = {
    sessionId,
    turns,
    nowIso,
    ...(typeof input.forceConsolidation === 'boolean'
      ? { forceConsolidation: input.forceConsolidation }
      : {}),
    ...(typeof input.forceSynthesis === 'boolean'
      ? { forceSynthesis: input.forceSynthesis }
      : {}),
    ...(typeof input.forceAudit === 'boolean' ? { forceAudit: input.forceAudit } : {}),
    skipLlmExtraction: Boolean(input.skipLlmExtraction || alreadyExtractedAllTurns),
  };

  const report = input.queued
    ? await runtime.coordinator.schedulePostTurnCycle(cycleInput)
    : await runtime.coordinator.runPostTurnCycle(cycleInput);

  if (!cycleInput.skipLlmExtraction) {
    for (const expId of report.appendedExperienceIds) {
      runtime.extractedExperienceIds.add(expId);
    }
  }

  let pueReport: PueCoordinatorCycleReport | null = null;
  const shouldRunPue =
    !input.skipPueSync &&
    (!cycleInput.skipLlmExtraction || Boolean(input.forcePueConsolidation));

  if (shouldRunPue) {
    try {
      const updatedV2Snapshot = runtime.controller.getSnapshot();
      const events: V2CompletedMemoryEvent[] = [];
      for (const expId of report.appendedExperienceIds) {
        const exp = updatedV2Snapshot.experiences[expId];
        if (exp) {
          events.push({
            type: 'experience_recorded',
            userId: pueUserId,
            experience: exp,
            occurredAt: exp.occurredAt,
            recordedAt: nowIso,
          });
        }
      }

      const pueCycleInput = {
        userId: pueUserId,
        ...(events.length > 0 ? { events } : { v2Snapshot: updatedV2Snapshot }),
        sessionIds: new Set([sessionId]),
        nowIso,
        forceConsolidation: Boolean(input.forcePueConsolidation ?? input.forceConsolidation),
        ...(input.llmCaller ? { llmCaller: input.llmCaller } : {}),
      };

      pueReport = input.queued
        ? await runtime.pueCoordinator.scheduleCycle(pueCycleInput)
        : await runtime.pueCoordinator.runCycle(pueCycleInput);
    } catch {
      // Non-blocking: PUE failures never break v2 memory sync or user chat
      pueReport = null;
    }
  }

  return {
    sessionId,
    memorySnapshot: buildCompactMemoryTransportSnapshot(runtime.controller.getSnapshot()),
    pueSnapshot: safeReadCompactPueSnapshot(runtime.pueRepo),
    report,
    pueReport,
    skippedDuplicateExtraction: alreadyExtractedAllTurns,
  };
}
