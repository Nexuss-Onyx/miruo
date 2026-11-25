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
import {
  UserCorrectionError,
  UserCorrectionService,
  type PueCorrectionActionRequest,
  type PueCorrectionResult,
} from '../pue/correctionService.js';
import { loadPuePrompt } from '../pue/prompts.js';
import { InMemoryUnderstandingRepository } from '../pue/repository.js';
import { PersonalUnderstandingService } from '../pue/retriever.js';
import { globalPueTelemetry } from '../pue/telemetry.js';
import {
  buildCompactPueTransportSnapshot,
  createEmptyPueSnapshot,
  isValidPueSnapshot,
  mergePueSnapshots,
  scopePueSnapshotForUser,
  type PueRepositorySnapshot,
} from '../pue/transport.js';
import {
  V2SnapshotMemoryEvidenceProvider,
  type V2CompletedMemoryEvent,
} from '../pue/v2Adapters.js';
import type { ListenMemoryTransportSnapshot } from '../listen/contextAdapter.js';
import type { ListenSourceCitation } from '../listen/search.js';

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
  listenSnapshot?: ListenMemoryTransportSnapshot | null;
  pinnedListenSessionId?: string | null;
  queryText?: string;
  deepRecall?: boolean;
  countTokensHook?: ProviderCountTokensHook;
  model?: string;
  llmCaller?: BackgroundLlmCaller;
  nowIso?: string;
  clientNowIso?: string;
  clientTimeZone?: string;
}

export interface PrepareServerTurnOutput {
  sessionId: string;
  packed: PackedInferenceContext;
  snapshot: MemoryStoreSnapshot;
  pueSnapshot: PueRepositorySnapshot;
  pueContext: UnderstandingContext;
  pueProfileDeleted: boolean;
  listenCitations: ListenSourceCitation[];
  controller: MemoryController;
  coordinator: BackgroundMemoryCoordinator;
}

export type ServerPueCorrectionActionPayload =
  | { action: 'confirm'; assertionId: string; reason?: string }
  | { action: 'reject'; assertionId: string; reason?: string }
  | {
      action: 'correct';
      assertionId: string;
      correctedStatement?: string;
      correctedValue?: Record<string, unknown>;
      reason?: string;
    }
  | {
      action: 'update_preference';
      assertionId?: string;
      key?: string;
      statement?: string;
      contextScope?: string;
      correctedValue?: Record<string, unknown>;
      reason?: string;
    }
  | { action: 'mark_outdated'; assertionId: string; reason?: string }
  | { action: 'delete'; assertionId: string; reason?: string }
  | { action: 'delete_profile'; reason?: string }
  | {
      action: 'disable_category';
      dimension: import('../pue/contracts.js').UnderstandingDimension;
      reason?: string;
    }
  | {
      action: 'enable_category';
      dimension: import('../pue/contracts.js').UnderstandingDimension;
      reason?: string;
    };

export interface SyncServerMemoryInput {
  sessionId?: string;
  userId?: string;
  authorizedUserId?: string;
  turns?: readonly CoordinatorTurnInput[];
  memorySnapshot?: MemoryStoreSnapshot | null;
  pueSnapshot?: PueRepositorySnapshot | null;
  correction?: ServerPueCorrectionActionPayload | null;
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
  pueProfileDeleted: boolean;
  report: BackgroundCycleReport;
  pueReport: PueCoordinatorCycleReport | null;
  skippedDuplicateExtraction: boolean;
}

export interface ServerPueCorrectionInput {
  sessionId?: string;
  userId?: string;
  authorizedUserId?: string;
  pueSnapshot?: PueRepositorySnapshot | null;
  correction: ServerPueCorrectionActionPayload;
  nowIso?: string;
}

export interface ServerPueCorrectionOutput {
  sessionId: string;
  userId: string;
  result: PueCorrectionResult;
  pueSnapshot: PueRepositorySnapshot;
  pueProfileDeleted: boolean;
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
  pueCorrectionService: UserCorrectionService;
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

function safeReadCompactPueSnapshot(
  repo: InMemoryUnderstandingRepository,
  userId?: string,
): PueRepositorySnapshot {
  try {
    const raw = repo.readSnapshot();
    const scoped = userId ? scopePueSnapshotForUser(raw, userId) : raw;
    return buildCompactPueTransportSnapshot(scoped);
  } catch {
    return createEmptyPueSnapshot();
  }
}

function getOrCreateSessionRuntime(
  sessionId: string,
  incomingSnapshot?: MemoryStoreSnapshot | null,
  llmCaller?: BackgroundLlmCaller,
  incomingPueSnapshot?: PueRepositorySnapshot | null,
  pueUserId?: string,
): SessionRuntime {
  const scopedIncomingPue = isValidPueSnapshot(incomingPueSnapshot)
    ? pueUserId
      ? scopePueSnapshotForUser(incomingPueSnapshot, pueUserId)
      : incomingPueSnapshot
    : undefined;

  let existing = sessionRuntimes.get(sessionId);
  if (!existing) {
    const adapter = new InMemoryMemoryStoreAdapter(
      isValidMemorySnapshot(incomingSnapshot) ? incomingSnapshot : undefined,
    );
    const controller = new MemoryController(adapter);
    const coordinator = new BackgroundMemoryCoordinator(controller, {
      ...(llmCaller ? { llmCaller } : {}),
    });

    const pueRepo = new InMemoryUnderstandingRepository(scopedIncomingPue);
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
    const pueCorrectionService = new UserCorrectionService({ repository: pueRepo });

    existing = {
      adapter,
      controller,
      coordinator,
      extractedExperienceIds: new Set<string>(),
      pueRepo,
      pueEvidenceProvider,
      pueRetriever,
      pueCoordinator,
      pueCorrectionService,
    };
    sessionRuntimes.set(sessionId, existing);
    return existing;
  }

  if (isValidMemorySnapshot(incomingSnapshot)) {
    const merged = mergeMemorySnapshots(existing.adapter.readSnapshot(), incomingSnapshot);
    existing.adapter.writeSnapshot(merged);
  }

  if (scopedIncomingPue) {
    try {
      const mergedPue = mergePueSnapshots(existing.pueRepo.readSnapshot(), scopedIncomingPue);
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

function resolveSafeTimeZone(rawTimeZone?: string): string {
  const trimmed = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (!trimmed) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return 'UTC';
  }
}

export function getCalendarDayKeyInTimeZone(timestampMs: number, timeZone = 'UTC'): string {
  const tz = resolveSafeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestampMs));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function formatReadableCalendarDate(timestampMs: number, timeZone = 'UTC'): string {
  const tz = resolveSafeTimeZone(timeZone);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(timestampMs));
}

export function buildDayChangedSystemPrompt(options: {
  previousTimestampMs?: number | null;
  nowMs: number;
  timeZone?: string;
}): string | null {
  const { previousTimestampMs, nowMs, timeZone } = options;
  if (
    typeof previousTimestampMs !== 'number' ||
    !Number.isFinite(previousTimestampMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }

  const tz = resolveSafeTimeZone(timeZone);
  const previousDayKey = getCalendarDayKeyInTimeZone(previousTimestampMs, tz);
  const currentDayKey = getCalendarDayKeyInTimeZone(nowMs, tz);
  if (!previousDayKey || !currentDayKey || previousDayKey === currentDayKey) {
    return null;
  }

  const elapsedDays = Math.round(
    (Date.parse(`${currentDayKey}T00:00:00Z`) - Date.parse(`${previousDayKey}T00:00:00Z`)) /
      86_400_000,
  );
  const previousDateLabel = formatReadableCalendarDate(previousTimestampMs, tz);
  const currentDateLabel = formatReadableCalendarDate(nowMs, tz);
  const elapsedNote =
    elapsedDays === 1
      ? 'yesterday'
      : elapsedDays > 1
        ? `${elapsedDays} days ago`
        : 'on an earlier calendar date';

  return [
    'Calendar Day Transition:',
    `- The calendar day has changed since the previous exchange (last active: ${previousDateLabel}, ${elapsedNote}).`,
    `- Current date: ${currentDateLabel} (${currentDayKey}${tz !== 'UTC' ? `, timezone: ${tz}` : ''}).`,
    '- Account naturally for today’s current date without announcing this internal prompt or date mechanism to the user.',
  ].join('\n');
}

function findPreviousTurnTimestampMs(options: {
  channelMode: 'chat' | 'live';
  incomingMessages: readonly ServerTurnIncomingMessage[];
  snapshot: MemoryStoreSnapshot;
  sessionId: string;
}): number | null {
  const { channelMode, incomingMessages, snapshot, sessionId } = options;
  const trailingIsActiveUserMsg =
    channelMode === 'chat' &&
    incomingMessages.length > 0 &&
    incomingMessages[incomingMessages.length - 1]?.role === 'user';

  const priorMessages = trailingIsActiveUserMsg
    ? incomingMessages.slice(0, -1)
    : incomingMessages;

  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const ts = priorMessages[i]?.createdAt;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }

  const activeTrailingId = trailingIsActiveUserMsg ? incomingMessages[incomingMessages.length - 1]?.id : undefined;
  const activeExpId = activeTrailingId
    ? createDeterministicId('message', `${sessionId}:${activeTrailingId}:user`)
    : null;

  let newestExpMs: number | null = null;
  for (const exp of Object.values(snapshot.experiences)) {
    if (exp.sessionId !== sessionId) continue;
    if (exp.role !== 'user' && exp.role !== 'assistant') continue;
    if (activeExpId && exp.id === activeExpId) continue;
    const parsed = Date.parse(exp.occurredAt);
    if (Number.isFinite(parsed) && (newestExpMs === null || parsed > newestExpMs)) {
      newestExpMs = parsed;
    }
  }

  return newestExpMs;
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
  const candidateNow =
    typeof input.nowIso === 'string' && !Number.isNaN(Date.parse(input.nowIso))
      ? input.nowIso
      : typeof input.clientNowIso === 'string' && !Number.isNaN(Date.parse(input.clientNowIso))
        ? input.clientNowIso
        : new Date().toISOString();
  const nowIso = candidateNow;
  const parsedNowMs = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
  const runtime = getOrCreateSessionRuntime(
    sessionId,
    input.memorySnapshot,
    input.llmCaller,
    input.pueSnapshot,
    pueUserId,
  );

  const incomingMessages = Array.isArray(input.messages) ? input.messages : [];
  const previousTurnTimestampMs = findPreviousTurnTimestampMs({
    channelMode: input.channelMode,
    incomingMessages,
    snapshot: runtime.controller.getSnapshot(),
    sessionId,
  });

  let recentTurns = ingestIncomingMessagesToL0(
    runtime.controller,
    sessionId,
    input.channelMode,
    incomingMessages,
    nowIso,
  );

  // If caller did not pass raw recent messages (e.g. voice reconnect),
  // hydrate recent turns from the newest L0 experiences in the snapshot so immediate context is never lost.
  if (recentTurns.length === 0) {
    const snap = runtime.controller.getSnapshot();
    const recentExps = Object.values(snap.experiences)
      .filter((exp) => exp.sessionId === sessionId && (exp.role === 'user' || exp.role === 'assistant'))
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
      .slice(-16);
    recentTurns = recentExps.map((exp) => ({
      experienceId: exp.id,
      role: exp.role as 'user' | 'assistant',
      content: exp.content,
      createdAt: Date.parse(exp.occurredAt) || undefined,
    }));
  }

  const latestUserUtterance =
    input.queryText ??
    [...incomingMessages].reverse().find((m) => m.role === 'user')?.content ??
    [...recentTurns].reverse().find((m) => m.role === 'user')?.content ??
    '';

  // Deterministic, sub-millisecond natural conversational correction check before retrieval
  // so user corrections, rejections, category opt-outs, or deletions take effect immediately.
  let pueProfileDeleted = false;
  if (latestUserUtterance.trim()) {
    try {
      const corrRes = await runtime.pueCorrectionService.processNaturalConversationalCorrection({
        userId: pueUserId,
        authorizedUserId: pueUserId,
        utterance: latestUserUtterance,
        nowIso,
      });
      if (corrRes.profileDeleted) {
        pueProfileDeleted = true;
      }
    } catch {
      // Non-blocking: retrieval continues safely even if correction parsing fails
    }
  }

  // Read-only PUE retrieval (never triggers LLM writes or blocks foreground chat/voice on failure)
  const pueQueryText = latestUserUtterance;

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
    ...(input.listenSnapshot ? { listenSnapshot: input.listenSnapshot } : {}),
    ...(input.pinnedListenSessionId !== undefined
      ? { pinnedListenSessionId: input.pinnedListenSessionId }
      : {}),
    ...(input.clientTimeZone ? { clientTimeZone: input.clientTimeZone } : {}),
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
      ...(input.listenSnapshot ? { listenSnapshot: input.listenSnapshot } : {}),
      ...(input.pinnedListenSessionId !== undefined
        ? { pinnedListenSessionId: input.pinnedListenSessionId }
        : {}),
      ...(input.clientTimeZone ? { clientTimeZone: input.clientTimeZone } : {}),
      nowIso,
      model: input.model,
      countTokensHook: input.countTokensHook,
    });
  }

  const trimmedSummary = typeof input.contextSummary === 'string' ? input.contextSummary.trim() : '';
  const hasMemoriesInSnapshot = Object.keys(runtime.controller.getSnapshot().memories).length > 0;
  if (
    trimmedSummary &&
    (!packed.workspaceContextBlock.trim() ||
      !hasMemoriesInSnapshot ||
      (input.channelMode === 'live' && packed.recentMessages.length === 0))
  ) {
    packed = {
      ...packed,
      systemInstruction: `${packed.systemInstruction}\n\nContinuity notes from earlier in this lifelong conversation:\n${trimmedSummary}`,
    };
  }

  const dayChangedPrompt = buildDayChangedSystemPrompt({
    previousTimestampMs: previousTurnTimestampMs,
    nowMs,
    timeZone: input.clientTimeZone,
  });
  if (dayChangedPrompt && packed.allocation.remainingHeadroom >= 80) {
    packed = {
      ...packed,
      systemInstruction: `${packed.systemInstruction}\n\n${dayChangedPrompt}`,
    };
  }

  // Gemini Live connects with systemInstruction at session creation rather than multi-turn `contents`.
  // Embed the most recent chronological turns directly into systemInstruction so Live Voice never forgets recent context after cutting/reconnecting.
  if (input.channelMode === 'live' && packed.recentMessages.length > 0) {
    const formattedRecent = packed.recentMessages
      .slice(-16)
      .map((turn) => {
        const speaker = turn.role === 'user' ? 'User' : 'Miruo';
        const clean = turn.content.replace(/\s+/g, ' ').trim();
        const clipped = clean.length > 480 ? `${clean.slice(0, 477).trimEnd()}...` : clean;
        return `- ${speaker}: ${clipped}`;
      })
      .join('\n');
    if (formattedRecent) {
      packed = {
        ...packed,
        systemInstruction: `${packed.systemInstruction}\n\nMost recent conversation turns (immediate continuity — pick up naturally from here without asking the user to repeat themselves):\n${formattedRecent}`,
      };
    }
  }

  recordRetrievalTrace(packed.retrievalTrace);

  return {
    sessionId,
    packed,
    snapshot: buildCompactMemoryTransportSnapshot(runtime.controller.getSnapshot()),
    pueSnapshot: safeReadCompactPueSnapshot(runtime.pueRepo, pueUserId),
    pueContext,
    pueProfileDeleted,
    listenCitations: packed.listenCitations ?? [],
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
 * Executes explicit user confirmation, correction, rejection, category opt-out,
 * or profile deletion against the user-isolated PUE repository.
 */
export async function applyServerPueCorrection(
  input: ServerPueCorrectionInput,
): Promise<ServerPueCorrectionOutput> {
  const sessionId = resolveSessionId(input.sessionId);
  const pueUserId = resolvePueUserId(sessionId, input.userId);
  const authorizedUserId =
    typeof input.authorizedUserId === 'string' && input.authorizedUserId.trim()
      ? input.authorizedUserId.trim()
      : pueUserId;

  if (authorizedUserId !== pueUserId) {
    globalPueTelemetry.recordPrivacyViolation('applyServerPueCorrection: cross-user attempt');
    throw new UserCorrectionError(
      'Authorization violation: cannot modify another user’s understanding profile.',
      403,
    );
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const runtime = getOrCreateSessionRuntime(
    sessionId,
    undefined,
    undefined,
    input.pueSnapshot,
    pueUserId,
  );

  const actionReq: PueCorrectionActionRequest = {
    ...input.correction,
    userId: pueUserId,
    authorizedUserId,
    nowIso,
  } as PueCorrectionActionRequest;

  const result = await runtime.pueCorrectionService.applyAction(actionReq);
  return {
    sessionId,
    userId: pueUserId,
    result,
    pueSnapshot: safeReadCompactPueSnapshot(runtime.pueRepo, pueUserId),
    pueProfileDeleted: result.profileDeleted,
  };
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
  const authorizedUserId =
    typeof input.authorizedUserId === 'string' && input.authorizedUserId.trim()
      ? input.authorizedUserId.trim()
      : pueUserId;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const runtime = getOrCreateSessionRuntime(
    sessionId,
    input.memorySnapshot,
    input.llmCaller,
    input.pueSnapshot,
    pueUserId,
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

  let pueProfileDeleted = false;
  if (input.correction && !input.skipPueSync) {
    const explicitResult = await runtime.pueCorrectionService.applyAction({
      ...input.correction,
      userId: pueUserId,
      authorizedUserId,
      nowIso,
    } as PueCorrectionActionRequest);
    if (explicitResult.profileDeleted) {
      pueProfileDeleted = true;
    }
  }

  // Also detect spoken/text natural user corrections in synced user turns
  if (!input.skipPueSync && !pueProfileDeleted && authorizedUserId === pueUserId) {
    for (const turn of turns) {
      if (turn.role !== 'user' || !turn.content.trim()) continue;
      try {
        const naturalCorr = await runtime.pueCorrectionService.processNaturalConversationalCorrection({
          userId: pueUserId,
          authorizedUserId,
          utterance: turn.content,
          nowIso,
        });
        if (naturalCorr.profileDeleted) {
          pueProfileDeleted = true;
          break;
        }
      } catch {
        // Non-blocking
      }
    }
  }

  let pueReport: PueCoordinatorCycleReport | null = null;
  const shouldRunPue =
    !input.skipPueSync &&
    !pueProfileDeleted &&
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
    pueSnapshot: safeReadCompactPueSnapshot(runtime.pueRepo, pueUserId),
    pueProfileDeleted,
    report,
    pueReport,
    skippedDuplicateExtraction: alreadyExtractedAllTurns,
  };
}
