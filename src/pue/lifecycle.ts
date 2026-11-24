/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 4 (P3.4): Assertion Lifecycle, Dual-Timeline Semantics,
 * Stale-Context Expiration, and Contradiction / Scoping Resolution.
 *
 * Strictly browser-safe (zero Node fs/path imports).
 */

import {
  isValidIsoTimestamp,
  normalizePueKey,
  stripPueInternalJargon,
  type AssertionStatus,
  type ConfidenceLevel,
  type EvidenceEvaluationResult,
  type ExtractionCandidate,
  type GoalLifecycleState,
  type UnderstandingAssertion,
} from './contracts.js';

export class AssertionLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertionLifecycleError';
  }
}

// ---------------------------------------------------------------------------
// Dual-Timeline Semantics
// ---------------------------------------------------------------------------

export interface DualTimelineMetadata {
  occurredAt: string;
  recordedAt: string;
  firstObservedAt: string;
  lastSupportedAt: string;
  validFrom?: string;
  validUntil?: string;
}

export function resolveDualTimeline(input: {
  occurredAt?: string;
  recordedAt?: string;
  firstObservedAt?: string;
  lastSupportedAt?: string;
  validFrom?: string;
  validUntil?: string;
  nowIso?: string;
}): DualTimelineMetadata {
  const nowIso = isValidIsoTimestamp(input.nowIso)
    ? input.nowIso
    : new Date().toISOString();

  const occurredAt = isValidIsoTimestamp(input.occurredAt) ? input.occurredAt : nowIso;
  const recordedAt = isValidIsoTimestamp(input.recordedAt) ? input.recordedAt : occurredAt;
  const firstObservedAt = isValidIsoTimestamp(input.firstObservedAt)
    ? input.firstObservedAt
    : nowIso;
  const lastSupportedAt = isValidIsoTimestamp(input.lastSupportedAt)
    ? input.lastSupportedAt
    : firstObservedAt;

  const validFrom = isValidIsoTimestamp(input.validFrom) ? input.validFrom : occurredAt;
  const validUntil = isValidIsoTimestamp(input.validUntil) ? input.validUntil : undefined;

  if (validUntil && Date.parse(validUntil) < Date.parse(validFrom)) {
    throw new AssertionLifecycleError(
      `Temporal boundary violation: validUntil (${validUntil}) cannot precede validFrom (${validFrom}).`,
    );
  }

  return {
    occurredAt,
    recordedAt,
    firstObservedAt,
    lastSupportedAt,
    validFrom,
    ...(validUntil ? { validUntil } : {}),
  };
}

// ---------------------------------------------------------------------------
// Assertion Lifecycle State Machine
// ---------------------------------------------------------------------------

const ALLOWED_STATUS_TRANSITIONS: Record<AssertionStatus, readonly AssertionStatus[]> = {
  candidate: ['candidate', 'uncertain', 'active', 'rejected', 'expired'],
  uncertain: ['uncertain', 'active', 'rejected', 'superseded', 'expired'],
  active: ['active', 'uncertain', 'superseded', 'rejected', 'expired'],
  superseded: ['superseded'],
  rejected: ['rejected'],
  expired: ['expired', 'active', 'uncertain'],
};

export function canTransitionAssertionStatus(
  fromStatus: AssertionStatus,
  toStatus: AssertionStatus,
  options: { allowExplicitUserReactivation?: boolean } = {},
): boolean {
  if (fromStatus === 'rejected' && toStatus !== 'rejected') {
    // Rejected assertions cannot silently reappear via automated extraction/consolidation.
    return Boolean(options.allowExplicitUserReactivation);
  }
  return ALLOWED_STATUS_TRANSITIONS[fromStatus]?.includes(toStatus) ?? false;
}

export function assertValidAssertionTransition(
  fromStatus: AssertionStatus,
  toStatus: AssertionStatus,
  options: { allowExplicitUserReactivation?: boolean } = {},
): void {
  if (!canTransitionAssertionStatus(fromStatus, toStatus, options)) {
    throw new AssertionLifecycleError(
      `Invalid assertion lifecycle transition from "${fromStatus}" to "${toStatus}".`,
    );
  }
}

export interface AssertionTransitionOptions {
  toStatus: AssertionStatus;
  nowIso?: string;
  reason?: string;
  confidence?: ConfidenceLevel;
  validUntil?: string;
  goalState?: GoalLifecycleState;
  allowExplicitUserReactivation?: boolean;
}

export function transitionAssertion(
  assertion: UnderstandingAssertion,
  options: AssertionTransitionOptions,
): UnderstandingAssertion {
  assertValidAssertionTransition(assertion.status, options.toStatus, {
    allowExplicitUserReactivation: options.allowExplicitUserReactivation,
  });

  const nowIso = isValidIsoTimestamp(options.nowIso)
    ? options.nowIso
    : new Date().toISOString();

  const shouldCloseValidity =
    options.toStatus === 'superseded' || options.toStatus === 'expired';
  const nextValidUntil =
    options.validUntil ??
    (shouldCloseValidity ? assertion.validUntil ?? nowIso : assertion.validUntil);

  const nextConfidence =
    options.toStatus === 'uncertain' && (options.confidence ?? assertion.confidence) === 'high'
      ? 'medium'
      : options.confidence ?? assertion.confidence;

  return {
    ...assertion,
    status: options.toStatus,
    confidence: nextConfidence,
    ...(options.goalState ? { goalState: options.goalState } : {}),
    ...(nextValidUntil ? { validUntil: nextValidUntil } : {}),
    lastSupportedAt:
      options.toStatus === 'active' ? nowIso : assertion.lastSupportedAt,
    version: assertion.version + 1,
    updatedAt: nowIso,
  };
}

// ---------------------------------------------------------------------------
// Goal Lifecycle Transitions (Non-Destructive Historical Versioning)
// ---------------------------------------------------------------------------

const GOAL_STATE_TO_STATUS: Record<GoalLifecycleState, AssertionStatus> = {
  stated_goal: 'active',
  inferred_motivation: 'uncertain',
  current_priority: 'active',
  planned: 'active',
  postponed: 'uncertain',
  completed: 'expired',
  abandoned: 'superseded',
  superseded: 'superseded',
};

export function resolveStatusForGoalState(
  goalState: GoalLifecycleState,
  supportingEvidenceCount = 1,
): AssertionStatus {
  if (goalState === 'inferred_motivation' && supportingEvidenceCount < 2) {
    return 'uncertain';
  }
  return GOAL_STATE_TO_STATUS[goalState] ?? 'active';
}

export function transitionGoalAssertion(
  assertion: UnderstandingAssertion,
  nextGoalState: GoalLifecycleState,
  nowIso: string = new Date().toISOString(),
): UnderstandingAssertion {
  if (assertion.dimension !== 'goals_motivations') {
    throw new AssertionLifecycleError(
      `Goal transition applied to non-goal dimension "${assertion.dimension}".`,
    );
  }
  const targetStatus = resolveStatusForGoalState(
    nextGoalState,
    assertion.evidenceIds.length,
  );
  return transitionAssertion(assertion, {
    toStatus: targetStatus,
    goalState: nextGoalState,
    nowIso,
    validUntil:
      targetStatus === 'superseded' || targetStatus === 'expired'
        ? nowIso
        : assertion.validUntil,
  });
}

// ---------------------------------------------------------------------------
// Stale-Context Reassessment & Expiration (Life Context & ValidUntil Bounds)
// ---------------------------------------------------------------------------

export const DEFAULT_STALE_LIFE_CONTEXT_DAYS = 45;
export const DEFAULT_STALE_GOAL_DAYS = 90;

export interface StaleExpirationOptions {
  nowIso?: string;
  staleLifeContextDays?: number;
  staleGoalDays?: number;
}

export function isAssertionExpiredAt(
  assertion: UnderstandingAssertion,
  options: StaleExpirationOptions = {},
): { expired: boolean; reason?: string } {
  if (assertion.status === 'expired' || assertion.status === 'superseded' || assertion.status === 'rejected') {
    return { expired: false };
  }

  const nowIso = isValidIsoTimestamp(options.nowIso)
    ? options.nowIso
    : new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  if (assertion.validUntil && isValidIsoTimestamp(assertion.validUntil)) {
    const validUntilMs = Date.parse(assertion.validUntil);
    if (validUntilMs <= nowMs) {
      return {
        expired: true,
        reason: `Validity window ended at ${assertion.validUntil}.`,
      };
    }
  }

  // Completed goals or explicitly bounded situations expire once past due
  if (assertion.dimension === 'goals_motivations' && assertion.goalState === 'completed') {
    return {
      expired: true,
      reason: 'Goal is marked completed and no longer an active objective.',
    };
  }

  // User-confirmed or user-corrected records do not auto-expire strictly from inactivity
  // unless an explicit validUntil has passed above.
  if (
    assertion.epistemicType === 'user_confirmed' ||
    assertion.epistemicType === 'user_corrected'
  ) {
    return { expired: false };
  }

  const lastSupportedMs = Date.parse(assertion.lastSupportedAt || assertion.updatedAt);
  if (Number.isNaN(lastSupportedMs)) {
    return { expired: false };
  }

  const ageDays = (nowMs - lastSupportedMs) / (1000 * 60 * 60 * 24);
  if (assertion.dimension === 'life_context') {
    const threshold = options.staleLifeContextDays ?? DEFAULT_STALE_LIFE_CONTEXT_DAYS;
    if (ageDays >= threshold) {
      return {
        expired: true,
        reason: `Life context unchanged/unreinforced for ${Math.floor(ageDays)} days.`,
      };
    }
  }

  if (
    assertion.dimension === 'goals_motivations' &&
    assertion.goalState === 'planned' &&
    ageDays >= (options.staleGoalDays ?? DEFAULT_STALE_GOAL_DAYS)
  ) {
    return {
      expired: true,
      reason: `Planned objective unreinforced for ${Math.floor(ageDays)} days.`,
    };
  }

  return { expired: false };
}

export function expireStaleAssertions(
  assertions: readonly UnderstandingAssertion[],
  options: StaleExpirationOptions = {},
): UnderstandingAssertion[] {
  const nowIso = isValidIsoTimestamp(options.nowIso)
    ? options.nowIso
    : new Date().toISOString();

  const expiredOut: UnderstandingAssertion[] = [];
  for (const assertion of assertions) {
    const check = isAssertionExpiredAt(assertion, { ...options, nowIso });
    if (!check.expired) continue;
    expiredOut.push(
      transitionAssertion(assertion, {
        toStatus: 'expired',
        nowIso,
        validUntil: assertion.validUntil ?? nowIso,
      }),
    );
  }
  return expiredOut;
}

// ---------------------------------------------------------------------------
// Contradiction Resolution & Contextual Scoping
// ---------------------------------------------------------------------------

export type ContradictionResolutionDisposition =
  | 'coexist_scoped'
  | 'supersede_existing'
  | 'hold_uncertain'
  | 'update_existing'
  | 'protect_user_governed'
  | 'no_conflict';

export interface ContradictionResolutionDecision {
  disposition: ContradictionResolutionDisposition;
  targetAssertion: UnderstandingAssertion | null;
  effectiveScope?: string;
  explanation: string;
}

export function normalizeScopeKey(scope?: string): string {
  if (!scope || !scope.trim()) return '';
  return normalizePueKey(scope, 'scoped');
}

export function resolveContradictionStrategy(input: {
  existingAssertions: readonly UnderstandingAssertion[];
  candidate: ExtractionCandidate;
  evaluation: EvidenceEvaluationResult;
}): ContradictionResolutionDecision {
  const effectiveScope = stripPueInternalJargon(
    input.evaluation.contextScope ?? input.candidate.contextScope ?? '',
  ) || undefined;
  const incomingScopeKey = normalizeScopeKey(effectiveScope);

  const explicitTarget = input.evaluation.targetAssertionId
    ? input.existingAssertions.find((a) => a.id === input.evaluation.targetAssertionId)
    : undefined;

  const sameKeyAssertions = input.existingAssertions.filter(
    (a) =>
      a.status !== 'superseded' &&
      a.status !== 'expired' &&
      a.dimension === input.candidate.dimension &&
      a.subjectType === input.candidate.subjectType &&
      (a.subjectId ?? 'self') === (input.candidate.subjectId ?? 'self') &&
      a.key === input.candidate.key,
  );

  const target =
    explicitTarget ??
    sameKeyAssertions.find((a) => normalizeScopeKey(a.contextScope) === incomingScopeKey) ??
    sameKeyAssertions[0];

  if (!target) {
    return {
      disposition: 'no_conflict',
      targetAssertion: null,
      ...(effectiveScope ? { effectiveScope } : {}),
      explanation: 'No conflicting active assertion found.',
    };
  }

  const targetScopeKey = normalizeScopeKey(target.contextScope);

  // Context-dependent coexistence: a scoped preference or situational nuance must NOT
  // blindly overwrite or supersede a general or differently-scoped assertion.
  if (
    targetScopeKey !== incomingScopeKey &&
    (input.candidate.dimension === 'preferences' ||
      input.candidate.dimension === 'behavioral_patterns' ||
      input.candidate.dimension === 'life_context')
  ) {
    return {
      disposition: 'coexist_scoped',
      targetAssertion: target,
      ...(effectiveScope ? { effectiveScope } : {}),
      explanation:
        'Preserving general/other-scoped assertion alongside new context-scoped assertion.',
    };
  }

  // Never silently downgrade or overwrite a user-confirmed / user-corrected assertion
  // on an automated contradicted/inferred outcome.
  if (
    (target.epistemicType === 'user_confirmed' ||
      target.epistemicType === 'user_corrected') &&
    input.candidate.epistemicType === 'inferred' &&
    input.evaluation.outcome === 'contradicted'
  ) {
    return {
      disposition: 'protect_user_governed',
      targetAssertion: target,
      ...(effectiveScope ? { effectiveScope } : {}),
      explanation:
        'Protected user-confirmed/corrected assertion from silent overwrite by lower-priority inference.',
    };
  }

  // Unresolved contradiction -> hold uncertain without deleting history
  if (
    input.evaluation.outcome === 'contradicted' &&
    input.evaluation.recommendedAction !== 'supersede'
  ) {
    return {
      disposition: 'hold_uncertain',
      targetAssertion: target,
      ...(effectiveScope ? { effectiveScope } : {}),
      explanation:
        'Unresolved contradiction detected; retaining assertion as uncertain with contradicting evidence.',
    };
  }

  // Genuine replacement / goal shift / preference change on the same scope
  if (
    input.evaluation.recommendedAction === 'supersede' ||
    (input.evaluation.outcome === 'refined' &&
      (input.candidate.dimension === 'goals_motivations' ||
        input.candidate.dimension === 'life_context'))
  ) {
    return {
      disposition: 'supersede_existing',
      targetAssertion: target,
      ...(effectiveScope ? { effectiveScope } : {}),
      explanation: 'Newer evidence supersedes prior version while preserving historical record.',
    };
  }

  return {
    disposition: 'update_existing',
    targetAssertion: target,
    ...(effectiveScope ? { effectiveScope } : {}),
    explanation: 'Evidence updates or reinforces matching assertion.',
  };
}
