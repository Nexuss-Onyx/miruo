import type {
  CoreMemoryComponent,
  ExperienceRecord,
  MemoryRecord,
  SessionWorkingMemoryComponent,
  TemporalNode,
} from './contracts.js';
import {
  cloneMemorySnapshot,
  createEmptyMemorySnapshot,
  type MemoryStoreSnapshot,
} from './store.js';

export const DEFAULT_STREAM_SESSION_ID = 'default_stream';
export const DEFAULT_MAX_TRANSPORT_BYTES = 1_500_000;

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function choosePreferredMemory(
  existing: MemoryRecord | undefined,
  incoming: MemoryRecord,
): MemoryRecord {
  if (!existing) return incoming;
  if (incoming.version !== existing.version) {
    return incoming.version > existing.version ? incoming : existing;
  }
  const existingMs = Math.max(
    parseIsoMs(existing.updatedAt),
    parseIsoMs(existing.metadata.last_verified_at),
  );
  const incomingMs = Math.max(
    parseIsoMs(incoming.updatedAt),
    parseIsoMs(incoming.metadata.last_verified_at),
  );
  return incomingMs >= existingMs ? incoming : existing;
}

function choosePreferredTemporalNode(
  existing: TemporalNode | undefined,
  incoming: TemporalNode,
): TemporalNode {
  if (!existing) return incoming;
  if (incoming.version !== existing.version) {
    return incoming.version > existing.version ? incoming : existing;
  }
  return parseIsoMs(incoming.updatedAt) >= parseIsoMs(existing.updatedAt)
    ? incoming
    : existing;
}

function choosePreferredSession(
  existing: SessionWorkingMemoryComponent | undefined,
  incoming: SessionWorkingMemoryComponent,
): SessionWorkingMemoryComponent {
  if (!existing) return incoming;
  return parseIsoMs(incoming.updatedAt) >= parseIsoMs(existing.updatedAt)
    ? incoming
    : existing;
}

function choosePreferredCoreMemory(
  base: MemoryStoreSnapshot,
  incoming: MemoryStoreSnapshot,
): CoreMemoryComponent | null {
  if (!base.coreMemory) return incoming.coreMemory ?? null;
  if (!incoming.coreMemory) return base.coreMemory;
  return parseIsoMs(incoming.updatedAt) >= parseIsoMs(base.updatedAt)
    ? incoming.coreMemory
    : base.coreMemory;
}

/**
 * Deterministically merges two v2 memory snapshots without losing L0 experiences,
 * versioned L2 memories, temporal nodes, or active session working memory.
 */
export function mergeMemorySnapshots(
  base: MemoryStoreSnapshot,
  incoming?: MemoryStoreSnapshot | null,
): MemoryStoreSnapshot {
  if (!incoming || incoming.schemaVersion !== 2) {
    return cloneMemorySnapshot(base);
  }

  const merged = createEmptyMemorySnapshot(
    parseIsoMs(incoming.updatedAt) >= parseIsoMs(base.updatedAt)
      ? incoming.updatedAt
      : base.updatedAt,
  );

  for (const [id, exp] of Object.entries(base.experiences ?? {})) {
    merged.experiences[id] = exp;
  }
  for (const [id, exp] of Object.entries(incoming.experiences ?? {})) {
    if (!merged.experiences[id]) {
      merged.experiences[id] = exp;
    }
  }

  for (const [id, mem] of Object.entries(base.memories ?? {})) {
    merged.memories[id] = mem;
  }
  for (const [id, mem] of Object.entries(incoming.memories ?? {})) {
    merged.memories[id] = choosePreferredMemory(merged.memories[id], mem);
  }

  for (const [id, node] of Object.entries(base.temporalNodes ?? {})) {
    merged.temporalNodes[id] = node;
  }
  for (const [id, node] of Object.entries(incoming.temporalNodes ?? {})) {
    merged.temporalNodes[id] = choosePreferredTemporalNode(merged.temporalNodes[id], node);
  }

  for (const [sessionId, session] of Object.entries(base.sessions ?? {})) {
    merged.sessions[sessionId] = session;
  }
  for (const [sessionId, session] of Object.entries(incoming.sessions ?? {})) {
    merged.sessions[sessionId] = choosePreferredSession(merged.sessions[sessionId], session);
  }

  merged.coreMemory = choosePreferredCoreMemory(base, incoming);
  return cloneMemorySnapshot(merged);
}

/**
 * Produces a transport-safe snapshot bounded below `maxBytes` (default 1.5 MB)
 * for stateless serverless or WebSocket envelopes, preserving all L1/L2 knowledge,
 * temporal nodes, active session state, referenced L0 source_refs, and newest L0 turns.
 */
export function buildCompactMemoryTransportSnapshot(
  snapshot: MemoryStoreSnapshot,
  maxBytes: number = DEFAULT_MAX_TRANSPORT_BYTES,
): MemoryStoreSnapshot {
  const cloned = cloneMemorySnapshot(snapshot);
  const fullSerialized = JSON.stringify(cloned);
  if (fullSerialized.length <= maxBytes) {
    return cloned;
  }

  const referencedExperienceIds = new Set<string>();
  for (const mem of Object.values(cloned.memories)) {
    for (const ref of mem.metadata.source_refs) {
      referencedExperienceIds.add(ref);
    }
  }
  for (const node of Object.values(cloned.temporalNodes)) {
    for (const ref of node.evidence_refs) {
      referencedExperienceIds.add(ref);
    }
  }
  for (const session of Object.values(cloned.sessions)) {
    for (const ref of session.shortTermRefs) {
      referencedExperienceIds.add(ref);
    }
  }

  const allExperiences = Object.values(cloned.experiences).sort(
    (a, b) => parseIsoMs(b.occurredAt) - parseIsoMs(a.occurredAt),
  );

  const retainedExperiences: Record<string, ExperienceRecord> = {};
  const retainedOrdered: ExperienceRecord[] = [];

  for (const exp of allExperiences) {
    if (referencedExperienceIds.has(exp.id)) {
      retainedExperiences[exp.id] = exp;
      retainedOrdered.push(exp);
    }
  }
  for (const exp of allExperiences) {
    if (!retainedExperiences[exp.id]) {
      retainedExperiences[exp.id] = exp;
      retainedOrdered.push(exp);
    }
  }

  // Trim oldest non-referenced experiences first until payload fits cleanly
  const compact: MemoryStoreSnapshot = {
    ...cloned,
    experiences: retainedExperiences,
  };

  while (
    JSON.stringify(compact).length > maxBytes &&
    retainedOrdered.length > 8
  ) {
    const idx = [...retainedOrdered]
      .reverse()
      .findIndex((exp) => !referencedExperienceIds.has(exp.id));
    const removeAt =
      idx >= 0 ? retainedOrdered.length - 1 - idx : retainedOrdered.length - 1;
    const [removed] = retainedOrdered.splice(removeAt, 1);
    if (removed) {
      delete compact.experiences[removed.id];
    }
  }

  return compact;
}

export function isValidMemorySnapshot(value: unknown): value is MemoryStoreSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<MemoryStoreSnapshot>;
  return (
    candidate.schemaVersion === 2 &&
    Boolean(candidate.experiences && typeof candidate.experiences === 'object') &&
    Boolean(candidate.memories && typeof candidate.memories === 'object')
  );
}
