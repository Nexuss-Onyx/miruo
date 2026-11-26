/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 4 (P3.4): Personal Pattern Consolidation Worker.
 *
 * Uses `system-prompts/pue/PUE_PATTERN_CONSOLIDATOR.md` via `invokeBackgroundStructuredWorker`
 * to analyze multiple existing understanding assertions and historical v2 evidence
 * across time, returning validated consolidation proposals and stale expiration IDs.
 * Never mutates persistent repository state directly — all commits flow through
 * `UnderstandingProfileManager`.
 */

import {
  CONFIDENCE_LEVELS,
  EVALUATION_RECOMMENDED_ACTIONS,
  GOAL_LIFECYCLE_STATES,
  SUBJECT_TYPES,
  UNDERSTANDING_DIMENSIONS,
  isValidIsoTimestamp,
  normalizePueKey,
  stripPueInternalJargon,
  type ConfidenceLevel,
  type ConsolidationCandidateUpdate,
  type ConsolidationResult,
  type EvaluationRecommendedAction,
  type GoalLifecycleState,
  type HistoricalEvidenceItem,
  type SubjectType,
  type UnderstandingAssertion,
  type UnderstandingDimension,
} from './contracts.js';
import { loadPuePrompt } from './prompts.js';
import {
  invokeBackgroundStructuredWorker,
  type WorkerRuntimeOptions,
} from '../memory/workers.js';

export class PatternConsolidationWorkerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatternConsolidationWorkerError';
  }
}

export interface PatternConsolidationInput {
  userId: string;
  nowIso?: string;
  assertions: readonly UnderstandingAssertion[];
  recentEvidence: readonly HistoricalEvidenceItem[];
}

const PROHIBITED_CLINICAL_CONSOLIDATION_PATTERN =
  /\b(?:clinical(?:ly)?\s+depress(?:ed|ion)|major\s+depressive|bipolar|schizophreni[ac]|borderline\s+personality|narcissistic\s+personality|antisocial\s+personality|personality\s+disorder|psychiatric\s+diagnos(?:is|ed)|mental\s+disorder|psychopath(?:ic|y)?|sociopath(?:ic|y)?|obsessive[\s-]compulsive\s+disorder|post[\s-]traumatic\s+stress\s+disorder|adhd|autism\s+spectrum)\b/i;

function isOneOf<T extends readonly string[]>(value: unknown, allowed: T): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/**
 * Runs the LLM-powered Pattern & Consolidation Worker and validates/sanitizes
 * all candidate updates and expiration proposals against supplied evidence and assertions.
 */
export async function runPatternConsolidationWorker(
  input: PatternConsolidationInput,
  options: WorkerRuntimeOptions = {},
): Promise<ConsolidationResult> {
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  if (!userId) {
    throw new PatternConsolidationWorkerError(
      'PatternConsolidationWorker requires a non-empty userId.',
    );
  }

  const nowIso =
    input.nowIso && isValidIsoTimestamp(input.nowIso)
      ? input.nowIso
      : options.nowIso && isValidIsoTimestamp(options.nowIso)
        ? options.nowIso
        : new Date().toISOString();

  const assertions = Array.isArray(input.assertions) ? input.assertions : [];
  const recentEvidence = Array.isArray(input.recentEvidence) ? input.recentEvidence : [];

  if (assertions.length === 0 && recentEvidence.length === 0) {
    return { updates: [], expiredAssertionIds: [] };
  }

  const assertionById = new Map<string, UnderstandingAssertion>();
  const rejectedIds = new Set<string>();
  const rejectedKeys = new Set<string>();
  const allowedMemoryIds = new Set<string>();

  for (const ev of recentEvidence) {
    if (typeof ev.memoryId === 'string' && ev.memoryId.trim()) {
      allowedMemoryIds.add(ev.memoryId.trim());
    }
  }

  for (const assertion of assertions) {
    if (assertion.userId !== userId) continue;
    assertionById.set(assertion.id, assertion);
    if (assertion.status === 'rejected') {
      rejectedIds.add(assertion.id);
      rejectedKeys.add(
        `${assertion.dimension}:${assertion.subjectType}:${assertion.subjectId ?? 'self'}:${assertion.key}`,
      );
    }
    for (const memId of assertion.evidenceIds) {
      if (typeof memId === 'string' && memId.trim()) {
        allowedMemoryIds.add(memId.trim());
      }
    }
  }

  const userPrompt = JSON.stringify({
    userId,
    nowIso,
    assertions: assertions
      .filter((a) => a.userId === userId && a.status !== 'rejected')
      .map((a) => ({
        id: a.id,
        dimension: a.dimension,
        subjectType: a.subjectType,
        ...(a.subjectId ? { subjectId: a.subjectId } : {}),
        key: a.key,
        statement: a.statement,
        ...(a.contextScope ? { contextScope: a.contextScope } : {}),
        ...(a.goalState ? { goalState: a.goalState } : {}),
        epistemicType: a.epistemicType,
        status: a.status,
        confidence: a.confidence,
        firstObservedAt: a.firstObservedAt,
        lastSupportedAt: a.lastSupportedAt,
        ...(a.validFrom ? { validFrom: a.validFrom } : {}),
        ...(a.validUntil ? { validUntil: a.validUntil } : {}),
        evidenceIds: a.evidenceIds,
      })),
    recentEvidence: recentEvidence.map((ev) => ({
      memoryId: ev.memoryId,
      content: ev.content,
      ...(ev.occurredAt ? { occurredAt: ev.occurredAt } : {}),
    })),
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'pue_pattern_consolidator',
      systemInstruction: loadPuePrompt('pattern_consolidator'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  if (!raw || typeof raw !== 'object') {
    throw new PatternConsolidationWorkerError(
      'Pattern consolidation worker did not return a JSON object.',
    );
  }

  const rawUpdates = Array.isArray(raw.updates) ? raw.updates : [];
  const updates: ConsolidationCandidateUpdate[] = [];

  for (const item of rawUpdates) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;

    if (!isOneOf(obj.dimension, UNDERSTANDING_DIMENSIONS)) continue;
    const dimension = obj.dimension as UnderstandingDimension;

    const rawKey = typeof obj.key === 'string' ? obj.key.trim() : '';
    const statement =
      typeof obj.statement === 'string' ? stripPueInternalJargon(obj.statement) : '';
    if (!rawKey || !statement) continue;

    if (PROHIBITED_CLINICAL_CONSOLIDATION_PATTERN.test(statement)) continue;

    const epistemicType = obj.epistemicType === 'explicit' ? 'explicit' : 'inferred';
    const subjectType: SubjectType = isOneOf(obj.subjectType, SUBJECT_TYPES)
      ? obj.subjectType
      : 'self';
    const subjectId =
      typeof obj.subjectId === 'string' && obj.subjectId.trim()
        ? normalizePueKey(obj.subjectId)
        : undefined;
    const normalizedKey = normalizePueKey(rawKey);

    // Block silent resurrection of rejected keys
    const signature = `${dimension}:${subjectType}:${subjectId ?? 'self'}:${normalizedKey}`;
    if (rejectedKeys.has(signature)) continue;

    const confidence: ConfidenceLevel = isOneOf(obj.confidence, CONFIDENCE_LEVELS)
      ? obj.confidence
      : 'low';

    let recommendedAction: EvaluationRecommendedAction = isOneOf(
      obj.recommendedAction,
      EVALUATION_RECOMMENDED_ACTIONS,
    )
      ? obj.recommendedAction
      : 'retain_uncertain';

    // Keep strictly supplied memoryIds (never accept hallucinated references)
    const rawMemoryIds = Array.isArray(obj.evidenceMemoryIds) ? obj.evidenceMemoryIds : [];
    const evidenceMemoryIds = Array.from(
      new Set(
        rawMemoryIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => Boolean(id) && allowedMemoryIds.has(id)),
      ),
    );
    if (evidenceMemoryIds.length === 0) {
      continue;
    }

    // Multi-observation threshold for behavioral_patterns and inferred self_reflection
    if (
      (dimension === 'behavioral_patterns' ||
        (dimension === 'self_reflection' && epistemicType === 'inferred')) &&
      evidenceMemoryIds.length < 2 &&
      (recommendedAction === 'create' ||
        recommendedAction === 'update' ||
        recommendedAction === 'supersede')
    ) {
      recommendedAction = 'retain_uncertain';
    }

    // Validate supersedesAssertionIds against real supplied assertions (never rejected ones)
    const rawSupersedes = Array.isArray(obj.supersedesAssertionIds)
      ? obj.supersedesAssertionIds
      : [];
    const supersedesAssertionIds = Array.from(
      new Set(
        rawSupersedes
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => assertionById.has(id) && !rejectedIds.has(id)),
      ),
    );

    const contextScope =
      typeof obj.contextScope === 'string' && obj.contextScope.trim()
        ? stripPueInternalJargon(obj.contextScope)
        : undefined;

    const goalState: GoalLifecycleState | undefined = isOneOf(
      obj.goalState,
      GOAL_LIFECYCLE_STATES,
    )
      ? obj.goalState
      : undefined;

    const explanation =
      typeof obj.explanation === 'string' && obj.explanation.trim()
        ? stripPueInternalJargon(obj.explanation)
        : 'Consolidated across existing evidence.';

    updates.push({
      dimension,
      key: normalizedKey,
      statement,
      epistemicType,
      subjectType,
      ...(subjectId ? { subjectId } : {}),
      ...(contextScope ? { contextScope } : {}),
      ...(goalState ? { goalState } : {}),
      confidence,
      evidenceMemoryIds,
      ...(supersedesAssertionIds.length > 0 ? { supersedesAssertionIds } : {}),
      recommendedAction,
      explanation,
    });
  }

  const rawExpiredIds = Array.isArray(raw.expiredAssertionIds)
    ? raw.expiredAssertionIds
    : [];
  const expiredAssertionIds = Array.from(
    new Set(
      rawExpiredIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => {
          const target = assertionById.get(id);
          return (
            Boolean(target) &&
            target!.status !== 'rejected' &&
            target!.status !== 'expired' &&
            target!.status !== 'superseded'
          );
        }),
    ),
  );

  return {
    updates,
    expiredAssertionIds,
  };
}
