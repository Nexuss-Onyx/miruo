/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 2 (P3.2): Portable understanding snapshot schema, serializer,
 * deterministic per-user merger, and bounded transport compactor.
 *
 * Strictly browser-safe (zero Node fs/path imports).
 * Never duplicates Phase 2 / v2 conversation transcripts or ExperienceRecords.
 */

import type {
  CorrectionEvent,
  ProfileRevision,
  ProposalStatus,
  UnderstandingAssertion,
  UnderstandingEvidence,
  UnderstandingProposal,
  UserUnderstandingSettings,
} from './contracts.js';

export const PUE_STORAGE_KEY = 'miruo_v3_pue_v1';
export const PUE_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PUE_MAX_TRANSPORT_BYTES = 512_000;
export const DEFAULT_MAX_CHECKPOINT_IDS = 2_000;

export interface MemoryEventCheckpoint {
  userId: string;
  lastProcessedAt: string | null;
  processedEventIds: string[];
  updatedAt: string;
}

export interface PueUserUnderstandingState {
  userId: string;
  revisionNumber: number;
  assertions: Record<string, UnderstandingAssertion>;
  evidence: Record<string, UnderstandingEvidence>;
  proposals: Record<string, UnderstandingProposal>;
  revisions: ProfileRevision[];
  corrections: CorrectionEvent[];
  settings: UserUnderstandingSettings;
  checkpoints: Record<string, MemoryEventCheckpoint>;
  updatedAt: string;
}

export interface PueRepositorySnapshot {
  schemaVersion: typeof PUE_SNAPSHOT_SCHEMA_VERSION;
  users: Record<string, PueUserUnderstandingState>;
  updatedAt: string;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function createEmptyUserUnderstandingState(
  userId: string,
  nowIso: string = new Date().toISOString(),
): PueUserUnderstandingState {
  const cleanUserId = userId.trim();
  if (!cleanUserId) {
    throw new Error('Cannot create PUE user state without a non-empty userId.');
  }
  return {
    userId: cleanUserId,
    revisionNumber: 0,
    assertions: {},
    evidence: {},
    proposals: {},
    revisions: [],
    corrections: [],
    settings: {
      userId: cleanUserId,
      disabledDimensions: [],
      updatedAt: nowIso,
    },
    checkpoints: {},
    updatedAt: nowIso,
  };
}

export function createEmptyPueSnapshot(
  nowIso: string = new Date().toISOString(),
): PueRepositorySnapshot {
  return {
    schemaVersion: PUE_SNAPSHOT_SCHEMA_VERSION,
    users: {},
    updatedAt: nowIso,
  };
}

export function clonePueSnapshot(snapshot: PueRepositorySnapshot): PueRepositorySnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as PueRepositorySnapshot;
}

export function isValidPueSnapshot(value: unknown): value is PueRepositorySnapshot {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Partial<PueRepositorySnapshot>;
  return (
    obj.schemaVersion === PUE_SNAPSHOT_SCHEMA_VERSION &&
    Boolean(obj.users && typeof obj.users === 'object' && !Array.isArray(obj.users))
  );
}

function normalizeUserState(
  userId: string,
  raw: unknown,
  fallbackIso: string,
): PueUserUnderstandingState {
  const base = createEmptyUserUnderstandingState(userId, fallbackIso);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<PueUserUnderstandingState>;

  const assertions: Record<string, UnderstandingAssertion> = {};
  if (obj.assertions && typeof obj.assertions === 'object') {
    for (const [id, item] of Object.entries(obj.assertions)) {
      if (item && typeof item === 'object' && item.userId === userId) {
        assertions[id] = item;
      }
    }
  }

  const evidence: Record<string, UnderstandingEvidence> = {};
  if (obj.evidence && typeof obj.evidence === 'object') {
    for (const [id, item] of Object.entries(obj.evidence)) {
      if (item && typeof item === 'object' && item.userId === userId) {
        evidence[id] = item;
      }
    }
  }

  const proposals: Record<string, UnderstandingProposal> = {};
  if (obj.proposals && typeof obj.proposals === 'object') {
    for (const [id, item] of Object.entries(obj.proposals)) {
      if (item && typeof item === 'object' && item.userId === userId) {
        proposals[id] = item;
      }
    }
  }

  const revisions = Array.isArray(obj.revisions)
    ? obj.revisions.filter((r) => r && typeof r === 'object' && r.userId === userId)
    : [];

  const corrections = Array.isArray(obj.corrections)
    ? obj.corrections.filter((c) => c && typeof c === 'object' && c.userId === userId)
    : [];

  const checkpoints: Record<string, MemoryEventCheckpoint> = {};
  if (obj.checkpoints && typeof obj.checkpoints === 'object') {
    for (const [key, cp] of Object.entries(obj.checkpoints)) {
      if (cp && typeof cp === 'object' && cp.userId === userId) {
        checkpoints[key] = {
          userId,
          lastProcessedAt: typeof cp.lastProcessedAt === 'string' ? cp.lastProcessedAt : null,
          processedEventIds: Array.isArray(cp.processedEventIds)
            ? cp.processedEventIds.filter((id): id is string => typeof id === 'string')
            : [],
          updatedAt: typeof cp.updatedAt === 'string' ? cp.updatedAt : fallbackIso,
        };
      }
    }
  }

  const settings: UserUnderstandingSettings =
    obj.settings && typeof obj.settings === 'object' && obj.settings.userId === userId
      ? {
          userId,
          disabledDimensions: Array.isArray(obj.settings.disabledDimensions)
            ? obj.settings.disabledDimensions
            : [],
          updatedAt:
            typeof obj.settings.updatedAt === 'string' ? obj.settings.updatedAt : fallbackIso,
        }
      : base.settings;

  const revisionNumber =
    typeof obj.revisionNumber === 'number' && Number.isFinite(obj.revisionNumber)
      ? Math.max(0, Math.trunc(obj.revisionNumber))
      : revisions.reduce((max, r) => Math.max(max, r.revisionNumber), 0);

  return {
    userId,
    revisionNumber,
    assertions,
    evidence,
    proposals,
    revisions,
    corrections,
    settings,
    checkpoints,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : fallbackIso,
  };
}

export function parsePueRepositorySnapshot(raw: string | null): PueRepositorySnapshot {
  if (!raw) return createEmptyPueSnapshot();
  try {
    const parsed = JSON.parse(raw) as Partial<PueRepositorySnapshot> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== PUE_SNAPSHOT_SCHEMA_VERSION) {
      return createEmptyPueSnapshot();
    }
    const updatedAt =
      typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString();
    const users: Record<string, PueUserUnderstandingState> = {};
    if (parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
      for (const [userId, state] of Object.entries(parsed.users)) {
        const cleanUserId = userId.trim();
        if (!cleanUserId) continue;
        users[cleanUserId] = normalizeUserState(cleanUserId, state, updatedAt);
      }
    }
    return {
      schemaVersion: PUE_SNAPSHOT_SCHEMA_VERSION,
      users,
      updatedAt,
    };
  } catch {
    return createEmptyPueSnapshot();
  }
}

export function serializePueSnapshot(snapshot: PueRepositorySnapshot): string {
  return JSON.stringify(snapshot);
}

function choosePreferredAssertion(
  existing: UnderstandingAssertion | undefined,
  incoming: UnderstandingAssertion,
): UnderstandingAssertion {
  if (!existing) return incoming;
  if (incoming.version !== existing.version) {
    return incoming.version > existing.version ? incoming : existing;
  }

  // Protect user-governed & terminal lifecycle decisions against stale candidate overwrites
  const priority = (a: UnderstandingAssertion): number => {
    if (a.status === 'rejected') return 5;
    if (a.epistemicType === 'user_corrected' || a.epistemicType === 'user_confirmed') return 4;
    if (a.status === 'superseded' || a.status === 'expired') return 3;
    if (a.status === 'active') return 2;
    return 1;
  };
  const exPrio = priority(existing);
  const inPrio = priority(incoming);
  if (exPrio !== inPrio) {
    return inPrio > exPrio ? incoming : existing;
  }

  return parseIsoMs(incoming.updatedAt) >= parseIsoMs(existing.updatedAt) ? incoming : existing;
}

const PROPOSAL_STATUS_RANK: Record<ProposalStatus, number> = {
  pending: 1,
  dead_letter: 2,
  evaluated: 3,
  rejected: 4,
  committed: 5,
};

function choosePreferredProposal(
  existing: UnderstandingProposal | undefined,
  incoming: UnderstandingProposal,
): UnderstandingProposal {
  if (!existing) return incoming;
  const exRank = PROPOSAL_STATUS_RANK[existing.status] ?? 0;
  const inRank = PROPOSAL_STATUS_RANK[incoming.status] ?? 0;
  if (exRank !== inRank) {
    return inRank > exRank ? incoming : existing;
  }
  return parseIsoMs(incoming.updatedAt) >= parseIsoMs(existing.updatedAt) ? incoming : existing;
}

function mergeUserStates(
  base: PueUserUnderstandingState,
  incoming: PueUserUnderstandingState,
): PueUserUnderstandingState {
  const userId = base.userId;
  const correctionMap = new Map<string, CorrectionEvent>();
  for (const corr of [...base.corrections, ...incoming.corrections]) {
    if (corr.userId === userId && !correctionMap.has(corr.id)) {
      correctionMap.set(corr.id, corr);
    }
  }
  const corrections = Array.from(correctionMap.values()).sort(
    (a, b) => parseIsoMs(a.createdAt) - parseIsoMs(b.createdAt),
  );

  // Respect explicit deletion events so stale snapshots cannot resurrect deleted assertions or evidence
  const latestDeleteMsByAssertion = new Map<string, number>();
  for (const corr of corrections) {
    if (corr.correctionType === 'delete' && corr.assertionId) {
      const ts = parseIsoMs(corr.createdAt);
      const prev = latestDeleteMsByAssertion.get(corr.assertionId) ?? 0;
      if (ts >= prev) {
        latestDeleteMsByAssertion.set(corr.assertionId, ts);
      }
    }
  }

  const assertions: Record<string, UnderstandingAssertion> = {};
  for (const [id, item] of Object.entries(base.assertions)) {
    if (item.userId !== userId) continue;
    const deletedAt = latestDeleteMsByAssertion.get(id);
    if (deletedAt !== undefined && deletedAt >= parseIsoMs(item.updatedAt)) continue;
    assertions[id] = item;
  }
  for (const [id, item] of Object.entries(incoming.assertions)) {
    if (item.userId !== userId) continue;
    const deletedAt = latestDeleteMsByAssertion.get(id);
    if (deletedAt !== undefined && deletedAt >= parseIsoMs(item.updatedAt)) continue;
    assertions[id] = choosePreferredAssertion(assertions[id], item);
  }

  const evidence: Record<string, UnderstandingEvidence> = {};
  for (const [id, item] of Object.entries(base.evidence)) {
    if (item.userId !== userId) continue;
    const deletedAt = latestDeleteMsByAssertion.get(item.assertionId);
    if (deletedAt !== undefined && deletedAt >= parseIsoMs(item.createdAt)) continue;
    evidence[id] = item;
  }
  for (const [id, item] of Object.entries(incoming.evidence)) {
    if (item.userId !== userId) continue;
    const deletedAt = latestDeleteMsByAssertion.get(item.assertionId);
    if (deletedAt !== undefined && deletedAt >= parseIsoMs(item.createdAt)) continue;
    if (!evidence[id]) {
      evidence[id] = item;
    }
  }

  const proposalsByIdempotency = new Map<string, UnderstandingProposal>();
  for (const prop of Object.values(base.proposals)) {
    if (prop.userId === userId) {
      proposalsByIdempotency.set(prop.idempotencyKey, prop);
    }
  }
  for (const prop of Object.values(incoming.proposals)) {
    if (prop.userId !== userId) continue;
    const existing = proposalsByIdempotency.get(prop.idempotencyKey);
    proposalsByIdempotency.set(prop.idempotencyKey, choosePreferredProposal(existing, prop));
  }
  const proposals: Record<string, UnderstandingProposal> = {};
  for (const prop of proposalsByIdempotency.values()) {
    proposals[prop.id] = prop;
  }

  const revisionMap = new Map<string, ProfileRevision>();
  for (const rev of [...base.revisions, ...incoming.revisions]) {
    if (rev.userId === userId && !revisionMap.has(rev.id)) {
      revisionMap.set(rev.id, rev);
    }
  }
  const revisions = Array.from(revisionMap.values()).sort((a, b) =>
    a.revisionNumber !== b.revisionNumber
      ? a.revisionNumber - b.revisionNumber
      : parseIsoMs(a.createdAt) - parseIsoMs(b.createdAt),
  );

  const settings =
    parseIsoMs(incoming.settings.updatedAt) >= parseIsoMs(base.settings.updatedAt)
      ? incoming.settings
      : base.settings;

  const checkpoints: Record<string, MemoryEventCheckpoint> = { ...base.checkpoints };
  for (const [key, cp] of Object.entries(incoming.checkpoints)) {
    if (cp.userId !== userId) continue;
    const existing = checkpoints[key];
    if (!existing) {
      checkpoints[key] = {
        ...cp,
        processedEventIds: cp.processedEventIds.slice(-DEFAULT_MAX_CHECKPOINT_IDS),
      };
      continue;
    }
    const mergedIds = Array.from(
      new Set([...existing.processedEventIds, ...cp.processedEventIds]),
    ).slice(-DEFAULT_MAX_CHECKPOINT_IDS);
    const lastProcessedAt =
      parseIsoMs(cp.lastProcessedAt) >= parseIsoMs(existing.lastProcessedAt)
        ? cp.lastProcessedAt
        : existing.lastProcessedAt;
    checkpoints[key] = {
      userId,
      lastProcessedAt,
      processedEventIds: mergedIds,
      updatedAt:
        parseIsoMs(cp.updatedAt) >= parseIsoMs(existing.updatedAt) ? cp.updatedAt : existing.updatedAt,
    };
  }

  return {
    userId,
    revisionNumber: Math.max(
      base.revisionNumber,
      incoming.revisionNumber,
      revisions.reduce((max, r) => Math.max(max, r.revisionNumber), 0),
    ),
    assertions,
    evidence,
    proposals,
    revisions,
    corrections,
    settings,
    checkpoints,
    updatedAt:
      parseIsoMs(incoming.updatedAt) >= parseIsoMs(base.updatedAt)
        ? incoming.updatedAt
        : base.updatedAt,
  };
}

/**
 * Deterministically merges two PUE snapshots strictly partitioned by userId.
 */
export function mergePueSnapshots(
  base: PueRepositorySnapshot,
  incoming?: PueRepositorySnapshot | null,
): PueRepositorySnapshot {
  if (!incoming || incoming.schemaVersion !== PUE_SNAPSHOT_SCHEMA_VERSION) {
    return clonePueSnapshot(base);
  }

  const merged = createEmptyPueSnapshot(
    parseIsoMs(incoming.updatedAt) >= parseIsoMs(base.updatedAt)
      ? incoming.updatedAt
      : base.updatedAt,
  );

  const allUserIds = new Set([...Object.keys(base.users), ...Object.keys(incoming.users)]);
  for (const userId of allUserIds) {
    const bUser = base.users[userId];
    const iUser = incoming.users[userId];
    if (bUser && iUser) {
      merged.users[userId] = mergeUserStates(bUser, iUser);
    } else if (bUser) {
      merged.users[userId] = JSON.parse(JSON.stringify(bUser)) as PueUserUnderstandingState;
    } else if (iUser) {
      merged.users[userId] = JSON.parse(JSON.stringify(iUser)) as PueUserUnderstandingState;
    }
  }

  return clonePueSnapshot(merged);
}

/**
 * Produces a compact transport-safe PUE snapshot bounded under `maxBytes`,
 * trimming completed/rejected proposals and older revision history entries first
 * while preserving active/uncertain/rejected assertions, evidence links, and dead letters.
 */
export function buildCompactPueTransportSnapshot(
  snapshot: PueRepositorySnapshot,
  maxBytes: number = DEFAULT_PUE_MAX_TRANSPORT_BYTES,
): PueRepositorySnapshot {
  const compact = clonePueSnapshot(snapshot);
  if (JSON.stringify(compact).length <= maxBytes) {
    return compact;
  }

  for (const userState of Object.values(compact.users)) {
    if (JSON.stringify(compact).length <= maxBytes) break;

    // 1. Trim oldest committed/rejected proposals first
    const trimmableProposals = Object.values(userState.proposals)
      .filter((p) => p.status === 'committed' || p.status === 'rejected')
      .sort((a, b) => parseIsoMs(a.updatedAt) - parseIsoMs(b.updatedAt));

    for (const prop of trimmableProposals) {
      if (JSON.stringify(compact).length <= maxBytes) break;
      delete userState.proposals[prop.id];
    }

    // 2. Trim oldest revision logs while retaining revisionNumber & latest entries
    while (userState.revisions.length > 10 && JSON.stringify(compact).length > maxBytes) {
      userState.revisions.shift();
    }

    // 3. Trim oldest checkpoint IDs while preserving lastProcessedAt
    for (const cp of Object.values(userState.checkpoints)) {
      if (JSON.stringify(compact).length <= maxBytes) break;
      if (cp.processedEventIds.length > 50) {
        cp.processedEventIds = cp.processedEventIds.slice(-50);
      }
    }
  }

  return compact;
}

/**
 * Returns a cloned PueRepositorySnapshot containing strictly the authorized user's bucket
 * so session/request paths never read or return cross-user understanding state.
 */
export function scopePueSnapshotForUser(
  snapshot: PueRepositorySnapshot,
  userId: string,
): PueRepositorySnapshot {
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  const scoped = createEmptyPueSnapshot(snapshot.updatedAt);
  if (!cleanUserId) {
    return scoped;
  }
  const userState = snapshot.users[cleanUserId];
  if (userState) {
    scoped.users[cleanUserId] = JSON.parse(JSON.stringify(userState)) as PueUserUnderstandingState;
  }
  return scoped;
}

