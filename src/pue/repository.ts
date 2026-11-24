/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 2 (P3.2): Authoritative UnderstandingRepository contract and
 * userId-isolated adapters (InMemoryUnderstandingRepository &
 * BrowserStorageUnderstandingRepository under `miruo_v3_pue_v1`).
 *
 * Strictly browser-safe (zero Node fs/path imports).
 * Never duplicates Phase 2 / v2 conversation transcripts or ExperienceRecords.
 */

import {
  CORRECTION_TYPES,
  PROPOSAL_STATUSES,
  UNDERSTANDING_DIMENSIONS,
  createPueDeterministicId,
  createPuePrefixedId,
  isValidIsoTimestamp,
  isValidPueId,
  stripPueInternalJargon,
  validateExtractionCandidate,
  type AssertionStatus,
  type CorrectionEvent,
  type CorrectionType,
  type EpistemicType,
  type ProfileRevision,
  type ProposalStatus,
  type SensitivityLevel,
  type SubjectType,
  type UnderstandingAssertion,
  type UnderstandingDimension,
  type UnderstandingEvidence,
  type UnderstandingProposal,
  type UserUnderstandingSettings,
} from './contracts.js';
import {
  DEFAULT_MAX_CHECKPOINT_IDS,
  PUE_STORAGE_KEY,
  clonePueSnapshot,
  createEmptyPueSnapshot,
  createEmptyUserUnderstandingState,
  parsePueRepositorySnapshot,
  serializePueSnapshot,
  type MemoryEventCheckpoint,
  type PueRepositorySnapshot,
  type PueUserUnderstandingState,
} from './transport.js';

export class UnderstandingRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnderstandingRepositoryError';
  }
}

export interface UnderstandingFilters {
  dimensions?: UnderstandingDimension[];
  statuses?: AssertionStatus[];
  epistemicTypes?: EpistemicType[];
  subjectType?: SubjectType;
  subjectId?: string;
  key?: string;
  sensitivities?: SensitivityLevel[];
  includeExpired?: boolean;
  includeRejected?: boolean;
  includeSuperseded?: boolean;
}

export interface ProposalStatusUpdate {
  proposalId: string;
  status: ProposalStatus;
  failureReason?: string;
  incrementRetry?: boolean;
}

export interface ValidatedUnderstandingChanges {
  reason: string;
  upsertedAssertions?: UnderstandingAssertion[];
  addedEvidence?: UnderstandingEvidence[];
  proposalUpdates?: ProposalStatusUpdate[];
  nowIso?: string;
}

export interface UnderstandingCorrection {
  userId: string;
  assertionId?: string;
  dimension?: UnderstandingDimension;
  correctionType: CorrectionType;
  correctedStatement?: string;
  correctedValue?: Record<string, unknown>;
  reason?: string;
  nowIso?: string;
}

export interface DeleteUserUnderstandingResult {
  deletedAssertions: number;
  deletedEvidence: number;
  deletedProposals: number;
  deletedRevisions: number;
  deletedCorrections: number;
}

export interface UnderstandingRepository {
  createProposal(proposal: UnderstandingProposal): Promise<void>;
  getProposalById(userId: string, proposalId: string): Promise<UnderstandingProposal | null>;
  getProposalByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<UnderstandingProposal | null>;
  listProposals(
    userId: string,
    filters?: {
      status?: ProposalStatus | ProposalStatus[];
      idempotencyPrefix?: string;
    },
  ): Promise<UnderstandingProposal[]>;
  markProposalStatus(
    userId: string,
    proposalId: string,
    status: ProposalStatus,
    options?: {
      failureReason?: string;
      incrementRetry?: boolean;
      nowIso?: string;
    },
  ): Promise<UnderstandingProposal>;
  listDeadLetterProposals(userId: string): Promise<UnderstandingProposal[]>;
  getAssertions(
    userId: string,
    filters?: UnderstandingFilters,
  ): Promise<UnderstandingAssertion[]>;
  getEvidenceForAssertion(
    userId: string,
    assertionId: string,
  ): Promise<UnderstandingEvidence[]>;
  commitChanges(
    userId: string,
    changes: ValidatedUnderstandingChanges,
  ): Promise<ProfileRevision>;
  applyCorrection(correction: UnderstandingCorrection): Promise<ProfileRevision>;
  getProfileRevision(userId: string): Promise<number>;
  getRevisionHistory(userId: string, limit?: number): Promise<ProfileRevision[]>;
  getCorrectionEvents(userId: string, limit?: number): Promise<CorrectionEvent[]>;
  getSettings(userId: string): Promise<UserUnderstandingSettings>;
  getCheckpoint(userId: string, streamKey?: string): Promise<MemoryEventCheckpoint | null>;
  saveCheckpoint(checkpoint: MemoryEventCheckpoint, streamKey?: string): Promise<void>;
  deleteUserUnderstanding(userId: string): Promise<DeleteUserUnderstandingResult>;
}

// ---------------------------------------------------------------------------
// Snapshot Store Backing Interface & Helpers
// ---------------------------------------------------------------------------

interface SnapshotBacking {
  read(): PueRepositorySnapshot;
  write(snapshot: PueRepositorySnapshot): void;
  reset(): void;
}

function requireUserId(userId: string, context: string): string {
  if (typeof userId !== 'string' || !userId.trim()) {
    throw new UnderstandingRepositoryError(`Authorization violation: non-empty userId is required for ${context}.`);
  }
  return userId.trim();
}

function assertNoTranscriptDuplication(value: unknown, context: string): void {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const forbiddenKeys = ['conversationContent', 'transcript', 'rawMessages', 'experiences', 'memories'];
  for (const key of forbiddenKeys) {
    if (key in record && record[key] !== undefined) {
      throw new UnderstandingRepositoryError(
        `Storage boundary violation in ${context}: v3 records must not duplicate v2 field "${key}".`,
      );
    }
  }
}

function cloneValue<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

function resolveIso(nowIso?: string): string {
  return nowIso && isValidIsoTimestamp(nowIso) ? nowIso : new Date().toISOString();
}

function getOrInitUserState(
  snapshot: PueRepositorySnapshot,
  userId: string,
  nowIso: string,
): PueUserUnderstandingState {
  const existing = snapshot.users[userId];
  if (existing) {
    return existing;
  }
  const created = createEmptyUserUnderstandingState(userId, nowIso);
  snapshot.users[userId] = created;
  return created;
}

abstract class BaseSnapshotUnderstandingRepository implements UnderstandingRepository {
  protected abstract readonly backing: SnapshotBacking;

  public async createProposal(proposal: UnderstandingProposal): Promise<void> {
    if (!proposal || typeof proposal !== 'object') {
      throw new UnderstandingRepositoryError('Proposal must be a valid object.');
    }
    const userId = requireUserId(proposal.userId, 'createProposal');
    if (!isValidPueId(proposal.id, 'proposal')) {
      throw new UnderstandingRepositoryError(`Invalid proposal ID "${proposal.id}".`);
    }
    const idempotencyKey =
      typeof proposal.idempotencyKey === 'string' ? proposal.idempotencyKey.trim() : '';
    if (!idempotencyKey) {
      throw new UnderstandingRepositoryError('Proposal requires a non-empty idempotencyKey.');
    }

    assertNoTranscriptDuplication(proposal, 'UnderstandingProposal');
    assertNoTranscriptDuplication(proposal.candidate, 'ExtractionCandidate');

    const candidateValidation = validateExtractionCandidate(proposal.candidate);
    if (!candidateValidation.valid || !candidateValidation.sanitized) {
      throw new UnderstandingRepositoryError(
        `Invalid extraction candidate in proposal: ${candidateValidation.errors.join('; ')}`,
      );
    }

    if (!PROPOSAL_STATUSES.includes(proposal.status)) {
      throw new UnderstandingRepositoryError(`Invalid proposal status "${String(proposal.status)}".`);
    }

    const snapshot = clonePueSnapshot(this.backing.read());
    const nowIso = resolveIso(proposal.updatedAt || proposal.createdAt);
    const userState = getOrInitUserState(snapshot, userId, nowIso);

    // Idempotency guarantee: never create a duplicate proposal for the same idempotencyKey
    const existingByKey = Object.values(userState.proposals).find(
      (p) => p.idempotencyKey === idempotencyKey,
    );
    if (existingByKey || userState.proposals[proposal.id]) {
      return;
    }

    const sanitizedProposal: UnderstandingProposal = {
      id: proposal.id,
      userId,
      idempotencyKey,
      candidate: candidateValidation.sanitized,
      relatedMemoryIds: Array.from(
        new Set([
          ...(Array.isArray(proposal.relatedMemoryIds) ? proposal.relatedMemoryIds : []),
          ...candidateValidation.sanitized.sourceMemoryIds,
        ].map((id) => String(id).trim()).filter(Boolean)),
      ),
      status: proposal.status,
      promptVersion: proposal.promptVersion.trim() || 'pue_extractor_v1',
      modelVersion: proposal.modelVersion.trim() || 'unknown',
      ...(proposal.failureReason ? { failureReason: stripPueInternalJargon(proposal.failureReason) } : {}),
      retryCount:
        typeof proposal.retryCount === 'number' && Number.isFinite(proposal.retryCount)
          ? Math.max(0, Math.trunc(proposal.retryCount))
          : 0,
      createdAt: resolveIso(proposal.createdAt),
      updatedAt: nowIso,
    };

    userState.proposals[sanitizedProposal.id] = sanitizedProposal;
    userState.updatedAt = nowIso;
    snapshot.updatedAt = nowIso;
    this.backing.write(snapshot);
  }

  public async getProposalById(
    userId: string,
    proposalId: string,
  ): Promise<UnderstandingProposal | null> {
    const cleanUserId = requireUserId(userId, 'getProposalById');
    const snapshot = this.backing.read();
    const userState = snapshot.users[cleanUserId];
    if (!userState) return null;
    const found = userState.proposals[proposalId];
    return found && found.userId === cleanUserId ? cloneValue(found) : null;
  }

  public async getProposalByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<UnderstandingProposal | null> {
    const cleanUserId = requireUserId(userId, 'getProposalByIdempotencyKey');
    const cleanKey = idempotencyKey.trim();
    if (!cleanKey) return null;
    const snapshot = this.backing.read();
    const userState = snapshot.users[cleanUserId];
    if (!userState) return null;
    const found = Object.values(userState.proposals).find(
      (p) => p.userId === cleanUserId && p.idempotencyKey === cleanKey,
    );
    return found ? cloneValue(found) : null;
  }

  public async listProposals(
    userId: string,
    filters?: {
      status?: ProposalStatus | ProposalStatus[];
      idempotencyPrefix?: string;
    },
  ): Promise<UnderstandingProposal[]> {
    const cleanUserId = requireUserId(userId, 'listProposals');
    const snapshot = this.backing.read();
    const userState = snapshot.users[cleanUserId];
    if (!userState) return [];

    const allowedStatuses = filters?.status
      ? new Set(Array.isArray(filters.status) ? filters.status : [filters.status])
      : null;
    const prefix = filters?.idempotencyPrefix?.trim() || null;

    return Object.values(userState.proposals)
      .filter((p) => {
        if (p.userId !== cleanUserId) return false;
        if (allowedStatuses && !allowedStatuses.has(p.status)) return false;
        if (prefix && !p.idempotencyKey.startsWith(prefix)) return false;
        return true;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneValue);
  }

  public async markProposalStatus(
    userId: string,
    proposalId: string,
    status: ProposalStatus,
    options?: {
      failureReason?: string;
      incrementRetry?: boolean;
      nowIso?: string;
    },
  ): Promise<UnderstandingProposal> {
    const cleanUserId = requireUserId(userId, 'markProposalStatus');
    if (!PROPOSAL_STATUSES.includes(status)) {
      throw new UnderstandingRepositoryError(`Invalid proposal status "${String(status)}".`);
    }

    const snapshot = clonePueSnapshot(this.backing.read());
    const userState = snapshot.users[cleanUserId];
    const target = userState?.proposals[proposalId];
    if (!userState || !target || target.userId !== cleanUserId) {
      throw new UnderstandingRepositoryError(
        `Proposal "${proposalId}" not found for user "${cleanUserId}".`,
      );
    }

    const nowIso = resolveIso(options?.nowIso);
    target.status = status;
    if (options?.incrementRetry) {
      target.retryCount += 1;
    }
    if (options?.failureReason !== undefined) {
      target.failureReason = stripPueInternalJargon(options.failureReason) || options.failureReason;
    } else if (status === 'committed' || status === 'evaluated') {
      delete target.failureReason;
    }
    target.updatedAt = nowIso;
    userState.updatedAt = nowIso;
    snapshot.updatedAt = nowIso;
    this.backing.write(snapshot);

    return cloneValue(target);
  }

  public async listDeadLetterProposals(userId: string): Promise<UnderstandingProposal[]> {
    return this.listProposals(userId, { status: 'dead_letter' });
  }

  public async getAssertions(
    userId: string,
    filters: UnderstandingFilters = {},
  ): Promise<UnderstandingAssertion[]> {
    const cleanUserId = requireUserId(userId, 'getAssertions');
    const snapshot = this.backing.read();
    const userState = snapshot.users[cleanUserId];
    if (!userState) return [];

    const dimSet = filters.dimensions ? new Set(filters.dimensions) : null;
    const statusSet = filters.statuses ? new Set(filters.statuses) : null;
    const epistemicSet = filters.epistemicTypes ? new Set(filters.epistemicTypes) : null;
    const sensitivitySet = filters.sensitivities ? new Set(filters.sensitivities) : null;

    return Object.values(userState.assertions)
      .filter((assertion) => {
        if (assertion.userId !== cleanUserId) return false;
        if (dimSet && !dimSet.has(assertion.dimension)) return false;
        if (statusSet) {
          if (!statusSet.has(assertion.status)) return false;
        } else {
          if (!filters.includeExpired && assertion.status === 'expired') return false;
          if (!filters.includeRejected && assertion.status === 'rejected') return false;
          if (!filters.includeSuperseded && assertion.status === 'superseded') return false;
        }
        if (epistemicSet && !epistemicSet.has(assertion.epistemicType)) return false;
        if (filters.subjectType && assertion.subjectType !== filters.subjectType) return false;
        if (filters.subjectId && assertion.subjectId !== filters.subjectId) return false;
        if (filters.key && assertion.key !== filters.key) return false;
        if (sensitivitySet && !sensitivitySet.has(assertion.sensitivity)) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(cloneValue);
  }

  public async getEvidenceForAssertion(
    userId: string,
    assertionId: string,
  ): Promise<UnderstandingEvidence[]> {
    const cleanUserId = requireUserId(userId, 'getEvidenceForAssertion');
    const snapshot = this.backing.read();
    const userState = snapshot.users[cleanUserId];
    if (!userState) return [];

    return Object.values(userState.evidence)
      .filter((ev) => ev.userId === cleanUserId && ev.assertionId === assertionId)
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
      .map(cloneValue);
  }

  public async commitChanges(
    userId: string,
    changes: ValidatedUnderstandingChanges,
  ): Promise<ProfileRevision> {
    const cleanUserId = requireUserId(userId, 'commitChanges');
    const reason = typeof changes.reason === 'string' ? changes.reason.trim() : '';
    if (!reason) {
      throw new UnderstandingRepositoryError('commitChanges requires a non-empty reason.');
    }

    const nowIso = resolveIso(changes.nowIso);
    const snapshot = clonePueSnapshot(this.backing.read());
    const userState = getOrInitUserState(snapshot, cleanUserId, nowIso);

    const changedAssertionIds = new Set<string>();

    for (const rawAssertion of changes.upsertedAssertions ?? []) {
      if (rawAssertion.userId !== cleanUserId) {
        throw new UnderstandingRepositoryError(
          `Isolation violation: assertion "${rawAssertion.id}" belongs to "${rawAssertion.userId}", not "${cleanUserId}".`,
        );
      }
      if (!isValidPueId(rawAssertion.id, 'assertion')) {
        throw new UnderstandingRepositoryError(`Invalid assertion ID "${rawAssertion.id}".`);
      }
      if (!UNDERSTANDING_DIMENSIONS.includes(rawAssertion.dimension)) {
        throw new UnderstandingRepositoryError(
          `Invalid understanding dimension "${String(rawAssertion.dimension)}".`,
        );
      }
      assertNoTranscriptDuplication(rawAssertion, 'UnderstandingAssertion');
      if (rawAssertion.value) {
        assertNoTranscriptDuplication(rawAssertion.value, 'UnderstandingAssertion.value');
      }

      const statement = stripPueInternalJargon(rawAssertion.statement);
      if (!statement) {
        throw new UnderstandingRepositoryError(
          `Assertion "${rawAssertion.id}" statement cannot be empty.`,
        );
      }

      const existing = userState.assertions[rawAssertion.id];
      const mergedEvidenceIds = Array.from(
        new Set([
          ...(existing?.evidenceIds ?? []),
          ...rawAssertion.evidenceIds,
        ].map((id) => id.trim()).filter(Boolean)),
      );
      if (mergedEvidenceIds.length === 0) {
        throw new UnderstandingRepositoryError(
          `Assertion "${rawAssertion.id}" requires at least one evidence ID.`,
        );
      }

      const nextVersion = existing
        ? Math.max(existing.version + 1, rawAssertion.version)
        : Math.max(1, rawAssertion.version);

      userState.assertions[rawAssertion.id] = {
        ...cloneValue(rawAssertion),
        userId: cleanUserId,
        statement,
        evidenceIds: mergedEvidenceIds,
        version: nextVersion,
        createdAt: existing?.createdAt ?? rawAssertion.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      changedAssertionIds.add(rawAssertion.id);
    }

    for (const rawEv of changes.addedEvidence ?? []) {
      if (rawEv.userId !== cleanUserId) {
        throw new UnderstandingRepositoryError(
          `Isolation violation: evidence "${rawEv.id}" belongs to "${rawEv.userId}", not "${cleanUserId}".`,
        );
      }
      if (!isValidPueId(rawEv.id, 'evidence')) {
        throw new UnderstandingRepositoryError(`Invalid evidence ID "${rawEv.id}".`);
      }
      if (!rawEv.memoryId || !rawEv.memoryId.trim()) {
        throw new UnderstandingRepositoryError(`Evidence "${rawEv.id}" requires a v2 memoryId.`);
      }
      assertNoTranscriptDuplication(rawEv, 'UnderstandingEvidence');

      userState.evidence[rawEv.id] = {
        ...cloneValue(rawEv),
        userId: cleanUserId,
        memoryId: rawEv.memoryId.trim(),
      };

      const linkedAssertion = userState.assertions[rawEv.assertionId];
      if (linkedAssertion && !linkedAssertion.evidenceIds.includes(rawEv.memoryId)) {
        // Keep assertion's evidence link list synchronized if caller referenced evidence IDs
        if (!linkedAssertion.evidenceIds.includes(rawEv.id)) {
          linkedAssertion.evidenceIds.push(rawEv.memoryId);
          linkedAssertion.updatedAt = nowIso;
          changedAssertionIds.add(linkedAssertion.id);
        }
      }
    }

    for (const propUpdate of changes.proposalUpdates ?? []) {
      const targetProp = userState.proposals[propUpdate.proposalId];
      if (!targetProp || targetProp.userId !== cleanUserId) {
        throw new UnderstandingRepositoryError(
          `Proposal "${propUpdate.proposalId}" not found for user "${cleanUserId}".`,
        );
      }
      if (!PROPOSAL_STATUSES.includes(propUpdate.status)) {
        throw new UnderstandingRepositoryError(
          `Invalid proposal status "${String(propUpdate.status)}".`,
        );
      }
      targetProp.status = propUpdate.status;
      if (propUpdate.incrementRetry) {
        targetProp.retryCount += 1;
      }
      if (propUpdate.failureReason !== undefined) {
        targetProp.failureReason = stripPueInternalJargon(propUpdate.failureReason);
      }
      targetProp.updatedAt = nowIso;
    }

    userState.revisionNumber += 1;
    const revision: ProfileRevision = {
      id: createPueDeterministicId(
        'revision',
        `${cleanUserId}:rev:${userState.revisionNumber}:${nowIso}`,
      ),
      userId: cleanUserId,
      revisionNumber: userState.revisionNumber,
      changedAssertionIds: Array.from(changedAssertionIds),
      reason: stripPueInternalJargon(reason) || reason,
      createdAt: nowIso,
    };

    userState.revisions.push(revision);
    userState.updatedAt = nowIso;
    snapshot.updatedAt = nowIso;
    this.backing.write(snapshot);

    return cloneValue(revision);
  }

  public async applyCorrection(correction: UnderstandingCorrection): Promise<ProfileRevision> {
    const cleanUserId = requireUserId(correction.userId, 'applyCorrection');
    if (!CORRECTION_TYPES.includes(correction.correctionType)) {
      throw new UnderstandingRepositoryError(
        `Invalid correctionType "${String(correction.correctionType)}".`,
      );
    }

    const nowIso = resolveIso(correction.nowIso);
    const snapshot = clonePueSnapshot(this.backing.read());
    const userState = getOrInitUserState(snapshot, cleanUserId, nowIso);
    const changedAssertionIds: string[] = [];

    const targetAssertion = correction.assertionId
      ? userState.assertions[correction.assertionId]
      : undefined;

    if (correction.assertionId && (!targetAssertion || targetAssertion.userId !== cleanUserId)) {
      throw new UnderstandingRepositoryError(
        `Correction target assertion "${correction.assertionId}" not found for user "${cleanUserId}".`,
      );
    }

    switch (correction.correctionType) {
      case 'confirm': {
        if (!targetAssertion) {
          throw new UnderstandingRepositoryError('confirm correction requires assertionId.');
        }
        targetAssertion.epistemicType = 'user_confirmed';
        targetAssertion.status = 'active';
        targetAssertion.confidence = 'high';
        targetAssertion.lastSupportedAt = nowIso;
        targetAssertion.version += 1;
        targetAssertion.updatedAt = nowIso;
        changedAssertionIds.push(targetAssertion.id);
        break;
      }
      case 'reject': {
        if (!targetAssertion) {
          throw new UnderstandingRepositoryError('reject correction requires assertionId.');
        }
        targetAssertion.status = 'rejected';
        targetAssertion.version += 1;
        targetAssertion.updatedAt = nowIso;
        changedAssertionIds.push(targetAssertion.id);
        break;
      }
      case 'correct':
      case 'update_preference': {
        if (!targetAssertion) {
          throw new UnderstandingRepositoryError(
            `${correction.correctionType} correction requires assertionId.`,
          );
        }
        const cleanedStatement = correction.correctedStatement
          ? stripPueInternalJargon(correction.correctedStatement)
          : '';
        if (!cleanedStatement && !correction.correctedValue) {
          throw new UnderstandingRepositoryError(
            `${correction.correctionType} requires correctedStatement or correctedValue.`,
          );
        }
        if (cleanedStatement) {
          targetAssertion.statement = cleanedStatement;
        }
        if (correction.correctedValue) {
          assertNoTranscriptDuplication(correction.correctedValue, 'correctedValue');
          targetAssertion.value = cloneValue(correction.correctedValue);
        }
        targetAssertion.epistemicType = 'user_corrected';
        targetAssertion.status = 'active';
        targetAssertion.confidence = 'high';
        targetAssertion.lastSupportedAt = nowIso;
        targetAssertion.version += 1;
        targetAssertion.updatedAt = nowIso;
        changedAssertionIds.push(targetAssertion.id);
        break;
      }
      case 'mark_outdated': {
        if (!targetAssertion) {
          throw new UnderstandingRepositoryError('mark_outdated correction requires assertionId.');
        }
        targetAssertion.status = 'expired';
        targetAssertion.validUntil = nowIso;
        targetAssertion.version += 1;
        targetAssertion.updatedAt = nowIso;
        changedAssertionIds.push(targetAssertion.id);
        break;
      }
      case 'delete': {
        if (!targetAssertion) {
          throw new UnderstandingRepositoryError('delete correction requires assertionId.');
        }
        delete userState.assertions[targetAssertion.id];
        for (const [evId, ev] of Object.entries(userState.evidence)) {
          if (ev.assertionId === targetAssertion.id) {
            delete userState.evidence[evId];
          }
        }
        for (const [propId, prop] of Object.entries(userState.proposals)) {
          if (
            prop.candidate.dimension === targetAssertion.dimension &&
            prop.candidate.subjectType === targetAssertion.subjectType &&
            (prop.candidate.subjectId ?? 'self') === (targetAssertion.subjectId ?? 'self') &&
            prop.candidate.key === targetAssertion.key &&
            (prop.candidate.contextScope ?? '').toLowerCase() ===
              (targetAssertion.contextScope ?? '').toLowerCase()
          ) {
            delete userState.proposals[propId];
          }
        }
        changedAssertionIds.push(targetAssertion.id);
        break;
      }
      case 'disable_category': {
        if (!correction.dimension || !UNDERSTANDING_DIMENSIONS.includes(correction.dimension)) {
          throw new UnderstandingRepositoryError(
            'disable_category requires a valid understanding dimension.',
          );
        }
        if (!userState.settings.disabledDimensions.includes(correction.dimension)) {
          userState.settings.disabledDimensions.push(correction.dimension);
          userState.settings.updatedAt = nowIso;
        }
        break;
      }
      case 'enable_category': {
        if (!correction.dimension || !UNDERSTANDING_DIMENSIONS.includes(correction.dimension)) {
          throw new UnderstandingRepositoryError(
            'enable_category requires a valid understanding dimension.',
          );
        }
        userState.settings.disabledDimensions = userState.settings.disabledDimensions.filter(
          (d) => d !== correction.dimension,
        );
        userState.settings.updatedAt = nowIso;
        break;
      }
    }

    const corrEvent: CorrectionEvent = {
      id: createPuePrefixedId('correction'),
      userId: cleanUserId,
      ...(correction.assertionId ? { assertionId: correction.assertionId } : {}),
      ...(correction.dimension ? { dimension: correction.dimension } : {}),
      correctionType: correction.correctionType,
      ...(correction.correctedStatement
        ? { correctedStatement: stripPueInternalJargon(correction.correctedStatement) }
        : {}),
      ...(correction.correctedValue ? { correctedValue: cloneValue(correction.correctedValue) } : {}),
      ...(correction.reason ? { reason: stripPueInternalJargon(correction.reason) } : {}),
      createdAt: nowIso,
    };
    userState.corrections.push(corrEvent);

    userState.revisionNumber += 1;
    const revision: ProfileRevision = {
      id: createPueDeterministicId(
        'revision',
        `${cleanUserId}:corr:${userState.revisionNumber}:${nowIso}`,
      ),
      userId: cleanUserId,
      revisionNumber: userState.revisionNumber,
      changedAssertionIds,
      reason: correction.reason
        ? stripPueInternalJargon(correction.reason)
        : `User correction: ${correction.correctionType}`,
      createdAt: nowIso,
    };
    userState.revisions.push(revision);
    userState.updatedAt = nowIso;
    snapshot.updatedAt = nowIso;
    this.backing.write(snapshot);

    return cloneValue(revision);
  }

  public async getProfileRevision(userId: string): Promise<number> {
    const cleanUserId = requireUserId(userId, 'getProfileRevision');
    const snapshot = this.backing.read();
    return snapshot.users[cleanUserId]?.revisionNumber ?? 0;
  }

  public async getRevisionHistory(userId: string, limit = 50): Promise<ProfileRevision[]> {
    const cleanUserId = requireUserId(userId, 'getRevisionHistory');
    const snapshot = this.backing.read();
    const revisions = snapshot.users[cleanUserId]?.revisions ?? [];
    const safeLimit = Math.max(1, Math.trunc(limit));
    return revisions.slice(-safeLimit).map(cloneValue);
  }

  public async getCorrectionEvents(userId: string, limit = 50): Promise<CorrectionEvent[]> {
    const cleanUserId = requireUserId(userId, 'getCorrectionEvents');
    const snapshot = this.backing.read();
    const corrections = snapshot.users[cleanUserId]?.corrections ?? [];
    const safeLimit = Math.max(1, Math.trunc(limit));
    return corrections.slice(-safeLimit).map(cloneValue);
  }

  public async getSettings(userId: string): Promise<UserUnderstandingSettings> {
    const cleanUserId = requireUserId(userId, 'getSettings');
    const snapshot = this.backing.read();
    const existing = snapshot.users[cleanUserId]?.settings;
    if (existing) return cloneValue(existing);
    return {
      userId: cleanUserId,
      disabledDimensions: [],
      updatedAt: new Date().toISOString(),
    };
  }

  public async getCheckpoint(
    userId: string,
    streamKey = 'default',
  ): Promise<MemoryEventCheckpoint | null> {
    const cleanUserId = requireUserId(userId, 'getCheckpoint');
    const snapshot = this.backing.read();
    const cp = snapshot.users[cleanUserId]?.checkpoints[streamKey];
    return cp && cp.userId === cleanUserId ? cloneValue(cp) : null;
  }

  public async saveCheckpoint(
    checkpoint: MemoryEventCheckpoint,
    streamKey = 'default',
  ): Promise<void> {
    const cleanUserId = requireUserId(checkpoint.userId, 'saveCheckpoint');
    const nowIso = resolveIso(checkpoint.updatedAt);
    const snapshot = clonePueSnapshot(this.backing.read());
    const userState = getOrInitUserState(snapshot, cleanUserId, nowIso);
    userState.checkpoints[streamKey] = {
      userId: cleanUserId,
      lastProcessedAt: checkpoint.lastProcessedAt ?? null,
      processedEventIds: Array.from(new Set(checkpoint.processedEventIds)).slice(
        -DEFAULT_MAX_CHECKPOINT_IDS,
      ),
      updatedAt: nowIso,
    };
    userState.updatedAt = nowIso;
    snapshot.updatedAt = nowIso;
    this.backing.write(snapshot);
  }

  public async deleteUserUnderstanding(userId: string): Promise<DeleteUserUnderstandingResult> {
    const cleanUserId = requireUserId(userId, 'deleteUserUnderstanding');
    const snapshot = clonePueSnapshot(this.backing.read());
    const existing = snapshot.users[cleanUserId];
    if (!existing) {
      return {
        deletedAssertions: 0,
        deletedEvidence: 0,
        deletedProposals: 0,
        deletedRevisions: 0,
        deletedCorrections: 0,
      };
    }

    const result: DeleteUserUnderstandingResult = {
      deletedAssertions: Object.keys(existing.assertions).length,
      deletedEvidence: Object.keys(existing.evidence).length,
      deletedProposals: Object.keys(existing.proposals).length,
      deletedRevisions: existing.revisions.length,
      deletedCorrections: existing.corrections.length,
    };

    delete snapshot.users[cleanUserId];
    snapshot.updatedAt = new Date().toISOString();
    this.backing.write(snapshot);
    return result;
  }
}

export class InMemoryUnderstandingRepository extends BaseSnapshotUnderstandingRepository {
  protected readonly backing: SnapshotBacking;
  private snapshot: PueRepositorySnapshot;

  constructor(initialSnapshot?: PueRepositorySnapshot) {
    super();
    this.snapshot = initialSnapshot
      ? clonePueSnapshot(initialSnapshot)
      : createEmptyPueSnapshot();
    this.backing = {
      read: () => clonePueSnapshot(this.snapshot),
      write: (next) => {
        this.snapshot = clonePueSnapshot(next);
      },
      reset: () => {
        this.snapshot = createEmptyPueSnapshot();
      },
    };
  }

  public readSnapshot(): PueRepositorySnapshot {
    return this.backing.read();
  }

  public writeSnapshot(snapshot: PueRepositorySnapshot): void {
    this.backing.write(snapshot);
  }

  public reset(): void {
    this.backing.reset();
  }
}

export class BrowserStorageUnderstandingRepository extends BaseSnapshotUnderstandingRepository {
  protected readonly backing: SnapshotBacking;
  private readonly storageKey: string;
  private memoryFallback: PueRepositorySnapshot;

  constructor(storageKey: string = PUE_STORAGE_KEY) {
    super();
    this.storageKey = storageKey;
    this.memoryFallback = createEmptyPueSnapshot();
    this.backing = {
      read: () => {
        if (typeof window === 'undefined' || !window.localStorage) {
          return clonePueSnapshot(this.memoryFallback);
        }
        try {
          const raw = window.localStorage.getItem(this.storageKey);
          const parsed = parsePueRepositorySnapshot(raw);
          this.memoryFallback = parsed;
          return clonePueSnapshot(parsed);
        } catch {
          return clonePueSnapshot(this.memoryFallback);
        }
      },
      write: (next) => {
        const cloned = clonePueSnapshot(next);
        this.memoryFallback = cloned;
        if (typeof window === 'undefined' || !window.localStorage) {
          return;
        }
        try {
          window.localStorage.setItem(this.storageKey, serializePueSnapshot(cloned));
        } catch {
          // Ignore browser storage quota / privacy-mode errors cleanly
        }
      },
      reset: () => {
        this.memoryFallback = createEmptyPueSnapshot();
        if (typeof window !== 'undefined' && window.localStorage) {
          try {
            window.localStorage.removeItem(this.storageKey);
          } catch {
            // Ignore
          }
        }
      },
    };
  }

  public readSnapshot(): PueRepositorySnapshot {
    return this.backing.read();
  }

  public writeSnapshot(snapshot: PueRepositorySnapshot): void {
    this.backing.write(snapshot);
  }

  public reset(): void {
    this.backing.reset();
  }
}
