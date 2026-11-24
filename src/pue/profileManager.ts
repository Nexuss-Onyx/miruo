/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 3 (P3.3): Deterministic Authoritative Profile Manager.
 *
 * Single authoritative writer for v3 UnderstandingAssertions and
 * UnderstandingEvidence links. Validates evaluator proposals, enforces
 * dimension-aware promotion thresholds, blocks silent reactivation of
 * user-rejected assertions, performs deterministic deduplication, and
 * commits all mutations atomically via UnderstandingRepository.
 */

import {
  createPueDeterministicId,
  isValidIsoTimestamp,
  normalizePueKey,
  sanitizeUnderstandingAssertionProposal,
  stripPueInternalJargon,
  type AssertionStatus,
  type ConfidenceLevel,
  type EvidenceEvaluationResult,
  type EvidenceRole,
  type ExtractionCandidate,
  type ProfileRevision,
  type UnderstandingAssertion,
  type UnderstandingEvidence,
  type UnderstandingProposal,
} from './contracts.js';
import { runEvidenceEvaluationWorker } from './evaluatorWorker.js';
import type {
  UnderstandingCorrection,
  UnderstandingRepository,
} from './repository.js';
import type {
  MemoryEvidence,
  MemoryEvidenceProvider,
} from './v2Adapters.js';
import type { BackgroundLlmCaller, WorkerRuntimeOptions } from '../memory/workers.js';

export class ProfileManagerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileManagerError';
  }
}

export interface ProfileManagerOptions extends WorkerRuntimeOptions {
  repository: UnderstandingRepository;
  evidenceProvider: MemoryEvidenceProvider;
  minEvidenceForBehavioralPattern?: number;
  minEvidenceForSelfReflection?: number;
  maxHistoricalEvidence?: number;
  maxRetries?: number;
}

export type AppliedProfileAction =
  | 'created'
  | 'updated'
  | 'retained_uncertain'
  | 'deduplicated'
  | 'superseded'
  | 'blocked_rejected'
  | 'blocked_disabled'
  | 'no_change';

export interface ProfileUpdateResult {
  proposalId: string;
  userId: string;
  evaluation: EvidenceEvaluationResult;
  appliedAction: AppliedProfileAction;
  assertion: UnderstandingAssertion | null;
  supersededAssertionId: string | null;
  addedEvidenceCount: number;
  revision: ProfileRevision | null;
}

function buildAssertionSeed(
  userId: string,
  candidate: Pick<
    ExtractionCandidate,
    'dimension' | 'subjectType' | 'subjectId' | 'key' | 'contextScope'
  >,
  overrideScope?: string,
): string {
  const effectiveScope = overrideScope ?? candidate.contextScope;
  const scopeSuffix = effectiveScope
    ? `:${normalizePueKey(effectiveScope, 'scoped')}`
    : '';
  return `${userId}:${candidate.dimension}:${candidate.subjectType}:${candidate.subjectId ?? 'self'}:${candidate.key}${scopeSuffix}`;
}

function findMatchingAssertions(
  existingAssertions: readonly UnderstandingAssertion[],
  userId: string,
  candidate: ExtractionCandidate,
  targetAssertionId?: string,
  overrideScope?: string,
): {
  exactMatch: UnderstandingAssertion | undefined;
  rejectedMatch: UnderstandingAssertion | undefined;
  semanticMatch: UnderstandingAssertion | undefined;
} {
  const deterministicId = createPueDeterministicId(
    'assertion',
    buildAssertionSeed(userId, candidate, overrideScope),
  );
  const byTargetId = targetAssertionId
    ? existingAssertions.find((a) => a.id === targetAssertionId)
    : undefined;
  const byDeterministicId = existingAssertions.find((a) => a.id === deterministicId);

  const normalizedScope = (overrideScope ?? candidate.contextScope)
    ? normalizePueKey(overrideScope ?? candidate.contextScope ?? '', 'scoped')
    : '';

  const semanticMatches = existingAssertions.filter((a) => {
    if (a.dimension !== candidate.dimension) return false;
    if (a.subjectType !== candidate.subjectType) return false;
    if ((a.subjectId ?? 'self') !== (candidate.subjectId ?? 'self')) return false;
    if (a.key !== candidate.key) return false;
    const aScope = a.contextScope ? normalizePueKey(a.contextScope, 'scoped') : '';
    return aScope === normalizedScope;
  });

  const rejectedMatch =
    (byDeterministicId?.status === 'rejected' ? byDeterministicId : undefined) ??
    (byTargetId?.status === 'rejected' ? byTargetId : undefined) ??
    semanticMatches.find((a) => a.status === 'rejected');

  const activeOrUncertain = semanticMatches.find(
    (a) => a.status === 'active' || a.status === 'uncertain' || a.status === 'candidate',
  );

  const exactMatch = byDeterministicId ?? byTargetId ?? activeOrUncertain;
  const semanticMatch =
    activeOrUncertain ??
    semanticMatches.find((a) => a.status !== 'superseded' && a.status !== 'expired');

  return { exactMatch, rejectedMatch, semanticMatch };
}

function buildEvidenceLinks(
  userId: string,
  assertionId: string,
  supportingMemoryIds: readonly string[],
  contradictingMemoryIds: readonly string[],
  evidenceMap: ReadonlyMap<string, MemoryEvidence>,
  existingEvidence: readonly UnderstandingEvidence[],
  nowIso: string,
): UnderstandingEvidence[] {
  const existingIds = new Set(existingEvidence.map((e) => e.id));
  const out: UnderstandingEvidence[] = [];

  const appendRole = (memoryIds: readonly string[], role: EvidenceRole) => {
    for (const rawId of memoryIds) {
      const memoryId = rawId.trim();
      if (!memoryId) continue;
      const evId = createPueDeterministicId('evidence', `${assertionId}:${memoryId}:${role}`);
      if (existingIds.has(evId) || out.some((e) => e.id === evId)) continue;
      const source = evidenceMap.get(memoryId);
      out.push({
        id: evId,
        assertionId,
        userId,
        memoryId,
        role,
        observedAt: source?.occurredAt ?? nowIso,
        sourceType: source?.sourceType ?? 'conversation',
        createdAt: nowIso,
      });
    }
  };

  appendRole(supportingMemoryIds, 'supporting');
  appendRole(contradictingMemoryIds, 'contradicting');
  return out;
}

function higherConfidence(a: ConfidenceLevel, b: ConfidenceLevel): ConfidenceLevel {
  const rank: Record<ConfidenceLevel, number> = { low: 1, medium: 2, high: 3 };
  return rank[a] >= rank[b] ? a : b;
}

/**
 * Deterministic Profile Manager — single authoritative writer for PUE assertions
 * and evidence links.
 */
export class UnderstandingProfileManager {
  private readonly repository: UnderstandingRepository;
  private readonly evidenceProvider: MemoryEvidenceProvider;
  private readonly minEvidenceForBehavioralPattern: number;
  private readonly minEvidenceForSelfReflection: number;
  private readonly maxHistoricalEvidence: number;
  private readonly maxRetries: number;
  private readonly baseWorkerOptions: WorkerRuntimeOptions;

  constructor(options: ProfileManagerOptions) {
    this.repository = options.repository;
    this.evidenceProvider = options.evidenceProvider;
    this.minEvidenceForBehavioralPattern = Math.max(
      2,
      options.minEvidenceForBehavioralPattern ?? 2,
    );
    this.minEvidenceForSelfReflection = Math.max(
      2,
      options.minEvidenceForSelfReflection ?? 2,
    );
    this.maxHistoricalEvidence = Math.max(1, options.maxHistoricalEvidence ?? 12);
    this.maxRetries = Math.max(1, options.maxRetries ?? 2);
    this.baseWorkerOptions = {
      ...(options.llmCaller ? { llmCaller: options.llmCaller } : {}),
      ...(options.router ? { router: options.router } : {}),
      ...(options.tiers ? { tiers: options.tiers } : {}),
      ...(options.nowIso ? { nowIso: options.nowIso } : {}),
    };
  }

  private resolveTargetStatus(
    candidate: ExtractionCandidate,
    evaluation: EvidenceEvaluationResult,
    totalDistinctSupportingCount: number,
  ): AssertionStatus | null {
    // Unsupported or insufficient inferred claims must never be promoted to active
    if (
      evaluation.outcome === 'insufficient_evidence' &&
      candidate.epistemicType === 'inferred' &&
      evaluation.supportingMemoryIds.length === 0
    ) {
      return evaluation.recommendedAction === 'retain_uncertain' ? 'uncertain' : null;
    }

    if (
      evaluation.outcome === 'insufficient_evidence' ||
      evaluation.outcome === 'partially_supported' ||
      evaluation.recommendedAction === 'retain_uncertain'
    ) {
      return 'uncertain';
    }

    if (evaluation.outcome === 'contradicted' && evaluation.recommendedAction === 'no_change') {
      return null;
    }

    // Dimension-aware promotion threshold: behavioral patterns require >= 2 observations
    if (
      candidate.dimension === 'behavioral_patterns' &&
      totalDistinctSupportingCount < this.minEvidenceForBehavioralPattern
    ) {
      return 'uncertain';
    }

    // Self-reflection inferences also require multiple observations
    if (
      candidate.dimension === 'self_reflection' &&
      candidate.epistemicType === 'inferred' &&
      totalDistinctSupportingCount < this.minEvidenceForSelfReflection
    ) {
      return 'uncertain';
    }

    if (evaluation.outcome === 'supported' || evaluation.outcome === 'refined') {
      if (totalDistinctSupportingCount >= 1) {
        return 'active';
      }
      return 'uncertain';
    }

    return 'uncertain';
  }

  public async evaluateAndApply(
    userId: string,
    proposalId: string,
    options: {
      nowIso?: string;
      llmCaller?: BackgroundLlmCaller;
    } = {},
  ): Promise<ProfileUpdateResult> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) {
      throw new ProfileManagerError('evaluateAndApply requires a non-empty userId.');
    }

    const nowIso =
      options.nowIso && isValidIsoTimestamp(options.nowIso)
        ? options.nowIso
        : this.baseWorkerOptions.nowIso ?? new Date().toISOString();

    const proposal = await this.repository.getProposalById(cleanUserId, proposalId);
    if (!proposal || proposal.userId !== cleanUserId) {
      throw new ProfileManagerError(
        `Proposal "${proposalId}" not found for user "${cleanUserId}".`,
      );
    }

    // Check disabled dimensions before doing LLM work
    const settings = await this.repository.getSettings(cleanUserId);
    if (settings.disabledDimensions.includes(proposal.candidate.dimension)) {
      await this.repository.markProposalStatus(cleanUserId, proposalId, 'rejected', {
        failureReason: `Understanding dimension "${proposal.candidate.dimension}" is disabled by user.`,
        nowIso,
      });
      return {
        proposalId,
        userId: cleanUserId,
        evaluation: {
          outcome: 'insufficient_evidence',
          confidence: 'low',
          supportingMemoryIds: [],
          contradictingMemoryIds: [],
          recommendedAction: 'no_change',
          explanation: 'Dimension is disabled by user preferences.',
        },
        appliedAction: 'blocked_disabled',
        assertion: null,
        supersededAssertionId: null,
        addedEvidenceCount: 0,
        revision: null,
      };
    }

    const existingAssertions = await this.repository.getAssertions(cleanUserId, {
      includeExpired: true,
      includeRejected: true,
      includeSuperseded: true,
    });

    // Hard policy guard before LLM evaluation: never reactivate a user-rejected assertion
    const preMatch = findMatchingAssertions(
      existingAssertions,
      cleanUserId,
      proposal.candidate,
    );
    if (preMatch.rejectedMatch) {
      await this.repository.markProposalStatus(cleanUserId, proposalId, 'rejected', {
        failureReason: 'Blocked silent reactivation of previously rejected assertion.',
        nowIso,
      });
      return {
        proposalId,
        userId: cleanUserId,
        evaluation: {
          outcome: 'duplicate',
          confidence: 'high',
          supportingMemoryIds: [],
          contradictingMemoryIds: [],
          recommendedAction: 'no_change',
          targetAssertionId: preMatch.rejectedMatch.id,
          explanation: 'Matching assertion was previously rejected by the user.',
        },
        appliedAction: 'blocked_rejected',
        assertion: preMatch.rejectedMatch,
        supersededAssertionId: null,
        addedEvidenceCount: 0,
        revision: null,
      };
    }

    // Retrieve historical evidence from v2 (read-only) with bounded failure handling
    const evidenceMap = new Map<string, MemoryEvidence>();
    try {
      const [directEvidence, searchedEvidence] = await Promise.all([
        this.evidenceProvider.getEvidenceByIds(cleanUserId, proposal.relatedMemoryIds),
        this.evidenceProvider.searchEvidence(
          cleanUserId,
          `${proposal.candidate.key.replace(/_/g, ' ')} ${proposal.candidate.statement}`,
          {
            dimensions: [proposal.candidate.dimension],
            limit: this.maxHistoricalEvidence,
          },
        ),
      ]);

      for (const item of [...directEvidence, ...searchedEvidence]) {
        if (!evidenceMap.has(item.memoryId)) {
          evidenceMap.set(item.memoryId, item);
        }
      }
    } catch (err) {
      const nextRetryCount = proposal.retryCount + 1;
      const nextStatus = nextRetryCount >= this.maxRetries ? 'dead_letter' : 'pending';
      await this.repository.markProposalStatus(cleanUserId, proposalId, nextStatus, {
        incrementRetry: true,
        failureReason:
          err instanceof Error ? err.message : 'Phase 2 evidence provider unavailable.',
        nowIso,
      });
      throw new ProfileManagerError(
        `Evidence retrieval failed for proposal "${proposalId}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const historicalEvidence = Array.from(evidenceMap.values()).map((ev) => ({
      memoryId: ev.memoryId,
      content: ev.content,
      occurredAt: ev.occurredAt,
      sourceType: ev.sourceType,
    }));

    // Run Evidence Evaluation Worker with bounded retry / dead-letter policy
    let evaluation: EvidenceEvaluationResult;
    try {
      evaluation = await runEvidenceEvaluationWorker(
        {
          candidate: proposal.candidate,
          historicalEvidence,
          existingAssertions: existingAssertions.filter(
            (a) => a.status !== 'superseded' && a.status !== 'expired',
          ),
        },
        {
          ...this.baseWorkerOptions,
          ...(options.llmCaller ? { llmCaller: options.llmCaller } : {}),
          nowIso,
        },
      );
    } catch (err) {
      const nextRetryCount = proposal.retryCount + 1;
      const nextStatus = nextRetryCount >= this.maxRetries ? 'dead_letter' : 'pending';
      await this.repository.markProposalStatus(cleanUserId, proposalId, nextStatus, {
        incrementRetry: true,
        failureReason:
          err instanceof Error ? err.message : 'Evidence evaluation worker failed.',
        nowIso,
      });
      throw err;
    }

    return this.applyEvaluation(cleanUserId, proposal, evaluation, evidenceMap, nowIso);
  }

  public async applyEvaluation(
    userId: string,
    proposal: UnderstandingProposal,
    evaluation: EvidenceEvaluationResult,
    evidenceMap: ReadonlyMap<string, MemoryEvidence> = new Map(),
    nowIso: string = new Date().toISOString(),
  ): Promise<ProfileUpdateResult> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId || proposal.userId !== cleanUserId) {
      throw new ProfileManagerError('User authorization mismatch in applyEvaluation.');
    }

    const existingAssertions = await this.repository.getAssertions(cleanUserId, {
      includeExpired: true,
      includeRejected: true,
      includeSuperseded: true,
    });

    const effectiveScope = evaluation.contextScope ?? proposal.candidate.contextScope;
    const match = findMatchingAssertions(
      existingAssertions,
      cleanUserId,
      proposal.candidate,
      evaluation.targetAssertionId,
      effectiveScope,
    );

    // 1. Guard: never silently reactivate rejected assertions
    if (match.rejectedMatch) {
      await this.repository.markProposalStatus(cleanUserId, proposal.id, 'rejected', {
        failureReason: 'Blocked silent reactivation of previously rejected assertion.',
        nowIso,
      });
      return {
        proposalId: proposal.id,
        userId: cleanUserId,
        evaluation,
        appliedAction: 'blocked_rejected',
        assertion: match.rejectedMatch,
        supersededAssertionId: null,
        addedEvidenceCount: 0,
        revision: null,
      };
    }

    // 2. Duplicate / No-change handling with deterministic evidence attachment
    if (evaluation.outcome === 'duplicate' || evaluation.recommendedAction === 'no_change') {
      const existing = match.exactMatch ?? match.semanticMatch;
      if (existing) {
        const existingEv = await this.repository.getEvidenceForAssertion(cleanUserId, existing.id);
        const newEvidence = buildEvidenceLinks(
          cleanUserId,
          existing.id,
          evaluation.supportingMemoryIds,
          evaluation.contradictingMemoryIds,
          evidenceMap,
          existingEv,
          nowIso,
        );

        if (newEvidence.length > 0) {
          const updatedAssertion: UnderstandingAssertion = {
            ...existing,
            lastSupportedAt: nowIso,
            confidence: higherConfidence(existing.confidence, evaluation.confidence),
            evidenceIds: Array.from(
              new Set([...existing.evidenceIds, ...evaluation.supportingMemoryIds]),
            ),
          };
          const revision = await this.repository.commitChanges(cleanUserId, {
            reason: `Deduplicated proposal and linked ${newEvidence.length} supporting evidence reference(s)`,
            upsertedAssertions: [updatedAssertion],
            addedEvidence: newEvidence,
            proposalUpdates: [{ proposalId: proposal.id, status: 'committed' }],
            nowIso,
          });
          const refreshed = (
            await this.repository.getAssertions(cleanUserId, {
              includeExpired: true,
              includeSuperseded: true,
            })
          ).find((a) => a.id === existing.id);
          return {
            proposalId: proposal.id,
            userId: cleanUserId,
            evaluation,
            appliedAction: 'deduplicated',
            assertion: refreshed ?? updatedAssertion,
            supersededAssertionId: null,
            addedEvidenceCount: newEvidence.length,
            revision,
          };
        }

        await this.repository.markProposalStatus(cleanUserId, proposal.id, 'committed', { nowIso });
        return {
          proposalId: proposal.id,
          userId: cleanUserId,
          evaluation,
          appliedAction: 'deduplicated',
          assertion: existing,
          supersededAssertionId: null,
          addedEvidenceCount: 0,
          revision: null,
        };
      }

      // No existing assertion and evaluator recommended no_change (e.g. unsupported inference)
      await this.repository.markProposalStatus(cleanUserId, proposal.id, 'evaluated', { nowIso });
      return {
        proposalId: proposal.id,
        userId: cleanUserId,
        evaluation,
        appliedAction: 'no_change',
        assertion: null,
        supersededAssertionId: null,
        addedEvidenceCount: 0,
        revision: null,
      };
    }

    // 3. Determine target assertion & promotion threshold
    const targetToUpdate =
      evaluation.recommendedAction === 'supersede' ? undefined : match.exactMatch ?? match.semanticMatch;

    const existingSupportingIds = targetToUpdate ? targetToUpdate.evidenceIds : [];
    const combinedSupportingIds = Array.from(
      new Set([
        ...existingSupportingIds,
        ...evaluation.supportingMemoryIds,
        ...(evaluation.outcome === 'supported' && evaluation.supportingMemoryIds.length === 0
          ? proposal.candidate.sourceMemoryIds
          : []),
      ]),
    );

    const targetStatus = this.resolveTargetStatus(
      proposal.candidate,
      evaluation,
      combinedSupportingIds.length,
    );

    if (targetStatus === null) {
      await this.repository.markProposalStatus(cleanUserId, proposal.id, 'evaluated', { nowIso });
      return {
        proposalId: proposal.id,
        userId: cleanUserId,
        evaluation,
        appliedAction: 'no_change',
        assertion: null,
        supersededAssertionId: null,
        addedEvidenceCount: 0,
        revision: null,
      };
    }

    // 4. Supersede handling (preserving context-scoped coexistence)
    const upsertedAssertions: UnderstandingAssertion[] = [];
    const addedEvidence: UnderstandingEvidence[] = [];
    let supersededAssertionId: string | null = null;

    const candidateToSanitize: ExtractionCandidate = {
      ...proposal.candidate,
      ...(evaluation.proposedStatement
        ? { statement: stripPueInternalJargon(evaluation.proposedStatement) }
        : {}),
      ...(effectiveScope ? { contextScope: effectiveScope } : {}),
      confidence: evaluation.confidence,
    };

    if (evaluation.recommendedAction === 'supersede' && evaluation.targetAssertionId) {
      const oldAssertion = existingAssertions.find((a) => a.id === evaluation.targetAssertionId);
      if (oldAssertion && oldAssertion.status !== 'superseded' && oldAssertion.status !== 'rejected') {
        const oldScope = oldAssertion.contextScope
          ? normalizePueKey(oldAssertion.contextScope, 'scoped')
          : '';
        const newScope = effectiveScope ? normalizePueKey(effectiveScope, 'scoped') : '';

        // Context-dependent coexistence: only supersede if scope matches and new assertion is active
        if (oldScope === newScope && targetStatus === 'active') {
          upsertedAssertions.push({
            ...oldAssertion,
            status: 'superseded',
            validUntil: nowIso,
            updatedAt: nowIso,
          });
          supersededAssertionId = oldAssertion.id;
        }
      }
    }

    // 5. Build or update the primary assertion deterministically
    if (targetToUpdate && evaluation.recommendedAction !== 'supersede') {
      const existingEv = await this.repository.getEvidenceForAssertion(
        cleanUserId,
        targetToUpdate.id,
      );
      const newEv = buildEvidenceLinks(
        cleanUserId,
        targetToUpdate.id,
        evaluation.supportingMemoryIds,
        evaluation.contradictingMemoryIds,
        evidenceMap,
        existingEv,
        nowIso,
      );
      addedEvidence.push(...newEv);

      // Protect user_confirmed / user_corrected epistemic weight from silent downgrade
      const preservedEpistemic =
        targetToUpdate.epistemicType === 'user_confirmed' ||
        targetToUpdate.epistemicType === 'user_corrected'
          ? targetToUpdate.epistemicType
          : targetToUpdate.epistemicType === 'explicit' || candidateToSanitize.epistemicType === 'explicit'
            ? 'explicit'
            : 'inferred';

      const nextStatus: AssertionStatus =
        evaluation.outcome === 'contradicted' && evaluation.recommendedAction === 'retain_uncertain'
          ? 'uncertain'
          : targetToUpdate.status === 'active' && targetStatus === 'uncertain' && evaluation.outcome !== 'contradicted'
            ? 'active'
            : targetStatus;

      const updatedAssertion: UnderstandingAssertion = {
        ...targetToUpdate,
        statement:
          evaluation.proposedStatement && targetToUpdate.epistemicType !== 'user_corrected'
            ? stripPueInternalJargon(evaluation.proposedStatement)
            : targetToUpdate.statement,
        epistemicType: preservedEpistemic,
        status: nextStatus,
        confidence:
          nextStatus === 'uncertain'
            ? evaluation.confidence === 'high'
              ? 'medium'
              : evaluation.confidence
            : higherConfidence(targetToUpdate.confidence, evaluation.confidence),
        lastSupportedAt:
          evaluation.supportingMemoryIds.length > 0 ? nowIso : targetToUpdate.lastSupportedAt,
        evidenceIds: combinedSupportingIds,
        updatedAt: nowIso,
      };
      upsertedAssertions.push(updatedAssertion);

      const revision = await this.repository.commitChanges(cleanUserId, {
        reason: `Updated assertion from proposal (${evaluation.outcome})`,
        upsertedAssertions,
        addedEvidence,
        proposalUpdates: [{ proposalId: proposal.id, status: 'committed' }],
        nowIso,
      });

      const persisted = (
        await this.repository.getAssertions(cleanUserId, {
          includeExpired: true,
          includeSuperseded: true,
        })
      ).find((a) => a.id === updatedAssertion.id);

      return {
        proposalId: proposal.id,
        userId: cleanUserId,
        evaluation,
        appliedAction: nextStatus === 'uncertain' ? 'retained_uncertain' : 'updated',
        assertion: persisted ?? updatedAssertion,
        supersededAssertionId,
        addedEvidenceCount: newEv.length,
        revision,
      };
    }

    // Create new assertion via Phase 1 sanitizer
    const sanitizedOutcome = sanitizeUnderstandingAssertionProposal(candidateToSanitize, {
      userId: cleanUserId,
      evidenceIds: combinedSupportingIds,
      status: targetStatus,
      nowIso,
      minEvidenceForBehavioralPattern: this.minEvidenceForBehavioralPattern,
    });
    if (!sanitizedOutcome.valid || !sanitizedOutcome.sanitized) {
      throw new ProfileManagerError(
        `Sanitization failed in ProfileManager: ${sanitizedOutcome.errors.join('; ')}`,
      );
    }

    const newAssertion: UnderstandingAssertion = {
      ...sanitizedOutcome.sanitized,
      status: targetStatus,
      ...(supersededAssertionId ? { supersedesAssertionId: supersededAssertionId } : {}),
      // If superseding an assertion with identical deterministic ID seed, keep unique versioned ID
      ...(supersededAssertionId && sanitizedOutcome.sanitized.id === supersededAssertionId
        ? {
            id: createPueDeterministicId(
              'assertion',
              `${buildAssertionSeed(cleanUserId, candidateToSanitize, effectiveScope)}:v:${nowIso}`,
            ),
          }
        : {}),
    };

    const existingEv = await this.repository.getEvidenceForAssertion(cleanUserId, newAssertion.id);
    const newEv = buildEvidenceLinks(
      cleanUserId,
      newAssertion.id,
      combinedSupportingIds,
      evaluation.contradictingMemoryIds,
      evidenceMap,
      existingEv,
      nowIso,
    );
    addedEvidence.push(...newEv);
    upsertedAssertions.push(newAssertion);

    const revision = await this.repository.commitChanges(cleanUserId, {
      reason: supersededAssertionId
        ? `Superseded assertion and committed refined understanding`
        : `Committed ${newAssertion.status} assertion from proposal (${evaluation.outcome})`,
      upsertedAssertions,
      addedEvidence,
      proposalUpdates: [{ proposalId: proposal.id, status: 'committed' }],
      nowIso,
    });

    const persisted = (
      await this.repository.getAssertions(cleanUserId, {
        includeExpired: true,
        includeSuperseded: true,
      })
    ).find((a) => a.id === newAssertion.id);

    const appliedAction: AppliedProfileAction = supersededAssertionId
      ? 'superseded'
      : newAssertion.status === 'uncertain'
        ? 'retained_uncertain'
        : 'created';

    return {
      proposalId: proposal.id,
      userId: cleanUserId,
      evaluation,
      appliedAction,
      assertion: persisted ?? newAssertion,
      supersededAssertionId,
      addedEvidenceCount: newEv.length,
      revision,
    };
  }

  public async correct(correction: UnderstandingCorrection): Promise<ProfileRevision> {
    return this.repository.applyCorrection(correction);
  }
}
