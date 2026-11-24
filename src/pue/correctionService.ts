/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 6 (P3.6): User Correction, Confirmation, Category Control & Deletion Service.
 *
 * Implements Spec Section 10:
 * - High-priority user corrections (`confirm`, `reject`, `correct`, `update_preference`,
 *   `mark_outdated`, `delete`, `delete_profile`, `disable_category`, `enable_category`).
 * - Strict user ownership & authorization verification.
 * - Full deletion propagation across assertions, evidence links, and proposals.
 * - Deterministic conversational correction intent detection so natural user feedback
 *   during Chat or Live Voice takes effect immediately under the hood (zero UI changes).
 *
 * Browser-safe (zero Node fs/path imports) and NodeNext ESM compatible.
 */

import {
  UNDERSTANDING_DIMENSIONS,
  createPueDeterministicId,
  createPuePrefixedId,
  isValidIsoTimestamp,
  normalizePueKey,
  stripPueInternalJargon,
  type ProfileRevision,
  type UnderstandingAssertion,
  type UnderstandingDimension,
  type UnderstandingEvidence,
  type UserUnderstandingSettings,
} from './contracts.js';
import type {
  DeleteUserUnderstandingResult,
  UnderstandingRepository,
} from './repository.js';
import { globalPueTelemetry, type PueTelemetryCollector } from './telemetry.js';
import { tokenizeForRetrieval } from '../memory/retriever.js';

export class UserCorrectionError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'UserCorrectionError';
    this.statusCode = statusCode;
  }
}

export interface CorrectionAuthContext {
  userId: string;
  authorizedUserId?: string;
  reason?: string;
  nowIso?: string;
}

export interface AssertionTargetCorrectionInput extends CorrectionAuthContext {
  assertionId: string;
}

export interface CorrectStatementInput extends AssertionTargetCorrectionInput {
  correctedStatement?: string;
  correctedValue?: Record<string, unknown>;
}

export interface UpdatePreferenceInput extends CorrectionAuthContext {
  assertionId?: string;
  key?: string;
  statement?: string;
  correctedStatement?: string;
  contextScope?: string;
  correctedValue?: Record<string, unknown>;
}

export interface CategoryControlInput extends CorrectionAuthContext {
  dimension: UnderstandingDimension;
}

export type PueCorrectionActionRequest =
  | {
      action: 'confirm';
      userId: string;
      authorizedUserId?: string;
      assertionId: string;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'reject';
      userId: string;
      authorizedUserId?: string;
      assertionId: string;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'correct';
      userId: string;
      authorizedUserId?: string;
      assertionId: string;
      correctedStatement?: string;
      correctedValue?: Record<string, unknown>;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'update_preference';
      userId: string;
      authorizedUserId?: string;
      assertionId?: string;
      key?: string;
      statement?: string;
      correctedStatement?: string;
      contextScope?: string;
      correctedValue?: Record<string, unknown>;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'mark_outdated';
      userId: string;
      authorizedUserId?: string;
      assertionId: string;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'delete';
      userId: string;
      authorizedUserId?: string;
      assertionId: string;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'delete_profile';
      userId: string;
      authorizedUserId?: string;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'disable_category';
      userId: string;
      authorizedUserId?: string;
      dimension: UnderstandingDimension;
      reason?: string;
      nowIso?: string;
    }
  | {
      action: 'enable_category';
      userId: string;
      authorizedUserId?: string;
      dimension: UnderstandingDimension;
      reason?: string;
      nowIso?: string;
    };

export interface PueCorrectionResult {
  action: PueCorrectionActionRequest['action'];
  userId: string;
  profileDeleted: boolean;
  revision: ProfileRevision | null;
  deletionResult?: DeleteUserUnderstandingResult;
  settings?: UserUnderstandingSettings;
  assertion?: UnderstandingAssertion | null;
}

export interface NaturalCorrectionDetectionResult {
  handled: boolean;
  profileDeleted: boolean;
  revisionNumber: number;
  actions: Array<{
    action: PueCorrectionActionRequest['action'];
    assertionId?: string;
    dimension?: UnderstandingDimension;
    statement?: string;
  }>;
}

export interface UserCorrectionServiceOptions {
  repository: UnderstandingRepository;
  telemetry?: PueTelemetryCollector;
}

const PROFILE_DELETE_PATTERNS: readonly RegExp[] = [
  /\b(?:forget|erase|wipe|delete|clear|reset)\s+(?:everything|all(?:\s+of\s+the\s+things)?|what|anything)\s+(?:you\s+)?(?:know|remember|learned|stored|have)\s+about\s+me\b/i,
  /\b(?:delete|erase|wipe|clear)\s+my\s+(?:entire\s+|personal\s+)?(?:understanding|profile)\b/i,
];

const CATEGORY_ALIASES: Array<{ dimension: UnderstandingDimension; pattern: RegExp }> = [
  { dimension: 'identity', pattern: /\b(?:identity|background|career)\b/i },
  { dimension: 'behavioral_patterns', pattern: /\b(?:behavioral\s+patterns?|habits?|work\s+patterns?)\b/i },
  { dimension: 'goals_motivations', pattern: /\b(?:goals?|motivations?|ambitions?)\b/i },
  { dimension: 'preferences', pattern: /\b(?:preferences?|communication\s+style)\b/i },
  { dimension: 'relationships', pattern: /\b(?:relationships?|social\s+context|friends|family|colleagues?)\b/i },
  { dimension: 'life_context', pattern: /\b(?:life\s+context|current\s+situation|circumstances)\b/i },
  { dimension: 'self_reflection', pattern: /\b(?:self[\s-]?reflection|personal\s+development|reflections?)\b/i },
];

const CATEGORY_DISABLE_VERBS =
  /\b(?:stop\s+(?:tracking|storing|remembering|inferring|recording)|disable|turn\s+off|don'?t\s+(?:track|store|infer|record))\b/i;
const CATEGORY_ENABLE_VERBS =
  /\b(?:enable|re[\s-]?enable|turn\s+on|you\s+can\s+(?:track|remember))\b/i;

const OUTDATED_PATTERN =
  /\b(?:outdated|no\s+longer\s+(?:relevant|applicable|working\s+on|doing)|already\s+(?:finished|completed|done\s+with)|that\s+changed)\b/i;

const REJECT_PREFIX_PATTERN =
  /\b(?:that'?s\s+(?:wrong|not\s+true|incorrect)|you\s+got\s+(?:that|it)\s+wrong|stop\s+assuming|never\s+assume|i\s+do\s*n'?t\s+(?:actually\s+)?(?:prefer|like|want)|i\s+no\s+longer|not\s+true\s+that)\b/i;

const CORRECTION_PREFIX_PATTERN =
  /\b(?:actually[,\s]+|to\s+clarify[,\s]+|correction[:,]?\s*|update\s+my\s+preference[:,]?\s*|from\s+now\s+on[,\s]+|instead[,\s]+i\s+(?:now\s+)?(?:prefer|want|work|live)|i\s+switched\s+(?:from|to))\b/i;

const PREFERENCE_HINT_PATTERN =
  /\b(?:prefer|prefers|preference|explain|explanations?|answers?|responses?|concise|brief|detailed|direct|step[\s-]by[\s-]step|bullet|prose|tone|style)\b/i;

const CONFIRM_PATTERN =
  /\b(?:yes[,\s]+that'?s\s+(?:right|correct|accurate)|you\s+got\s+that\s+right|that'?s\s+spot\s+on|confirm(?:ed)?[:,]?\s*i\s+(?:do\s+)?prefer)\b/i;

const GENERIC_CORRECTION_STOPWORDS = new Set([
  'actually',
  'that',
  'this',
  'wrong',
  'incorrect',
  'anymore',
  'longer',
  'instead',
  'prefer',
  'like',
  'want',
  'please',
  'stop',
  'assuming',
  'assume',
  'about',
  'really',
  'just',
  'now',
  'miruo',
  'think',
  'believed',
  'believe',
]);

function resolveIso(nowIso?: string): string {
  return nowIso && isValidIsoTimestamp(nowIso) ? nowIso : new Date().toISOString();
}

function normalizeStatementForStorage(raw: string): string {
  const cleaned = stripPueInternalJargon(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function matchBestAssertionByUtterance(
  assertions: readonly UnderstandingAssertion[],
  utterance: string,
): UnderstandingAssertion | null {
  const tokens = tokenizeForRetrieval(utterance).filter(
    (t) => !GENERIC_CORRECTION_STOPWORDS.has(t),
  );
  if (tokens.length === 0) return null;

  let best: UnderstandingAssertion | null = null;
  let bestScore = 0;

  for (const assertion of assertions) {
    if (assertion.status !== 'active' && assertion.status !== 'uncertain') continue;
    const targetText = `${assertion.key.replace(/_/g, ' ')} ${assertion.statement} ${assertion.contextScope ?? ''}`.toLowerCase();
    const targetTokens = new Set(tokenizeForRetrieval(targetText));

    let overlap = 0;
    for (const tok of tokens) {
      if (targetTokens.has(tok)) {
        overlap += 1;
      } else if (tok.length >= 4 && targetText.includes(tok.slice(0, tok.length - 1))) {
        overlap += 0.7;
      }
    }

    if (overlap > bestScore) {
      bestScore = overlap;
      best = assertion;
    }
  }

  return bestScore >= 1 ? best : null;
}

function extractTargetDimension(text: string): UnderstandingDimension | null {
  for (const entry of CATEGORY_ALIASES) {
    if (entry.pattern.test(text)) {
      return entry.dimension;
    }
  }
  return null;
}

function inferPreferenceKeyFromStatement(statement: string): string {
  const lower = statement.toLowerCase();
  if (
    /\b(?:concise|brief|short|detailed|thorough|step[\s-]by[\s-]step|bullet|prose|explanation|explanations|direct|tone|style)\b/.test(
      lower,
    )
  ) {
    return 'communication_style';
  }
  const tokens = tokenizeForRetrieval(statement)
    .filter((t) => !GENERIC_CORRECTION_STOPWORDS.has(t))
    .slice(0, 4);
  return normalizePueKey(tokens.join('_') || 'user_preference', 'user_preference');
}

function rewriteUtteranceToThirdPersonStatement(utterance: string): string {
  let cleaned = stripPueInternalJargon(utterance)
    .replace(
      /^(?:actually|to\s+clarify|correction|update\s+my\s+preference|from\s+now\s+on|instead|no)[,:\s]+/i,
      '',
    )
    .trim();

  // Strip trailing negation contrast ("... rather than brief ones" / "... not brief")? Keep full clarity!
  if (/^i\s+prefer\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i\s+prefer\b/i, 'Prefers');
  } else if (/^i\s+want\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i\s+want\b/i, 'Prefers');
  } else if (/^i\s+now\s+(?:live|work|use|prefer)\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i\s+now\s+/i, 'Currently ');
  } else if (/^i\s+switched\s+to\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i\s+switched\s+to\b/i, 'Now uses');
  } else if (/^i\s+am\s+/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i\s+am\s+/i, 'User is ');
  } else if (/^i'?m\s+/i.test(cleaned)) {
    cleaned = cleaned.replace(/^i'?m\s+/i, 'User is ');
  }

  return normalizeStatementForStorage(cleaned);
}

/**
 * Authoritative service governing user confirmations, corrections, rejections,
 * category controls, and complete profile deletion.
 */
export class UserCorrectionService {
  private readonly repository: UnderstandingRepository;
  private readonly telemetry: PueTelemetryCollector;

  constructor(options: UserCorrectionServiceOptions) {
    this.repository = options.repository;
    this.telemetry = options.telemetry ?? globalPueTelemetry;
  }

  private assertAuthorized(userId: string, authorizedUserId?: string, operation = 'correction'): string {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) {
      this.telemetry.recordPrivacyViolation(`${operation}: missing userId`);
      throw new UserCorrectionError('Non-empty userId is required.', 400);
    }
    if (authorizedUserId !== undefined) {
      const cleanAuth = authorizedUserId.trim();
      if (!cleanAuth || cleanAuth !== cleanUserId) {
        this.telemetry.recordPrivacyViolation(`${operation}: cross-user access denied`);
        throw new UserCorrectionError(
          'Authorization violation: cannot modify another user’s understanding profile.',
          403,
        );
      }
    }
    return cleanUserId;
  }

  private async getAssertionOrNull(
    userId: string,
    assertionId: string,
  ): Promise<UnderstandingAssertion | null> {
    const all = await this.repository.getAssertions(userId, {
      includeExpired: true,
      includeRejected: true,
      includeSuperseded: true,
    });
    return all.find((a) => a.id === assertionId) ?? null;
  }

  public async confirmAssertion(input: AssertionTargetCorrectionInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'confirm');
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: input.assertionId,
      correctionType: 'confirm',
      reason: input.reason ?? 'User confirmed understanding assertion',
      nowIso,
    });
    this.telemetry.recordCorrection('confirm');
    const assertion = await this.getAssertionOrNull(userId, input.assertionId);
    return {
      action: 'confirm',
      userId,
      profileDeleted: false,
      revision,
      assertion,
    };
  }

  public async rejectAssertion(input: AssertionTargetCorrectionInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'reject');
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: input.assertionId,
      correctionType: 'reject',
      reason: input.reason ?? 'User rejected understanding assertion',
      nowIso,
    });
    this.telemetry.recordCorrection('reject');
    const assertion = await this.getAssertionOrNull(userId, input.assertionId);
    return {
      action: 'reject',
      userId,
      profileDeleted: false,
      revision,
      assertion,
    };
  }

  public async correctAssertion(input: CorrectStatementInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'correct');
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: input.assertionId,
      correctionType: 'correct',
      ...(input.correctedStatement ? { correctedStatement: input.correctedStatement } : {}),
      ...(input.correctedValue ? { correctedValue: input.correctedValue } : {}),
      reason: input.reason ?? 'User corrected understanding assertion',
      nowIso,
    });
    this.telemetry.recordCorrection('correct');
    const assertion = await this.getAssertionOrNull(userId, input.assertionId);
    return {
      action: 'correct',
      userId,
      profileDeleted: false,
      revision,
      assertion,
    };
  }

  public async updatePreference(input: UpdatePreferenceInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'update_preference');
    const nowIso = resolveIso(input.nowIso);
    const effectiveRawStatement = input.statement ?? input.correctedStatement;

    if (input.assertionId) {
      const revision = await this.repository.applyCorrection({
        userId,
        assertionId: input.assertionId,
        correctionType: 'update_preference',
        ...(effectiveRawStatement ? { correctedStatement: effectiveRawStatement } : {}),
        ...(input.correctedValue ? { correctedValue: input.correctedValue } : {}),
        reason: input.reason ?? 'User updated preference assertion',
        nowIso,
      });
      this.telemetry.recordCorrection('update_preference');
      const assertion = await this.getAssertionOrNull(userId, input.assertionId);
      return {
        action: 'update_preference',
        userId,
        profileDeleted: false,
        revision,
        assertion,
      };
    }

    const cleanStatement = effectiveRawStatement
      ? normalizeStatementForStorage(effectiveRawStatement)
      : '';
    if (!cleanStatement && !input.correctedValue) {
      throw new UserCorrectionError(
        'updatePreference requires assertionId or statement/correctedValue.',
        400,
      );
    }

    const cleanKey = normalizePueKey(
      input.key || inferPreferenceKeyFromStatement(cleanStatement),
      'user_preference',
    );
    const scopeSuffix = input.contextScope
      ? `:${normalizePueKey(input.contextScope, 'scoped')}`
      : '';
    const existingAll = await this.repository.getAssertions(userId, {
      dimensions: ['preferences'],
      includeExpired: false,
      includeRejected: false,
      includeSuperseded: false,
    });
    const matchingExisting = existingAll.find(
      (a) =>
        a.key === cleanKey &&
        (a.contextScope ?? '').toLowerCase() === (input.contextScope ?? '').toLowerCase(),
    );

    if (matchingExisting) {
      return this.updatePreference({
        ...input,
        assertionId: matchingExisting.id,
      });
    }

    // Create new high-priority user_corrected preference assertion + correction evidence link
    const deterministicId = createPueDeterministicId(
      'assertion',
      `${userId}:preferences:self:self:${cleanKey}${scopeSuffix}`,
    );
    const correctionMemoryId = `user_corr_${createPuePrefixedId('correction').replace('pue_corr_', '')}`;
    const evidenceId = createPueDeterministicId(
      'evidence',
      `${deterministicId}:${correctionMemoryId}:supporting`,
    );

    const createdAssertion: UnderstandingAssertion = {
      id: deterministicId,
      userId,
      dimension: 'preferences',
      subjectType: 'self',
      key: cleanKey,
      statement: cleanStatement,
      ...(input.correctedValue ? { value: input.correctedValue } : {}),
      ...(input.contextScope ? { contextScope: stripPueInternalJargon(input.contextScope) } : {}),
      epistemicType: 'user_corrected',
      status: 'active',
      confidence: 'high',
      firstObservedAt: nowIso,
      lastSupportedAt: nowIso,
      validFrom: nowIso,
      supersedesAssertionId: null,
      evidenceIds: [correctionMemoryId],
      sensitivity: 'normal',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const createdEvidence: UnderstandingEvidence = {
      id: evidenceId,
      assertionId: deterministicId,
      userId,
      memoryId: correctionMemoryId,
      role: 'supporting',
      observedAt: nowIso,
      sourceType: 'user_correction',
      createdAt: nowIso,
    };

    await this.repository.commitChanges(userId, {
      reason: input.reason ?? 'Created preference directly from user correction',
      upsertedAssertions: [createdAssertion],
      addedEvidence: [createdEvidence],
      nowIso,
    });

    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: deterministicId,
      correctionType: 'update_preference',
      correctedStatement: cleanStatement,
      ...(input.correctedValue ? { correctedValue: input.correctedValue } : {}),
      reason: input.reason ?? 'User updated preference directly',
      nowIso,
    });

    this.telemetry.recordCorrection('update_preference');
    const persisted = await this.getAssertionOrNull(userId, deterministicId);
    return {
      action: 'update_preference',
      userId,
      profileDeleted: false,
      revision,
      assertion: persisted,
    };
  }

  public async markOutdated(input: AssertionTargetCorrectionInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'mark_outdated');
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: input.assertionId,
      correctionType: 'mark_outdated',
      reason: input.reason ?? 'User marked understanding outdated',
      nowIso,
    });
    this.telemetry.recordCorrection('mark_outdated');
    const assertion = await this.getAssertionOrNull(userId, input.assertionId);
    return {
      action: 'mark_outdated',
      userId,
      profileDeleted: false,
      revision,
      assertion,
    };
  }

  public async deleteAssertion(input: AssertionTargetCorrectionInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'delete');
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      assertionId: input.assertionId,
      correctionType: 'delete',
      reason: input.reason ?? 'User deleted understanding assertion',
      nowIso,
    });
    this.telemetry.recordCorrection('delete');
    return {
      action: 'delete',
      userId,
      profileDeleted: false,
      revision,
      assertion: null,
    };
  }

  public async deleteUserProfile(input: CorrectionAuthContext): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'delete_profile');
    const deletionResult = await this.repository.deleteUserUnderstanding(userId);
    this.telemetry.recordCorrection('delete_profile');
    return {
      action: 'delete_profile',
      userId,
      profileDeleted: true,
      revision: null,
      deletionResult,
      assertion: null,
    };
  }

  public async disableCategory(input: CategoryControlInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'disable_category');
    if (!UNDERSTANDING_DIMENSIONS.includes(input.dimension)) {
      throw new UserCorrectionError(`Invalid dimension "${String(input.dimension)}".`, 400);
    }
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      dimension: input.dimension,
      correctionType: 'disable_category',
      reason: input.reason ?? `User disabled category ${input.dimension}`,
      nowIso,
    });
    this.telemetry.recordCorrection('disable_category');
    const settings = await this.repository.getSettings(userId);
    return {
      action: 'disable_category',
      userId,
      profileDeleted: false,
      revision,
      settings,
    };
  }

  public async enableCategory(input: CategoryControlInput): Promise<PueCorrectionResult> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'enable_category');
    if (!UNDERSTANDING_DIMENSIONS.includes(input.dimension)) {
      throw new UserCorrectionError(`Invalid dimension "${String(input.dimension)}".`, 400);
    }
    const nowIso = resolveIso(input.nowIso);
    const revision = await this.repository.applyCorrection({
      userId,
      dimension: input.dimension,
      correctionType: 'enable_category',
      reason: input.reason ?? `User enabled category ${input.dimension}`,
      nowIso,
    });
    this.telemetry.recordCorrection('enable_category');
    const settings = await this.repository.getSettings(userId);
    return {
      action: 'enable_category',
      userId,
      profileDeleted: false,
      revision,
      settings,
    };
  }

  public async applyAction(request: PueCorrectionActionRequest): Promise<PueCorrectionResult> {
    switch (request.action) {
      case 'confirm':
        return this.confirmAssertion(request);
      case 'reject':
        return this.rejectAssertion(request);
      case 'correct':
        return this.correctAssertion(request);
      case 'update_preference':
        return this.updatePreference(request);
      case 'mark_outdated':
        return this.markOutdated(request);
      case 'delete':
        return this.deleteAssertion(request);
      case 'delete_profile':
        return this.deleteUserProfile(request);
      case 'disable_category':
        return this.disableCategory(request);
      case 'enable_category':
        return this.enableCategory(request);
      default:
        throw new UserCorrectionError('Unsupported correction action.', 400);
    }
  }

  public async getUserUnderstandingSummary(input: CorrectionAuthContext): Promise<{
    userId: string;
    revisionNumber: number;
    assertions: UnderstandingAssertion[];
    settings: UserUnderstandingSettings;
  }> {
    const userId = this.assertAuthorized(input.userId, input.authorizedUserId, 'get_summary');
    const [revisionNumber, assertions, settings] = await Promise.all([
      this.repository.getProfileRevision(userId),
      this.repository.getAssertions(userId, {
        includeExpired: false,
        includeRejected: false,
        includeSuperseded: false,
      }),
      this.repository.getSettings(userId),
    ]);
    return {
      userId,
      revisionNumber,
      assertions,
      settings,
    };
  }

  /**
   * Detects clear natural conversational corrections, rejections, category controls,
   * outdated notices, confirmations, or profile deletion intents from user messages
   * and applies them immediately under the hood without blocking on an LLM.
   */
  public async processNaturalConversationalCorrection(input: {
    userId: string;
    authorizedUserId?: string;
    utterance: string;
    nowIso?: string;
  }): Promise<NaturalCorrectionDetectionResult> {
    const userId = this.assertAuthorized(
      input.userId,
      input.authorizedUserId,
      'natural_correction',
    );
    const text = typeof input.utterance === 'string' ? input.utterance.trim() : '';
    const currentRevision = await this.repository.getProfileRevision(userId);
    if (!text) {
      return {
        handled: false,
        profileDeleted: false,
        revisionNumber: currentRevision,
        actions: [],
      };
    }

    const nowIso = resolveIso(input.nowIso);

    // 1. Full profile deletion request
    if (PROFILE_DELETE_PATTERNS.some((p) => p.test(text))) {
      await this.deleteUserProfile({
        userId,
        authorizedUserId: input.authorizedUserId,
        reason: 'Natural conversational profile deletion request',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: true,
        revisionNumber: 0,
        actions: [{ action: 'delete_profile' }],
      };
    }

    // 2. Category enable / disable intent
    const targetDimension = extractTargetDimension(text);
    if (targetDimension && CATEGORY_DISABLE_VERBS.test(text)) {
      const res = await this.disableCategory({
        userId,
        authorizedUserId: input.authorizedUserId,
        dimension: targetDimension,
        reason: 'Natural conversational category opt-out',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: false,
        revisionNumber: res.revision?.revisionNumber ?? currentRevision,
        actions: [{ action: 'disable_category', dimension: targetDimension }],
      };
    }
    if (targetDimension && CATEGORY_ENABLE_VERBS.test(text)) {
      const res = await this.enableCategory({
        userId,
        authorizedUserId: input.authorizedUserId,
        dimension: targetDimension,
        reason: 'Natural conversational category opt-in',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: false,
        revisionNumber: res.revision?.revisionNumber ?? currentRevision,
        actions: [{ action: 'enable_category', dimension: targetDimension }],
      };
    }

    const existingAssertions = await this.repository.getAssertions(userId, {
      includeExpired: false,
      includeRejected: false,
      includeSuperseded: false,
    });

    const isOutdated = OUTDATED_PATTERN.test(text);
    const isCorrection = CORRECTION_PREFIX_PATTERN.test(text);
    const isRejection = REJECT_PREFIX_PATTERN.test(text);
    const isConfirmation = CONFIRM_PATTERN.test(text);

    if (!isOutdated && !isCorrection && !isRejection && !isConfirmation) {
      return {
        handled: false,
        profileDeleted: false,
        revisionNumber: currentRevision,
        actions: [],
      };
    }

    const matched = matchBestAssertionByUtterance(existingAssertions, text);

    // 3. Explicit confirmation
    if (isConfirmation && !isRejection && !isCorrection && matched) {
      const res = await this.confirmAssertion({
        userId,
        authorizedUserId: input.authorizedUserId,
        assertionId: matched.id,
        reason: 'User confirmed understanding naturally in conversation',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: false,
        revisionNumber: res.revision?.revisionNumber ?? currentRevision,
        actions: [{ action: 'confirm', assertionId: matched.id, statement: matched.statement }],
      };
    }

    // 4. Outdated notice without replacement
    if (isOutdated && !isCorrection && matched) {
      const res = await this.markOutdated({
        userId,
        authorizedUserId: input.authorizedUserId,
        assertionId: matched.id,
        reason: 'User indicated understanding is outdated',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: false,
        revisionNumber: res.revision?.revisionNumber ?? currentRevision,
        actions: [
          { action: 'mark_outdated', assertionId: matched.id, statement: matched.statement },
        ],
      };
    }

    // 5. Correction or preference override ("Actually I prefer detailed explanations now...")
    const replacementStatement = rewriteUtteranceToThirdPersonStatement(text);
    const hasPositiveReplacement =
      isCorrection &&
      /\b(?:prefer|want|work|live|use|switched|am|like|detailed|concise|brief|direct|step)\b/i.test(
        text,
      ) &&
      replacementStatement.length >= 6;

    if (hasPositiveReplacement) {
      const prefTarget =
        matched ??
        (PREFERENCE_HINT_PATTERN.test(text)
          ? existingAssertions.find(
              (a) =>
                a.dimension === 'preferences' &&
                a.key === 'communication_style' &&
                a.status === 'active',
            ) ?? null
          : null);

      if (prefTarget) {
        const actionType = prefTarget.dimension === 'preferences' ? 'update_preference' : 'correct';
        const res =
          actionType === 'update_preference'
            ? await this.updatePreference({
                userId,
                authorizedUserId: input.authorizedUserId,
                assertionId: prefTarget.id,
                statement: replacementStatement,
                reason: 'Natural conversational preference update',
                nowIso,
              })
            : await this.correctAssertion({
                userId,
                authorizedUserId: input.authorizedUserId,
                assertionId: prefTarget.id,
                correctedStatement: replacementStatement,
                reason: 'Natural conversational factual correction',
                nowIso,
              });
        return {
          handled: true,
          profileDeleted: false,
          revisionNumber: res.revision?.revisionNumber ?? currentRevision,
          actions: [
            {
              action: actionType,
              assertionId: prefTarget.id,
              statement: replacementStatement,
            },
          ],
        };
      }

      if (PREFERENCE_HINT_PATTERN.test(text)) {
        const res = await this.updatePreference({
          userId,
          authorizedUserId: input.authorizedUserId,
          statement: replacementStatement,
          reason: 'Natural conversational preference override',
          nowIso,
        });
        return {
          handled: true,
          profileDeleted: false,
          revisionNumber: res.revision?.revisionNumber ?? currentRevision,
          actions: [
            {
              action: 'update_preference',
              ...(res.assertion ? { assertionId: res.assertion.id } : {}),
              statement: replacementStatement,
            },
          ],
        };
      }
    }

    // 6. Direct rejection of an existing assertion ("That's wrong, I don't prefer X" / "Stop assuming I X")
    if (isRejection && matched) {
      const res = await this.rejectAssertion({
        userId,
        authorizedUserId: input.authorizedUserId,
        assertionId: matched.id,
        reason: 'User rejected understanding naturally in conversation',
        nowIso,
      });
      return {
        handled: true,
        profileDeleted: false,
        revisionNumber: res.revision?.revisionNumber ?? currentRevision,
        actions: [{ action: 'reject', assertionId: matched.id, statement: matched.statement }],
      };
    }

    return {
      handled: false,
      profileDeleted: false,
      revisionNumber: currentRevision,
      actions: [],
    };
  }
}
