/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 2 (P3.2): Read-only Phase 2 (v2) Memory Engine Adapters.
 * - MemoryEventAdapter: consumes completed v2 ExperienceRecord / MemoryRecord events
 *   with checkpoint tracking and deterministic idempotency keys.
 * - MemoryEvidenceProvider (V2SnapshotMemoryEvidenceProvider): strictly read-only
 *   historical evidence lookup backed by v2 `retrieveFromMemorySnapshot` & L0-L2 records,
 *   with strict userId / sessionId isolation.
 *
 * Strictly browser-safe (zero Node fs/path imports).
 */

import {
  PUE_PIPELINE_VERSION,
  createPueIdempotencyKey,
  isValidIsoTimestamp,
  type EvidenceSourceType,
  type UnderstandingDimension,
} from './contracts.js';
import type { UnderstandingRepository } from './repository.js';
import type { MemoryEventCheckpoint } from './transport.js';
import type {
  ExperienceRecord,
  MemoryCategory,
  MemoryRecord,
  MemorySensitivity,
} from '../memory/contracts.js';
import {
  retrieveFromMemorySnapshot,
  tokenizeForRetrieval,
  understandRetrievalQuery,
} from '../memory/retriever.js';
import {
  cloneMemorySnapshot,
  type MemoryStoreAdapter,
  type MemoryStoreSnapshot,
} from '../memory/store.js';

export class PueIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PueIsolationError';
  }
}

export interface MemoryEvidence {
  memoryId: string;
  userId: string;
  recordKind: 'experience' | 'memory';
  content: string;
  summary?: string;
  occurredAt: string;
  sourceType: EvidenceSourceType;
  category?: MemoryCategory;
  entities?: string[];
  sensitivity?: MemorySensitivity;
  sourceRefs?: string[];
}

export interface MemoryEvidenceSearchOptions {
  dimensions?: UnderstandingDimension[];
  from?: string;
  to?: string;
  limit?: number;
  includeSensitivities?: MemorySensitivity[];
}

export interface MemoryEvidenceProvider {
  searchEvidence(
    userId: string,
    query: string,
    options?: MemoryEvidenceSearchOptions,
  ): Promise<MemoryEvidence[]>;

  getEvidenceByIds(
    userId: string,
    memoryIds: string[],
  ): Promise<MemoryEvidence[]>;
}

export type V2SnapshotSource =
  | ((userId: string) => MemoryStoreSnapshot | Pick<MemoryStoreAdapter, 'readSnapshot'> | null | undefined)
  | {
      ownerUserId: string;
      getSnapshot: () => MemoryStoreSnapshot | Pick<MemoryStoreAdapter, 'readSnapshot'>;
      allowedSessionIds?: ReadonlySet<string>;
    };

export interface V2SnapshotProviderOptions {
  source: V2SnapshotSource;
  allowedSessionsResolver?: (userId: string) => ReadonlySet<string> | null | undefined;
}

const DIMENSION_TO_V2_CATEGORIES: Record<UnderstandingDimension, readonly MemoryCategory[]> = {
  identity: ['identity', 'knowledge'],
  behavioral_patterns: ['insights', 'events_decisions'],
  goals_motivations: ['goals', 'projects'],
  preferences: ['preferences'],
  relationships: ['relationships'],
  life_context: ['projects', 'events_decisions', 'open_loops'],
  self_reflection: ['insights', 'goals', 'events_decisions'],
};

export function mapDimensionsToV2Categories(
  dimensions?: readonly UnderstandingDimension[],
): MemoryCategory[] | undefined {
  if (!dimensions || dimensions.length === 0) return undefined;
  const categories = new Set<MemoryCategory>();
  for (const dim of dimensions) {
    for (const cat of DIMENSION_TO_V2_CATEGORIES[dim] ?? []) {
      categories.add(cat);
    }
  }
  return categories.size > 0 ? Array.from(categories) : undefined;
}

function resolveSourceTypeFromExperience(exp?: ExperienceRecord): EvidenceSourceType {
  if (!exp) return 'other';
  if (exp.channel === 'live') return 'voice_transcript';
  if (exp.channel === 'chat') return 'conversation';
  return 'other';
}

function resolveSnapshotValue(
  raw: MemoryStoreSnapshot | Pick<MemoryStoreAdapter, 'readSnapshot'> | null | undefined,
): MemoryStoreSnapshot | null {
  if (!raw) return null;
  const snap = typeof (raw as Pick<MemoryStoreAdapter, 'readSnapshot'>).readSnapshot === 'function'
    ? (raw as Pick<MemoryStoreAdapter, 'readSnapshot'>).readSnapshot()
    : (raw as MemoryStoreSnapshot);
  if (!snap || snap.schemaVersion !== 2) return null;
  // Clone so no downstream consumer can ever mutate the underlying v2 store snapshot
  return cloneMemorySnapshot(snap);
}

function isWithinRange(iso: string, from?: string, to?: string): boolean {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return false;
  if (from) {
    const fromTs = Date.parse(from);
    if (!Number.isNaN(fromTs) && ts < fromTs) return false;
  }
  if (to) {
    const toTs = Date.parse(to);
    if (!Number.isNaN(toTs) && ts > toTs) return false;
  }
  return true;
}

function isExperienceAllowedForSessions(
  exp: ExperienceRecord,
  allowedSessions: ReadonlySet<string> | null,
): boolean {
  if (!allowedSessions) return true;
  return allowedSessions.has(exp.sessionId);
}

function isMemoryAllowedForSessions(
  mem: MemoryRecord,
  snapshot: MemoryStoreSnapshot,
  allowedSessions: ReadonlySet<string> | null,
): boolean {
  if (!allowedSessions) return true;
  if (mem.metadata.source_refs.length === 0) return false;
  let sawExistingRef = false;
  for (const ref of mem.metadata.source_refs) {
    const exp = snapshot.experiences[ref];
    if (!exp) continue;
    sawExistingRef = true;
    if (!allowedSessions.has(exp.sessionId)) {
      return false;
    }
  }
  return sawExistingRef;
}

function buildIsolatedSnapshotView(
  snapshot: MemoryStoreSnapshot,
  allowedSessions: ReadonlySet<string> | null,
): MemoryStoreSnapshot {
  if (!allowedSessions) return snapshot;
  const filteredExperiences: Record<string, ExperienceRecord> = {};
  for (const [id, exp] of Object.entries(snapshot.experiences)) {
    if (isExperienceAllowedForSessions(exp, allowedSessions)) {
      filteredExperiences[id] = exp;
    }
  }
  const filteredMemories: Record<string, MemoryRecord> = {};
  for (const [id, mem] of Object.entries(snapshot.memories)) {
    if (isMemoryAllowedForSessions(mem, snapshot, allowedSessions)) {
      filteredMemories[id] = mem;
    }
  }
  return {
    ...snapshot,
    experiences: filteredExperiences,
    memories: filteredMemories,
  };
}

/**
 * Read-only adapter implementing MemoryEvidenceProvider over v2 MemoryStoreSnapshots.
 * Enforces strict userId & sessionId isolation and never mutates v2 state.
 */
export class V2SnapshotMemoryEvidenceProvider implements MemoryEvidenceProvider {
  private readonly source: V2SnapshotSource;
  private readonly allowedSessionsResolver?: (
    userId: string,
  ) => ReadonlySet<string> | null | undefined;

  constructor(config: V2SnapshotSource | V2SnapshotProviderOptions) {
    if (typeof config === 'function' || 'ownerUserId' in config) {
      this.source = config;
    } else {
      this.source = config.source;
      this.allowedSessionsResolver = config.allowedSessionsResolver;
    }
  }

  private resolveScopedSnapshot(userId: string): {
    userId: string;
    snapshot: MemoryStoreSnapshot | null;
    allowedSessions: ReadonlySet<string> | null;
  } {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) {
      throw new PueIsolationError('Cannot access v2 evidence without a non-empty userId.');
    }

    if (typeof this.source !== 'function') {
      if (this.source.ownerUserId !== cleanUserId) {
        throw new PueIsolationError(
          `Cross-user v2 evidence access denied for "${cleanUserId}".`,
        );
      }
      const rawSnap = resolveSnapshotValue(this.source.getSnapshot());
      const allowedSessions =
        this.source.allowedSessionIds ?? this.allowedSessionsResolver?.(cleanUserId) ?? null;
      return {
        userId: cleanUserId,
        snapshot: rawSnap ? buildIsolatedSnapshotView(rawSnap, allowedSessions) : null,
        allowedSessions,
      };
    }

    const rawSnap = resolveSnapshotValue(this.source(cleanUserId));
    const allowedSessions = this.allowedSessionsResolver?.(cleanUserId) ?? null;
    return {
      userId: cleanUserId,
      snapshot: rawSnap ? buildIsolatedSnapshotView(rawSnap, allowedSessions) : null,
      allowedSessions,
    };
  }

  public async searchEvidence(
    userId: string,
    query: string,
    options: MemoryEvidenceSearchOptions = {},
  ): Promise<MemoryEvidence[]> {
    const scoped = this.resolveScopedSnapshot(userId);
    if (!scoped.snapshot) return [];

    const snapshot = scoped.snapshot;
    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 12)));
    const includeSensitivities: MemorySensitivity[] = options.includeSensitivities ?? [
      'normal',
      'private',
    ];
    const targetCategories = mapDimensionsToV2Categories(options.dimensions);

    const knownEntities = Array.from(
      new Set(Object.values(snapshot.memories).flatMap((m) => m.metadata.entities)),
    );
    const parsedQuery = understandRetrievalQuery(query || 'personal context', {
      knownEntities,
      includeSensitivities,
      needsEvidence: true,
      maxRecords: limit,
    });

    const retrievalResult = retrieveFromMemorySnapshot(
      snapshot,
      {
        ...parsedQuery,
        ...(targetCategories ? { targetCategories } : {}),
        ...(options.from || options.to
          ? {
              timeWindow: {
                ...(options.from ? { startAt: options.from } : {}),
                ...(options.to ? { endAt: options.to } : {}),
              },
            }
          : parsedQuery.timeWindow
            ? { timeWindow: parsedQuery.timeWindow }
            : {}),
        includeSensitivities,
        needsEvidence: true,
        maxRecords: limit,
      },
      { maxRecords: limit, maxEvidenceRecords: limit },
    );

    const results: MemoryEvidence[] = [];
    const seenIds = new Set<string>();

    for (const mem of retrievalResult.memories) {
      if (!isWithinRange(mem.metadata.temporal.occurred_at, options.from, options.to)) {
        continue;
      }
      if (targetCategories && !targetCategories.includes(mem.metadata.category)) {
        continue;
      }
      const primaryRefExp = mem.metadata.source_refs
        .map((id) => snapshot.experiences[id])
        .find(Boolean);

      seenIds.add(mem.metadata.id);
      results.push({
        memoryId: mem.metadata.id,
        userId: scoped.userId,
        recordKind: 'memory',
        content: mem.content,
        summary: mem.metadata.summary,
        occurredAt: mem.metadata.temporal.occurred_at,
        sourceType: resolveSourceTypeFromExperience(primaryRefExp),
        category: mem.metadata.category,
        entities: [...mem.metadata.entities],
        sensitivity: mem.metadata.sensitivity,
        sourceRefs: [...mem.metadata.source_refs],
      });
    }

    for (const exp of retrievalResult.evidenceRecords) {
      if (results.length >= limit) break;
      if (seenIds.has(exp.id)) continue;
      if (!isWithinRange(exp.occurredAt, options.from, options.to)) continue;
      seenIds.add(exp.id);
      results.push({
        memoryId: exp.id,
        userId: scoped.userId,
        recordKind: 'experience',
        content: exp.content,
        occurredAt: exp.occurredAt,
        sourceType: resolveSourceTypeFromExperience(exp),
      });
    }

    // Direct L0 lexical fallback for recent turns not yet promoted into v2 L2 records
    if (results.length < limit) {
      const queryTokens = tokenizeForRetrieval(query);
      const candidates = Object.values(snapshot.experiences)
        .filter((exp) => {
          if (seenIds.has(exp.id)) return false;
          if (!isWithinRange(exp.occurredAt, options.from, options.to)) return false;
          if (queryTokens.length === 0) return true;
          const expTokens = new Set(tokenizeForRetrieval(exp.content));
          return queryTokens.some((qt) => expTokens.has(qt));
        })
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

      for (const exp of candidates) {
        if (results.length >= limit) break;
        seenIds.add(exp.id);
        results.push({
          memoryId: exp.id,
          userId: scoped.userId,
          recordKind: 'experience',
          content: exp.content,
          occurredAt: exp.occurredAt,
          sourceType: resolveSourceTypeFromExperience(exp),
        });
      }
    }

    return results.slice(0, limit);
  }

  public async getEvidenceByIds(
    userId: string,
    memoryIds: string[],
  ): Promise<MemoryEvidence[]> {
    const scoped = this.resolveScopedSnapshot(userId);
    if (!scoped.snapshot || !Array.isArray(memoryIds) || memoryIds.length === 0) {
      return [];
    }

    const snapshot = scoped.snapshot;
    const seen = new Set<string>();
    const results: MemoryEvidence[] = [];

    for (const rawId of memoryIds) {
      if (typeof rawId !== 'string') continue;
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const exp = snapshot.experiences[id];
      if (exp) {
        results.push({
          memoryId: exp.id,
          userId: scoped.userId,
          recordKind: 'experience',
          content: exp.content,
          occurredAt: exp.occurredAt,
          sourceType: resolveSourceTypeFromExperience(exp),
        });
        continue;
      }

      const mem = snapshot.memories[id];
      if (mem && mem.metadata.sensitivity !== 'restricted') {
        const primaryRefExp = mem.metadata.source_refs
          .map((ref) => snapshot.experiences[ref])
          .find(Boolean);
        results.push({
          memoryId: mem.metadata.id,
          userId: scoped.userId,
          recordKind: 'memory',
          content: mem.content,
          summary: mem.metadata.summary,
          occurredAt: mem.metadata.temporal.occurred_at,
          sourceType: resolveSourceTypeFromExperience(primaryRefExp),
          category: mem.metadata.category,
          entities: [...mem.metadata.entities],
          sensitivity: mem.metadata.sensitivity,
          sourceRefs: [...mem.metadata.source_refs],
        });
      }
    }

    return results;
  }
}

// ---------------------------------------------------------------------------
// Memory Event Adapter (v2 -> v3 extraction job stream)
// ---------------------------------------------------------------------------

export type V2CompletedMemoryEvent =
  | {
      type: 'experience_recorded';
      userId: string;
      experience: ExperienceRecord;
      occurredAt?: string;
      recordedAt?: string;
    }
  | {
      type: 'memory_recorded';
      userId: string;
      memory: MemoryRecord;
      occurredAt?: string;
      recordedAt?: string;
    };

export interface NormalizedMemoryEvent {
  eventId: string;
  userId: string;
  sessionId: string;
  recordKind: 'experience' | 'memory';
  speakerRole?: 'user' | 'assistant' | 'event';
  sourceType: EvidenceSourceType;
  content: string;
  occurredAt: string;
  recordedAt: string;
  idempotencyKey: string;
}

export interface EventIngestionResult {
  dispatched: NormalizedMemoryEvent[];
  skippedDuplicates: string[];
  checkpoint: MemoryEventCheckpoint;
}

export interface MemoryEventAdapterOptions {
  repository: UnderstandingRepository;
  pipelineVersion?: string;
}

function isSupportedV2EventId(id: string): boolean {
  return id.startsWith('msg_') || id.startsWith('ep_') || id.startsWith('mem_');
}

export class MemoryEventAdapter {
  private readonly repository: UnderstandingRepository;
  private readonly pipelineVersion: string;

  constructor(options: MemoryEventAdapterOptions) {
    this.repository = options.repository;
    this.pipelineVersion = options.pipelineVersion ?? PUE_PIPELINE_VERSION;
  }

  public normalizeEvent(event: V2CompletedMemoryEvent): NormalizedMemoryEvent {
    const userId = typeof event.userId === 'string' ? event.userId.trim() : '';
    if (!userId) {
      throw new PueIsolationError('MemoryEventAdapter requires a non-empty userId.');
    }

    if (event.type === 'experience_recorded') {
      const exp = event.experience;
      if (!exp || !isSupportedV2EventId(exp.id)) {
        throw new Error(`Unsupported v2 ExperienceRecord ID "${exp?.id ?? 'unknown'}".`);
      }
      const occurredAt = isValidIsoTimestamp(event.occurredAt ?? exp.occurredAt)
        ? (event.occurredAt ?? exp.occurredAt)
        : new Date().toISOString();
      const recordedAt = isValidIsoTimestamp(event.recordedAt) ? event.recordedAt : occurredAt;
      return {
        eventId: exp.id,
        userId,
        sessionId: exp.sessionId,
        recordKind: 'experience',
        speakerRole: exp.role,
        sourceType: resolveSourceTypeFromExperience(exp),
        content: exp.content,
        occurredAt,
        recordedAt,
        idempotencyKey: createPueIdempotencyKey({
          userId,
          memoryId: exp.id,
          operationType: 'extract',
          pipelineVersion: this.pipelineVersion,
        }),
      };
    }

    const mem = event.memory;
    if (!mem || !isSupportedV2EventId(mem.metadata?.id)) {
      throw new Error(`Unsupported v2 MemoryRecord ID "${mem?.metadata?.id ?? 'unknown'}".`);
    }
    const occurredAt = isValidIsoTimestamp(event.occurredAt ?? mem.metadata.temporal.occurred_at)
      ? (event.occurredAt ?? mem.metadata.temporal.occurred_at)
      : new Date().toISOString();
    const recordedAt = isValidIsoTimestamp(event.recordedAt ?? mem.metadata.temporal.recorded_at)
      ? (event.recordedAt ?? mem.metadata.temporal.recorded_at)
      : occurredAt;

    return {
      eventId: mem.metadata.id,
      userId,
      sessionId: 'memory_l2',
      recordKind: 'memory',
      sourceType: 'conversation',
      content: mem.content || mem.metadata.summary,
      occurredAt,
      recordedAt,
      idempotencyKey: createPueIdempotencyKey({
        userId,
        memoryId: mem.metadata.id,
        operationType: 'extract',
        pipelineVersion: this.pipelineVersion,
      }),
    };
  }

  public async isAlreadyProcessed(
    userId: string,
    event: Pick<NormalizedMemoryEvent, 'eventId' | 'idempotencyKey'>,
    streamKey = 'default',
  ): Promise<boolean> {
    const checkpoint = await this.repository.getCheckpoint(userId, streamKey);
    if (checkpoint?.processedEventIds.includes(event.eventId)) {
      return true;
    }

    const exact = await this.repository.getProposalByIdempotencyKey(userId, event.idempotencyKey);
    if (exact) return true;

    const prefixed = await this.repository.listProposals(userId, {
      idempotencyPrefix: `${event.idempotencyKey}::`,
    });
    return prefixed.length > 0;
  }

  public async collectPendingEventsFromSnapshot(
    userId: string,
    snapshot: MemoryStoreSnapshot,
    options: {
      sessionIds?: ReadonlySet<string>;
      includeMemories?: boolean;
      streamKey?: string;
    } = {},
  ): Promise<NormalizedMemoryEvent[]> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) {
      throw new PueIsolationError('collectPendingEventsFromSnapshot requires non-empty userId.');
    }

    const streamKey = options.streamKey ?? 'default';
    const pending: NormalizedMemoryEvent[] = [];

    const experiences = Object.values(snapshot.experiences)
      .filter((exp) => !options.sessionIds || options.sessionIds.has(exp.sessionId))
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

    for (const exp of experiences) {
      if (!isSupportedV2EventId(exp.id)) continue;
      const normalized = this.normalizeEvent({
        type: 'experience_recorded',
        userId: cleanUserId,
        experience: exp,
      });
      if (!(await this.isAlreadyProcessed(cleanUserId, normalized, streamKey))) {
        pending.push(normalized);
      }
    }

    if (options.includeMemories) {
      const memories = Object.values(snapshot.memories)
        .filter((mem) => mem.metadata.status === 'active' && mem.metadata.sensitivity !== 'restricted')
        .sort((a, b) => a.metadata.temporal.occurred_at.localeCompare(b.metadata.temporal.occurred_at));

      for (const mem of memories) {
        if (options.sessionIds && !isMemoryAllowedForSessions(mem, snapshot, options.sessionIds)) {
          continue;
        }
        const normalized = this.normalizeEvent({
          type: 'memory_recorded',
          userId: cleanUserId,
          memory: mem,
        });
        if (!(await this.isAlreadyProcessed(cleanUserId, normalized, streamKey))) {
          pending.push(normalized);
        }
      }
    }

    return pending;
  }

  public async dispatchCompletedEvents(
    userId: string,
    events: readonly V2CompletedMemoryEvent[],
    onDispatch: (event: NormalizedMemoryEvent) => Promise<void> | void,
    options: {
      streamKey?: string;
      nowIso?: string;
    } = {},
  ): Promise<EventIngestionResult> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) {
      throw new PueIsolationError('dispatchCompletedEvents requires non-empty userId.');
    }
    const streamKey = options.streamKey ?? 'default';
    const nowIso = isValidIsoTimestamp(options.nowIso)
      ? options.nowIso
      : new Date().toISOString();

    const existingCp = await this.repository.getCheckpoint(cleanUserId, streamKey);
    const processedSet = new Set<string>(existingCp?.processedEventIds ?? []);
    let lastProcessedAt = existingCp?.lastProcessedAt ?? null;

    const dispatched: NormalizedMemoryEvent[] = [];
    const skippedDuplicates: string[] = [];

    for (const rawEvent of events) {
      if (rawEvent.userId.trim() !== cleanUserId) {
        throw new PueIsolationError(
          `Event userId "${rawEvent.userId}" does not match target user "${cleanUserId}".`,
        );
      }
      const normalized = this.normalizeEvent(rawEvent);
      if (
        processedSet.has(normalized.eventId) ||
        (await this.isAlreadyProcessed(cleanUserId, normalized, streamKey))
      ) {
        skippedDuplicates.push(normalized.eventId);
        continue;
      }

      await onDispatch(normalized);

      processedSet.add(normalized.eventId);
      if (!lastProcessedAt || normalized.occurredAt > lastProcessedAt) {
        lastProcessedAt = normalized.occurredAt;
      }
      dispatched.push(normalized);
    }

    const updatedCheckpoint: MemoryEventCheckpoint = {
      userId: cleanUserId,
      lastProcessedAt,
      processedEventIds: Array.from(processedSet),
      updatedAt: nowIso,
    };

    if (dispatched.length > 0 || !existingCp) {
      await this.repository.saveCheckpoint(updatedCheckpoint, streamKey);
    }

    return {
      dispatched,
      skippedDuplicates,
      checkpoint: updatedCheckpoint,
    };
  }
}
