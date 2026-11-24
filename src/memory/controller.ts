import {
  TEMPORAL_GRANULARITIES,
  createDeterministicId,
  createPrefixedId,
  isValidPrefixedId,
  normalizeSlug,
  sanitizeMemoryProposal,
  type CoreMemoryComponent,
  type ExperienceRecord,
  type MemoryCommitProposal,
  type MemoryRecord,
  type SessionWorkingMemoryComponent,
  type TemporalConsolidationProposal,
  type TemporalNode,
} from './contracts.js';
import {
  cloneMemorySnapshot,
  migrateLegacyMessagesToExperiences,
  type LegacyThreadMessageLike,
  type MemoryStoreAdapter,
  type MemoryStoreSnapshot,
} from './store.js';

export class MemoryControllerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryControllerError';
  }
}

function estimateTokensApprox(value: unknown): number {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil(serialized.length / 4));
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Single-writer transactional Memory Controller.
 * All worker proposals must pass validation & L0 provenance checks here
 * before mutating L0/L1/L2 or Temporal Tree state.
 */
export class MemoryController {
  private readonly adapter: MemoryStoreAdapter;

  constructor(adapter: MemoryStoreAdapter) {
    this.adapter = adapter;
  }

  public getSnapshot(): MemoryStoreSnapshot {
    return this.adapter.readSnapshot();
  }

  public appendExperience(
    input: Omit<ExperienceRecord, 'id'> & { id?: string },
  ): ExperienceRecord {
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!content && !input.attachmentMeta) {
      throw new MemoryControllerError('ExperienceRecord content cannot be empty.');
    }

    const occurredAt =
      typeof input.occurredAt === 'string' && !Number.isNaN(Date.parse(input.occurredAt))
        ? input.occurredAt
        : new Date().toISOString();

    const id =
      input.id && isValidPrefixedId(input.id)
        ? input.id.trim()
        : createPrefixedId('message');

    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    if (snapshot.experiences[id]) {
      return snapshot.experiences[id];
    }

    const record: ExperienceRecord = {
      id,
      sessionId: input.sessionId.trim() || 'default_stream',
      channel: input.channel,
      role: input.role,
      content,
      occurredAt,
      ...(input.attachmentMeta ? { attachmentMeta: input.attachmentMeta } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: dedupeStrings(input.tags) } : {}),
    };

    snapshot.experiences[id] = record;
    snapshot.updatedAt = new Date().toISOString();
    this.adapter.writeSnapshot(snapshot);
    return record;
  }

  public migrateLegacyMessages(
    messages: readonly LegacyThreadMessageLike[],
    sessionId = 'default_stream',
  ): { added: number; skipped: number } {
    const converted = migrateLegacyMessagesToExperiences(messages, sessionId);
    if (converted.length === 0) {
      return { added: 0, skipped: messages.length };
    }

    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    let added = 0;
    let skipped = 0;

    for (const exp of converted) {
      if (snapshot.experiences[exp.id]) {
        skipped += 1;
      } else {
        snapshot.experiences[exp.id] = exp;
        added += 1;
      }
    }

    if (added > 0) {
      snapshot.updatedAt = new Date().toISOString();
      this.adapter.writeSnapshot(snapshot);
    }

    return { added, skipped: skipped + (messages.length - converted.length) };
  }

  public commitMemoryProposal(
    proposal: MemoryCommitProposal,
    nowIso: string = new Date().toISOString(),
  ): { record: MemoryRecord; supersededId: string | null } {
    const validation = sanitizeMemoryProposal(proposal, nowIso);
    if (!validation.valid || !validation.sanitized) {
      throw new MemoryControllerError(
        `Invalid memory proposal: ${validation.errors.join('; ')}`,
      );
    }

    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const nextRecord = validation.sanitized;

    // Invariant: Every source_ref must point to an authoritative L0 ExperienceRecord
    for (const refId of nextRecord.metadata.source_refs) {
      if (!snapshot.experiences[refId]) {
        throw new MemoryControllerError(
          `Referential integrity violation: source_ref "${refId}" does not exist in L0 Experience Archive.`,
        );
      }
    }

    let supersededId: string | null = null;
    if (nextRecord.metadata.supersedes) {
      const targetId = nextRecord.metadata.supersedes;
      const previous = snapshot.memories[targetId];
      if (!previous) {
        throw new MemoryControllerError(
          `Cannot supersede unknown memory "${targetId}".`,
        );
      }
      supersededId = targetId;
      previous.metadata.status = 'superseded';
      previous.metadata.temporal.valid_until = nowIso;
      previous.version += 1;
      previous.updatedAt = nowIso;

      if (
        !nextRecord.metadata.relations.some(
          (r) => r.type === 'supersedes' && r.target === targetId,
        )
      ) {
        nextRecord.metadata.relations.push({ type: 'supersedes', target: targetId });
      }
    }

    const existingSameId = snapshot.memories[nextRecord.metadata.id];
    if (existingSameId) {
      nextRecord.version = existingSameId.version + 1;
      nextRecord.metadata.access_count = existingSameId.metadata.access_count;
      nextRecord.metadata.last_accessed_at = existingSameId.metadata.last_accessed_at;
    }

    snapshot.memories[nextRecord.metadata.id] = nextRecord;
    snapshot.updatedAt = nowIso;
    this.adapter.writeSnapshot(snapshot);

    return { record: nextRecord, supersededId };
  }

  public supersedeMemory(
    oldMemoryId: string,
    replacementProposal: MemoryCommitProposal,
    nowIso: string = new Date().toISOString(),
  ): { record: MemoryRecord; supersededId: string | null } {
    return this.commitMemoryProposal(
      {
        ...replacementProposal,
        supersedes: oldMemoryId,
      },
      nowIso,
    );
  }

  public upsertTemporalNode(
    proposal: TemporalConsolidationProposal,
    nowIso: string = new Date().toISOString(),
  ): TemporalNode {
    if (!TEMPORAL_GRANULARITIES.includes(proposal.granularity)) {
      throw new MemoryControllerError(`Invalid temporal granularity: ${String(proposal.granularity)}`);
    }
    const startMs = Date.parse(proposal.start_at);
    const endMs = Date.parse(proposal.end_at);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) {
      throw new MemoryControllerError('TemporalNode start_at and end_at must form a valid range.');
    }
    const summary = proposal.summary.trim();
    if (!summary) {
      throw new MemoryControllerError('TemporalNode summary cannot be empty.');
    }

    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const evidenceRefs = dedupeStrings(proposal.evidence_refs);
    if (evidenceRefs.length === 0) {
      throw new MemoryControllerError(
        'TemporalNode must link to at least one evidence_ref to prevent summary-of-summary drift.',
      );
    }

    for (const refId of evidenceRefs) {
      if (!snapshot.experiences[refId] && !snapshot.memories[refId]) {
        throw new MemoryControllerError(
          `TemporalNode evidence_ref "${refId}" does not exist in L0 or L2.`,
        );
      }
    }

    const id = createDeterministicId(
      'temporal',
      `${proposal.granularity}:${proposal.start_at}:${proposal.end_at}`,
    );
    const existing = snapshot.temporalNodes[id];
    const messageCount = evidenceRefs.filter((ref) => Boolean(snapshot.experiences[ref])).length;
    const episodeCount = evidenceRefs.filter((ref) => Boolean(snapshot.memories[ref])).length;

    const node: TemporalNode = {
      id,
      granularity: proposal.granularity,
      start_at: proposal.start_at,
      end_at: proposal.end_at,
      summary: summary.slice(0, 1200),
      topics: dedupeStrings(proposal.topics.map((t) => normalizeSlug(t, ''))).filter(Boolean),
      entities: dedupeStrings(proposal.entities.map((e) => normalizeSlug(e, ''))).filter(Boolean),
      key_decisions: dedupeStrings(proposal.key_decisions),
      open_loop_refs: dedupeStrings(proposal.open_loop_refs),
      child_refs: dedupeStrings(proposal.child_refs),
      evidence_refs: evidenceRefs,
      coverage: {
        message_count: messageCount,
        episode_count: episodeCount,
        completeness_score: evidenceRefs.length > 0 ? 1 : 0.5,
      },
      consolidation_status: evidenceRefs.length > 0 ? 'reconciled' : 'draft',
      version: existing ? existing.version + 1 : 1,
      updatedAt: nowIso,
    };

    snapshot.temporalNodes[id] = node;
    snapshot.updatedAt = nowIso;
    this.adapter.writeSnapshot(snapshot);
    return node;
  }

  public recordMemoryAccess(
    memoryIds: readonly string[],
    accessedAtIso: string = new Date().toISOString(),
  ): number {
    if (memoryIds.length === 0) return 0;
    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    let updatedCount = 0;

    for (const id of dedupeStrings(memoryIds)) {
      const record = snapshot.memories[id];
      if (!record) continue;
      record.metadata.access_count += 1;
      record.metadata.last_accessed_at = accessedAtIso;
      updatedCount += 1;
    }

    if (updatedCount > 0) {
      snapshot.updatedAt = accessedAtIso;
      this.adapter.writeSnapshot(snapshot);
    }
    return updatedCount;
  }

  public resolveOpenLoop(
    memoryId: string,
    nextStatus: 'resolved' | 'archived' = 'resolved',
    nowIso: string = new Date().toISOString(),
  ): MemoryRecord {
    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const existing = snapshot.memories[memoryId];
    if (!existing) {
      throw new MemoryControllerError(`Open loop "${memoryId}" not found.`);
    }
    existing.metadata.status = nextStatus;
    existing.metadata.temporal.valid_until = nowIso;
    existing.metadata.last_verified_at = nowIso;
    existing.version += 1;
    existing.updatedAt = nowIso;

    snapshot.updatedAt = nowIso;
    this.adapter.writeSnapshot(snapshot);
    return existing;
  }

  public updateSessionMemory(
    sessionId: string,
    patch: Partial<
      Pick<
        SessionWorkingMemoryComponent,
        | 'topic'
        | 'userIntent'
        | 'activeEntities'
        | 'currentState'
        | 'sessionDecisions'
        | 'unresolvedQuestions'
        | 'shortTermRefs'
      >
    >,
    nowIso: string = new Date().toISOString(),
  ): SessionWorkingMemoryComponent {
    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const current: SessionWorkingMemoryComponent = snapshot.sessions[sessionId] ?? {
      sessionId,
      topic: '',
      userIntent: '',
      activeEntities: [],
      currentState: 'active',
      sessionDecisions: [],
      unresolvedQuestions: [],
      shortTermRefs: [],
      updatedAt: nowIso,
      tokenEstimate: 0,
    };

    const updated: SessionWorkingMemoryComponent = {
      ...current,
      ...(patch.topic !== undefined ? { topic: patch.topic.trim() } : {}),
      ...(patch.userIntent !== undefined ? { userIntent: patch.userIntent.trim() } : {}),
      ...(patch.activeEntities !== undefined
        ? { activeEntities: dedupeStrings(patch.activeEntities.map((e) => normalizeSlug(e, ''))).filter(Boolean) }
        : {}),
      ...(patch.currentState !== undefined ? { currentState: patch.currentState.trim() } : {}),
      ...(patch.sessionDecisions !== undefined
        ? { sessionDecisions: dedupeStrings(patch.sessionDecisions) }
        : {}),
      ...(patch.unresolvedQuestions !== undefined
        ? { unresolvedQuestions: dedupeStrings(patch.unresolvedQuestions) }
        : {}),
      ...(patch.shortTermRefs !== undefined
        ? { shortTermRefs: dedupeStrings(patch.shortTermRefs) }
        : {}),
      updatedAt: nowIso,
      tokenEstimate: 0,
    };
    updated.tokenEstimate = estimateTokensApprox(updated);

    snapshot.sessions[sessionId] = updated;
    snapshot.updatedAt = nowIso;
    this.adapter.writeSnapshot(snapshot);
    return updated;
  }

  public setCoreMemory(
    core: Omit<CoreMemoryComponent, 'tokenEstimate'>,
    nowIso: string = new Date().toISOString(),
  ): CoreMemoryComponent {
    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const nextCore: CoreMemoryComponent = {
      profileSummary: core.profileSummary.trim(),
      communicationPreferences: dedupeStrings(core.communicationPreferences),
      activeGoals: dedupeStrings(core.activeGoals),
      activeProjects: dedupeStrings(core.activeProjects),
      keyRelationships: dedupeStrings(core.keyRelationships),
      priorityOpenLoops: dedupeStrings(core.priorityOpenLoops),
      recordRefs: dedupeStrings(core.recordRefs),
      tokenEstimate: 0,
    };
    nextCore.tokenEstimate = estimateTokensApprox(nextCore);

    snapshot.coreMemory = nextCore;
    snapshot.updatedAt = nowIso;
    this.adapter.writeSnapshot(snapshot);
    return nextCore;
  }

  public removeOrExpireByRetention(nowIso: string = new Date().toISOString()): {
    removedMemoryIds: string[];
    removedExperienceIds: string[];
  } {
    const nowMs = Date.parse(nowIso);
    if (Number.isNaN(nowMs)) {
      throw new MemoryControllerError('Invalid timestamp passed to removeOrExpireByRetention.');
    }

    const snapshot = cloneMemorySnapshot(this.adapter.readSnapshot());
    const removedMemoryIds: string[] = [];
    const oneDayMs = 24 * 60 * 60 * 1000;
    const sevenDaysMs = 7 * oneDayMs;

    for (const [id, record] of Object.entries(snapshot.memories)) {
      const policy = record.metadata.retention_policy;
      const recordedMs = Date.parse(record.metadata.temporal.recorded_at);
      const validUntilMs = record.metadata.temporal.valid_until
        ? Date.parse(record.metadata.temporal.valid_until)
        : null;

      if (policy === 'lifelong') continue;

      const expiredByValidity =
        validUntilMs !== null &&
        !Number.isNaN(validUntilMs) &&
        validUntilMs <= nowMs &&
        record.metadata.status === 'archived';
      const expiredEphemeral =
        policy === 'ephemeral' && !Number.isNaN(recordedMs) && nowMs - recordedMs > oneDayMs;
      const expiredSession =
        policy === 'session' && !Number.isNaN(recordedMs) && nowMs - recordedMs > sevenDaysMs;

      if (expiredEphemeral || expiredSession || expiredByValidity) {
        delete snapshot.memories[id];
        removedMemoryIds.push(id);
      }
    }

    if (removedMemoryIds.length > 0) {
      snapshot.updatedAt = nowIso;
      this.adapter.writeSnapshot(snapshot);
    }

    return {
      removedMemoryIds,
      removedExperienceIds: [],
    };
  }
}
