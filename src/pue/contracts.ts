/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 1 (P3.1): Pure TypeScript domain contracts, 7-dimension taxonomy,
 * deterministic IDs, idempotency keys, and untrusted LLM proposal validators.
 *
 * Strictly browser-safe (zero Node fs/path imports).
 */

export const PUE_PIPELINE_VERSION = 'pue_v3_1';

// ---------------------------------------------------------------------------
// Controlled Enums & Unions
// ---------------------------------------------------------------------------

export const UNDERSTANDING_DIMENSIONS = [
  'identity',
  'behavioral_patterns',
  'goals_motivations',
  'preferences',
  'relationships',
  'life_context',
  'self_reflection',
] as const;

export type UnderstandingDimension = (typeof UNDERSTANDING_DIMENSIONS)[number];

export const EPISTEMIC_TYPES = [
  'explicit',
  'inferred',
  'user_confirmed',
  'user_corrected',
] as const;

export type EpistemicType = (typeof EPISTEMIC_TYPES)[number];

export const ASSERTION_STATUSES = [
  'candidate',
  'active',
  'uncertain',
  'superseded',
  'rejected',
  'expired',
] as const;

export type AssertionStatus = (typeof ASSERTION_STATUSES)[number];

/** Ordinal confidence assessment — not a calibrated probability. */
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high'] as const;

export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const SUBJECT_TYPES = ['self', 'person', 'organization', 'project', 'other'] as const;

export type SubjectType = (typeof SUBJECT_TYPES)[number];

export const SENSITIVITY_LEVELS = ['normal', 'sensitive', 'restricted'] as const;

export type SensitivityLevel = (typeof SENSITIVITY_LEVELS)[number];

export const EVIDENCE_ROLES = ['supporting', 'contradicting', 'contextual'] as const;

export type EvidenceRole = (typeof EVIDENCE_ROLES)[number];

export const EVIDENCE_SOURCE_TYPES = [
  'conversation',
  'voice_transcript',
  'user_correction',
  'other',
] as const;

export type EvidenceSourceType = (typeof EVIDENCE_SOURCE_TYPES)[number];

export const PROPOSAL_STATUSES = [
  'pending',
  'evaluated',
  'committed',
  'rejected',
  'dead_letter',
] as const;

export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const EVIDENCE_EVALUATION_OUTCOMES = [
  'supported',
  'partially_supported',
  'contradicted',
  'refined',
  'duplicate',
  'insufficient_evidence',
] as const;

export type EvidenceEvaluationOutcome = (typeof EVIDENCE_EVALUATION_OUTCOMES)[number];

export const EVALUATION_RECOMMENDED_ACTIONS = [
  'create',
  'update',
  'retain_uncertain',
  'no_change',
  'supersede',
] as const;

export type EvaluationRecommendedAction = (typeof EVALUATION_RECOMMENDED_ACTIONS)[number];

export const CORRECTION_TYPES = [
  'confirm',
  'reject',
  'correct',
  'update_preference',
  'mark_outdated',
  'delete',
  'disable_category',
  'enable_category',
] as const;

export type CorrectionType = (typeof CORRECTION_TYPES)[number];

export const GOAL_LIFECYCLE_STATES = [
  'stated_goal',
  'inferred_motivation',
  'current_priority',
  'planned',
  'postponed',
  'completed',
  'abandoned',
  'superseded',
] as const;

export type GoalLifecycleState = (typeof GOAL_LIFECYCLE_STATES)[number];

export const PUE_ID_PREFIXES = {
  assertion: 'pue_assert',
  evidence: 'pue_ev',
  proposal: 'pue_prop',
  revision: 'pue_rev',
  correction: 'pue_corr',
} as const;

export type PueIdKind = keyof typeof PUE_ID_PREFIXES;

// ---------------------------------------------------------------------------
// Deterministic Identifiers & Idempotency Keys
// ---------------------------------------------------------------------------

function fnv1aHash36(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(6, '0');
}

export function normalizePueKey(raw: string, fallback = 'attribute'): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 64) || fallback;
}

export function createPueDeterministicId(kind: PueIdKind, seed: string): string {
  const prefix = PUE_ID_PREFIXES[kind];
  const normalized = seed.trim();
  if (!normalized) {
    throw new Error(`Cannot create ${prefix}_* ID from empty seed.`);
  }
  return `${prefix}_${fnv1aHash36(`${kind}:${normalized}`)}`;
}

export function createPuePrefixedId(kind: PueIdKind, uniqueHint?: string): string {
  const prefix = PUE_ID_PREFIXES[kind];
  if (uniqueHint && uniqueHint.trim()) {
    return createPueDeterministicId(kind, uniqueHint);
  }
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${timePart}_${randPart}`;
}

export function isValidPueId(id: string, kind?: PueIdKind): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed) return false;
  if (kind) {
    const prefix = `${PUE_ID_PREFIXES[kind]}_`;
    return trimmed.startsWith(prefix) && trimmed.length > prefix.length;
  }
  return Object.values(PUE_ID_PREFIXES).some(
    (prefix) => trimmed.startsWith(`${prefix}_`) && trimmed.length > prefix.length + 1,
  );
}

export interface PueIdempotencyKeyInput {
  userId: string;
  memoryId: string;
  operationType: 'extract' | 'evaluate' | 'consolidate' | 'correct';
  pipelineVersion?: string;
}

export function createPueIdempotencyKey(input: PueIdempotencyKeyInput): string {
  const userId = input.userId.trim();
  const memoryId = input.memoryId.trim();
  if (!userId || !memoryId) {
    throw new Error('PUE idempotency key requires non-empty userId and memoryId.');
  }
  const version = (input.pipelineVersion ?? PUE_PIPELINE_VERSION).trim() || PUE_PIPELINE_VERSION;
  return `${userId}::${memoryId}::${input.operationType}::${version}`;
}

// ---------------------------------------------------------------------------
// Core Repository Entities
// ---------------------------------------------------------------------------

export interface UnderstandingAssertion {
  id: string;
  userId: string;
  dimension: UnderstandingDimension;
  subjectType: SubjectType;
  subjectId?: string;
  key: string;
  statement: string;
  value?: Record<string, unknown>;
  contextScope?: string;
  goalState?: GoalLifecycleState;
  epistemicType: EpistemicType;
  status: AssertionStatus;
  confidence: ConfidenceLevel;
  firstObservedAt: string;
  lastSupportedAt: string;
  validFrom?: string;
  validUntil?: string;
  supersedesAssertionId?: string | null;
  evidenceIds: string[];
  sensitivity: SensitivityLevel;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface UnderstandingEvidence {
  id: string;
  assertionId: string;
  userId: string;
  memoryId: string;
  role: EvidenceRole;
  observedAt: string;
  sourceType: EvidenceSourceType;
  createdAt: string;
}

export interface UnderstandingProposal {
  id: string;
  userId: string;
  idempotencyKey: string;
  candidate: ExtractionCandidate;
  relatedMemoryIds: string[];
  status: ProposalStatus;
  promptVersion: string;
  modelVersion: string;
  failureReason?: string;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileRevision {
  id: string;
  userId: string;
  revisionNumber: number;
  changedAssertionIds: string[];
  reason: string;
  createdAt: string;
}

export interface CorrectionEvent {
  id: string;
  userId: string;
  assertionId?: string;
  dimension?: UnderstandingDimension;
  correctionType: CorrectionType;
  correctedStatement?: string;
  correctedValue?: Record<string, unknown>;
  reason?: string;
  createdAt: string;
}

export interface UserUnderstandingSettings {
  userId: string;
  disabledDimensions: UnderstandingDimension[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Worker & Service Contracts
// ---------------------------------------------------------------------------

export interface ExtractionInput {
  userId: string;
  memoryId: string;
  conversationContent: string;
  occurredAt?: string;
  taxonomyVersion: string;
}

export interface ExtractionCandidate {
  dimension: UnderstandingDimension;
  key: string;
  statement: string;
  epistemicType: Extract<EpistemicType, 'explicit' | 'inferred'>;
  subjectType: SubjectType;
  subjectId?: string;
  contextScope?: string;
  goalState?: GoalLifecycleState;
  sourceMemoryIds: string[];
  temporalInformation?: {
    validFrom?: string;
    validUntil?: string;
  };
  confidence: ConfidenceLevel;
  sensitivity?: SensitivityLevel;
  reasoningSummary: string;
}

export interface ExtractionResult {
  candidates: ExtractionCandidate[];
}

export interface HistoricalEvidenceItem {
  memoryId: string;
  content: string;
  occurredAt?: string;
  sourceType?: EvidenceSourceType;
}

export interface EvidenceEvaluationInput {
  candidate: ExtractionCandidate;
  historicalEvidence: HistoricalEvidenceItem[];
  existingAssertions: UnderstandingAssertion[];
}

export interface EvidenceEvaluationResult {
  outcome: EvidenceEvaluationOutcome;
  confidence: ConfidenceLevel;
  supportingMemoryIds: string[];
  contradictingMemoryIds: string[];
  proposedStatement?: string;
  recommendedAction: EvaluationRecommendedAction;
  targetAssertionId?: string;
  contextScope?: string;
  explanation: string;
}

export interface ConsolidationCandidateUpdate {
  dimension: UnderstandingDimension;
  key: string;
  statement: string;
  epistemicType: Extract<EpistemicType, 'explicit' | 'inferred'>;
  subjectType: SubjectType;
  subjectId?: string;
  contextScope?: string;
  goalState?: GoalLifecycleState;
  confidence: ConfidenceLevel;
  evidenceMemoryIds: string[];
  supersedesAssertionIds?: string[];
  recommendedAction: EvaluationRecommendedAction;
  explanation: string;
}

export interface ConsolidationResult {
  updates: ConsolidationCandidateUpdate[];
  expiredAssertionIds: string[];
}

export interface UnderstandingRetrievalInput {
  userId: string;
  query: string;
  intent?: string;
  dimensions?: UnderstandingDimension[];
  maxResults?: number;
}

export interface RetrievedUnderstandingAssertion {
  assertionId: string;
  dimension: UnderstandingDimension;
  statement: string;
  epistemicType: EpistemicType;
  confidence: ConfidenceLevel;
  status: AssertionStatus;
  contextScope?: string;
  evidenceMemoryIds: string[];
  validFrom?: string;
  lastSupportedAt: string;
}

export interface UnderstandingContext {
  profileRevision: number;
  assertions: RetrievedUnderstandingAssertion[];
}

// ---------------------------------------------------------------------------
// Sanitization & Schema Validation Helpers
// ---------------------------------------------------------------------------

function isOneOf<T extends readonly string[]>(value: unknown, allowed: T): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  return !Number.isNaN(Date.parse(value));
}

export function stripPueInternalJargon(text: string): string {
  return text
    .replace(/\b(pue_assert|pue_ev|pue_prop|pue_rev|pue_corr|mem|msg|ep|temp|ent|trace)_[a-z0-9_]+\b/gi, '')
    .replace(
      /\b(personal understanding engine|epistemic_type|assertion status|understanding repository|metadata envelope|retrieval trace|layer l[0-4])\b/gi,
      'context',
    )
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function normalizeStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export interface ValidationOutcome<T> {
  valid: boolean;
  sanitized?: T;
  errors: string[];
}

export function validateExtractionCandidate(
  raw: unknown,
): ValidationOutcome<ExtractionCandidate> {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Candidate must be a non-null object.'] };
  }

  const obj = raw as Record<string, unknown>;

  if (!isOneOf(obj.dimension, UNDERSTANDING_DIMENSIONS)) {
    errors.push(`Invalid understanding dimension "${String(obj.dimension)}".`);
  }

  const rawKey = typeof obj.key === 'string' ? obj.key.trim() : '';
  if (!rawKey) {
    errors.push('Candidate key must be a non-empty string.');
  }

  const rawStatement = typeof obj.statement === 'string' ? stripPueInternalJargon(obj.statement) : '';
  if (!rawStatement) {
    errors.push('Candidate statement must be a non-empty string.');
  }

  const epistemicType = obj.epistemicType;
  if (epistemicType !== 'explicit' && epistemicType !== 'inferred') {
    errors.push(`Candidate epistemicType must be "explicit" or "inferred", got "${String(epistemicType)}".`);
  }

  const subjectType = isOneOf(obj.subjectType, SUBJECT_TYPES) ? obj.subjectType : 'self';
  if (obj.subjectType !== undefined && !isOneOf(obj.subjectType, SUBJECT_TYPES)) {
    errors.push(`Invalid subjectType "${String(obj.subjectType)}".`);
  }

  const confidence = obj.confidence;
  if (!isOneOf(confidence, CONFIDENCE_LEVELS)) {
    errors.push(`Candidate confidence must be "low" | "medium" | "high", got "${String(confidence)}".`);
  }

  const sourceMemoryIds = normalizeStringIdList(obj.sourceMemoryIds);
  if (sourceMemoryIds.length === 0) {
    errors.push('Candidate must cite at least one sourceMemoryId from Phase 2 / v2.');
  }

  let sensitivity: SensitivityLevel = 'normal';
  if (obj.sensitivity !== undefined) {
    if (!isOneOf(obj.sensitivity, SENSITIVITY_LEVELS)) {
      errors.push(`Invalid sensitivity "${String(obj.sensitivity)}".`);
    } else {
      sensitivity = obj.sensitivity;
    }
  }

  let goalState: GoalLifecycleState | undefined;
  if (obj.goalState !== undefined) {
    if (!isOneOf(obj.goalState, GOAL_LIFECYCLE_STATES)) {
      errors.push(`Invalid goalState "${String(obj.goalState)}".`);
    } else {
      goalState = obj.goalState;
    }
  }

  let temporalInformation: ExtractionCandidate['temporalInformation'];
  if (obj.temporalInformation && typeof obj.temporalInformation === 'object') {
    const t = obj.temporalInformation as Record<string, unknown>;
    const validFrom = isValidIsoTimestamp(t.validFrom) ? t.validFrom : undefined;
    const validUntil = isValidIsoTimestamp(t.validUntil) ? t.validUntil : undefined;
    if (validFrom && validUntil && Date.parse(validUntil) < Date.parse(validFrom)) {
      errors.push('temporalInformation.validUntil cannot precede temporalInformation.validFrom.');
    }
    if (validFrom || validUntil) {
      temporalInformation = {
        ...(validFrom ? { validFrom } : {}),
        ...(validUntil ? { validUntil } : {}),
      };
    }
  }

  const reasoningSummary =
    typeof obj.reasoningSummary === 'string'
      ? stripPueInternalJargon(obj.reasoningSummary)
      : '';

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const normalizedDimension = obj.dimension as UnderstandingDimension;
  const sanitized: ExtractionCandidate = {
    dimension: normalizedDimension,
    key: normalizePueKey(rawKey),
    statement: rawStatement,
    epistemicType: epistemicType as 'explicit' | 'inferred',
    subjectType,
    ...(typeof obj.subjectId === 'string' && obj.subjectId.trim()
      ? { subjectId: normalizePueKey(obj.subjectId) }
      : {}),
    ...(typeof obj.contextScope === 'string' && obj.contextScope.trim()
      ? { contextScope: stripPueInternalJargon(obj.contextScope) }
      : {}),
    ...(goalState ? { goalState } : {}),
    sourceMemoryIds,
    ...(temporalInformation ? { temporalInformation } : {}),
    confidence: confidence as ConfidenceLevel,
    sensitivity,
    reasoningSummary: reasoningSummary || 'Extracted from supplied conversation evidence.',
  };

  return { valid: true, sanitized, errors: [] };
}

export function validateEvidenceEvaluationResult(
  raw: unknown,
  allowedMemoryIds?: ReadonlySet<string>,
): ValidationOutcome<EvidenceEvaluationResult> {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Evidence evaluation result must be an object.'] };
  }

  const obj = raw as Record<string, unknown>;

  if (!isOneOf(obj.outcome, EVIDENCE_EVALUATION_OUTCOMES)) {
    errors.push(`Invalid evaluation outcome "${String(obj.outcome)}".`);
  }

  if (!isOneOf(obj.confidence, CONFIDENCE_LEVELS)) {
    errors.push(`Invalid ordinal confidence "${String(obj.confidence)}".`);
  }

  if (!isOneOf(obj.recommendedAction, EVALUATION_RECOMMENDED_ACTIONS)) {
    errors.push(`Invalid recommendedAction "${String(obj.recommendedAction)}".`);
  }

  const supportingMemoryIds = normalizeStringIdList(obj.supportingMemoryIds);
  const contradictingMemoryIds = normalizeStringIdList(obj.contradictingMemoryIds);

  if (allowedMemoryIds) {
    for (const id of supportingMemoryIds) {
      if (!allowedMemoryIds.has(id)) {
        errors.push(`Hallucinated supportingMemoryId "${id}" not present in supplied evidence.`);
      }
    }
    for (const id of contradictingMemoryIds) {
      if (!allowedMemoryIds.has(id)) {
        errors.push(`Hallucinated contradictingMemoryId "${id}" not present in supplied evidence.`);
      }
    }
  }

  const outcome = obj.outcome as EvidenceEvaluationOutcome;
  if (
    (outcome === 'supported' || outcome === 'refined') &&
    supportingMemoryIds.length === 0
  ) {
    errors.push(`Outcome "${outcome}" requires at least one supportingMemoryId.`);
  }

  const explanation =
    typeof obj.explanation === 'string' ? stripPueInternalJargon(obj.explanation) : '';
  if (!explanation) {
    errors.push('Evaluation explanation must be a non-empty string.');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const proposedStatement =
    typeof obj.proposedStatement === 'string' && obj.proposedStatement.trim()
      ? stripPueInternalJargon(obj.proposedStatement)
      : undefined;

  return {
    valid: true,
    sanitized: {
      outcome,
      confidence: obj.confidence as ConfidenceLevel,
      supportingMemoryIds,
      contradictingMemoryIds,
      ...(proposedStatement ? { proposedStatement } : {}),
      recommendedAction: obj.recommendedAction as EvaluationRecommendedAction,
      ...(typeof obj.targetAssertionId === 'string' && obj.targetAssertionId.trim()
        ? { targetAssertionId: obj.targetAssertionId.trim() }
        : {}),
      ...(typeof obj.contextScope === 'string' && obj.contextScope.trim()
        ? { contextScope: stripPueInternalJargon(obj.contextScope) }
        : {}),
      explanation,
    },
    errors: [],
  };
}

export interface SanitizeAssertionOptions {
  userId: string;
  evidenceIds?: readonly string[];
  status?: AssertionStatus;
  nowIso?: string;
  minEvidenceForBehavioralPattern?: number;
}

export function sanitizeUnderstandingAssertionProposal(
  candidateInput: unknown,
  options: SanitizeAssertionOptions,
): ValidationOutcome<UnderstandingAssertion> {
  const userId = typeof options.userId === 'string' ? options.userId.trim() : '';
  if (!userId) {
    return { valid: false, errors: ['userId is required to sanitize an assertion proposal.'] };
  }

  const candidateCheck = validateExtractionCandidate(candidateInput);
  if (!candidateCheck.valid || !candidateCheck.sanitized) {
    return { valid: false, errors: candidateCheck.errors };
  }

  const candidate = candidateCheck.sanitized;
  const nowIso =
    options.nowIso && isValidIsoTimestamp(options.nowIso)
      ? options.nowIso
      : new Date().toISOString();

  const mergedEvidenceIds = Array.from(
    new Set([
      ...(options.evidenceIds ?? []),
      ...candidate.sourceMemoryIds,
    ].map((id) => id.trim()).filter(Boolean)),
  );

  if (mergedEvidenceIds.length === 0) {
    return { valid: false, errors: ['Assertion must retain at least one evidence reference.'] };
  }

  const minBehavioralEvidence = options.minEvidenceForBehavioralPattern ?? 2;
  let resolvedStatus: AssertionStatus = options.status ?? 'candidate';

  // Dimension-aware policy invariant: a single observation cannot auto-promote
  // an inferred behavioral pattern to an active persistent profile assertion.
  if (
    candidate.dimension === 'behavioral_patterns' &&
    candidate.epistemicType === 'inferred' &&
    resolvedStatus === 'active' &&
    mergedEvidenceIds.length < minBehavioralEvidence
  ) {
    resolvedStatus = 'uncertain';
  }

  const scopeSuffix = candidate.contextScope
    ? `:${normalizePueKey(candidate.contextScope, 'scoped')}`
    : '';
  const idSeed = `${userId}:${candidate.dimension}:${candidate.subjectType}:${candidate.subjectId ?? 'self'}:${candidate.key}${scopeSuffix}`;

  const assertion: UnderstandingAssertion = {
    id: createPueDeterministicId('assertion', idSeed),
    userId,
    dimension: candidate.dimension,
    subjectType: candidate.subjectType,
    ...(candidate.subjectId ? { subjectId: candidate.subjectId } : {}),
    key: candidate.key,
    statement: candidate.statement,
    ...(candidate.contextScope ? { contextScope: candidate.contextScope } : {}),
    ...(candidate.goalState ? { goalState: candidate.goalState } : {}),
    epistemicType: candidate.epistemicType,
    status: resolvedStatus,
    confidence: candidate.confidence,
    firstObservedAt: candidate.temporalInformation?.validFrom ?? nowIso,
    lastSupportedAt: nowIso,
    ...(candidate.temporalInformation?.validFrom
      ? { validFrom: candidate.temporalInformation.validFrom }
      : {}),
    ...(candidate.temporalInformation?.validUntil
      ? { validUntil: candidate.temporalInformation.validUntil }
      : {}),
    supersedesAssertionId: null,
    evidenceIds: mergedEvidenceIds,
    sensitivity: candidate.sensitivity ?? 'normal',
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return { valid: true, sanitized: assertion, errors: [] };
}
