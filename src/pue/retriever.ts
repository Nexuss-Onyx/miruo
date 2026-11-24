/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 5 (P3.5): Personal Understanding Retrieval Service.
 *
 * Retrieves compact, intent-relevant, active understanding assertions for a user/session.
 * Scores candidates by query/intent relevance, dimension affinity, evidence quality,
 * epistemic authority (user_corrected > user_confirmed > explicit > inferred),
 * recency, temporal validity, contradiction status, and sensitivity policy.
 *
 * Strictly browser-safe (zero Node fs/path imports).
 */

import {
  isValidIsoTimestamp,
  type AssertionStatus,
  type ConfidenceLevel,
  type EpistemicType,
  type RetrievedUnderstandingAssertion,
  type UnderstandingAssertion,
  type UnderstandingContext,
  type UnderstandingDimension,
  type UnderstandingRetrievalInput,
} from './contracts.js';
import type { UnderstandingRepository } from './repository.js';
import { globalPueTelemetry } from './telemetry.js';
import { tokenizeForRetrieval } from '../memory/retriever.js';

export class PersonalUnderstandingRetrievalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersonalUnderstandingRetrievalError';
  }
}

export interface RetrieveUnderstandingOptions extends UnderstandingRetrievalInput {
  nowIso?: string;
  includeRestricted?: boolean;
  minScore?: number;
}

export interface PersonalUnderstandingServiceOptions {
  repository: UnderstandingRepository;
  defaultMaxResults?: number;
  defaultMinScore?: number;
}

const GREETING_ONLY_TOKENS = new Set([
  'hi',
  'hey',
  'hello',
  'yo',
  'sup',
  'hola',
  'morning',
  'afternoon',
  'evening',
  'night',
  'good',
  'miruo',
  'thanks',
  'thank',
  'please',
  'ok',
  'okay',
  'cool',
  'nice',
]);

const COMMUNICATION_PREFERENCE_KEYWORDS = [
  'concise',
  'brief',
  'direct',
  'tone',
  'style',
  'format',
  'prose',
  'bullet',
  'bullets',
  'list',
  'lists',
  'answer',
  'answers',
  'response',
  'responses',
  'reply',
  'replies',
  'explain',
  'explanation',
  'explanations',
  'voice',
  'pace',
  'blunt',
  'gentle',
  'feedback',
  'communication',
  'verbose',
  'detailed',
  'summary',
  'step',
  'technical',
];

const DIMENSION_INTENT_KEYWORDS: Record<UnderstandingDimension, readonly string[]> = {
  identity: [
    'who',
    'name',
    'role',
    'background',
    'career',
    'profession',
    'engineer',
    'designer',
    'founder',
    'student',
    'live',
    'based',
    'timezone',
    'identity',
  ],
  behavioral_patterns: [
    'habit',
    'habits',
    'pattern',
    'patterns',
    'usually',
    'tend',
    'tends',
    'often',
    'always',
    'routine',
    'overthink',
    'procrastinate',
    'focus',
    'burnout',
  ],
  goals_motivations: [
    'goal',
    'goals',
    'plan',
    'plans',
    'planning',
    'priority',
    'priorities',
    'motivation',
    'want',
    'trying',
    'aim',
    'target',
    'learn',
    'build',
    'launch',
    'ship',
    'deadline',
    'finish',
    'schedule',
  ],
  preferences: [
    'prefer',
    'prefers',
    'preference',
    'preferences',
    'like',
    'dislike',
    'hate',
    'style',
    'tone',
    'format',
    'concise',
    'brief',
    'direct',
    'prose',
    'bullet',
    'favorite',
    'coffee',
    'tea',
  ],
  relationships: [
    'friend',
    'friends',
    'partner',
    'spouse',
    'wife',
    'husband',
    'sister',
    'brother',
    'mom',
    'mother',
    'dad',
    'father',
    'family',
    'manager',
    'team',
    'coworker',
    'colleague',
    'mentor',
  ],
  life_context: [
    'project',
    'projects',
    'work',
    'working',
    'job',
    'moving',
    'move',
    'city',
    'trip',
    'travel',
    'week',
    'month',
    'today',
    'currently',
    'exam',
    'interview',
    'situation',
  ],
  self_reflection: [
    'feel',
    'feeling',
    'noticed',
    'realize',
    'realized',
    'reflect',
    'reflection',
    'value',
    'values',
    'meaning',
    'stress',
    'anxious',
    'confident',
    'stuck',
  ],
};

const EPISTEMIC_PRIORITY_WEIGHT: Record<EpistemicType, number> = {
  user_corrected: 2.5,
  user_confirmed: 2.1,
  explicit: 1.35,
  inferred: 0.45,
};

const CONFIDENCE_WEIGHT: Record<ConfidenceLevel, number> = {
  high: 0.85,
  medium: 0.45,
  low: 0.1,
};

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isCommunicationStylePreference(assertion: UnderstandingAssertion): boolean {
  if (assertion.dimension !== 'preferences') return false;
  const combined = `${assertion.key.replace(/_/g, ' ')} ${assertion.statement}`.toLowerCase();
  return COMMUNICATION_PREFERENCE_KEYWORDS.some((kw) => combined.includes(kw));
}

function buildAssertionTokenSet(assertion: UnderstandingAssertion): {
  tokens: Set<string>;
  normalizedText: string;
} {
  const combined = [
    assertion.key.replace(/_/g, ' '),
    assertion.statement,
    assertion.contextScope ?? '',
    assertion.subjectId?.replace(/_/g, ' ') ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    tokens: new Set(tokenizeForRetrieval(combined)),
    normalizedText: combined.toLowerCase(),
  };
}

function computeLexicalOverlap(
  contentTokens: readonly string[],
  assertionTokens: ReadonlySet<string>,
  assertionNormalizedText: string,
): number {
  if (contentTokens.length === 0) return 0;
  let score = 0;

  for (const qt of contentTokens) {
    if (assertionTokens.has(qt)) {
      score += 1;
      continue;
    }
    if (qt.length >= 4) {
      // Lightweight prefix/stem overlap (e.g. "marathon" vs "marathons", "coding" vs "code")
      const stem = qt.slice(0, Math.max(4, qt.length - 2));
      if (assertionNormalizedText.includes(stem)) {
        score += 0.65;
      }
    }
  }

  return score;
}

function inferMatchedDimensions(queryTokens: readonly string[]): Set<UnderstandingDimension> {
  const matched = new Set<UnderstandingDimension>();
  if (queryTokens.length === 0) return matched;
  const tokenSet = new Set(queryTokens);

  for (const [dimension, keywords] of Object.entries(DIMENSION_INTENT_KEYWORDS) as Array<
    [UnderstandingDimension, readonly string[]]
  >) {
    if (keywords.some((kw) => tokenSet.has(kw))) {
      matched.add(dimension);
    }
  }

  return matched;
}

function computeRecencyScore(lastSupportedAt: string, nowMs: number): number {
  const ts = parseIsoMs(lastSupportedAt);
  if (!ts) return 0.1;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  if (ageDays <= 3) return 1.0;
  if (ageDays <= 14) return 0.8;
  if (ageDays <= 45) return 0.55;
  if (ageDays <= 120) return 0.3;
  return 0.12;
}

function conflictGroupKey(assertion: UnderstandingAssertion): string {
  return [
    assertion.dimension,
    assertion.subjectType,
    assertion.subjectId ?? 'self',
    assertion.key,
    (assertion.contextScope ?? '').toLowerCase().trim(),
  ].join('::');
}

function toRetrievedAssertion(assertion: UnderstandingAssertion): RetrievedUnderstandingAssertion {
  return {
    assertionId: assertion.id,
    dimension: assertion.dimension,
    statement: assertion.statement,
    epistemicType: assertion.epistemicType,
    confidence: assertion.confidence,
    status: assertion.status,
    ...(assertion.contextScope ? { contextScope: assertion.contextScope } : {}),
    evidenceMemoryIds: [...assertion.evidenceIds],
    ...(assertion.validFrom ? { validFrom: assertion.validFrom } : {}),
    lastSupportedAt: assertion.lastSupportedAt,
  };
}

/**
 * Authoritative read-only retrieval service over Personal Understanding Engine state.
 */
export class PersonalUnderstandingService {
  private readonly repository: UnderstandingRepository;
  private readonly defaultMaxResults: number;
  private readonly defaultMinScore: number;

  constructor(options: PersonalUnderstandingServiceOptions) {
    this.repository = options.repository;
    this.defaultMaxResults = Math.max(1, Math.min(25, options.defaultMaxResults ?? 8));
    this.defaultMinScore = options.defaultMinScore ?? 2.2;
  }

  public async retrieveRelevantUnderstanding(
    input: RetrieveUnderstandingOptions,
  ): Promise<UnderstandingContext> {
    const startedAt = Date.now();
    const cleanUserId = typeof input.userId === 'string' ? input.userId.trim() : '';
    if (!cleanUserId) {
      globalPueTelemetry.recordPrivacyViolation('retrieveRelevantUnderstanding: missing userId');
      throw new PersonalUnderstandingRetrievalError(
        'Authorization violation: non-empty userId is required for PUE retrieval.',
      );
    }

    const nowIso =
      input.nowIso && isValidIsoTimestamp(input.nowIso) ? input.nowIso : new Date().toISOString();
    const nowMs = parseIsoMs(nowIso) || Date.now();
    const maxResults = Math.max(1, Math.min(25, Math.trunc(input.maxResults ?? this.defaultMaxResults)));
    const minScore = input.minScore ?? this.defaultMinScore;

    const [profileRevision, settings, activeAndUncertain] = await Promise.all([
      this.repository.getProfileRevision(cleanUserId),
      this.repository.getSettings(cleanUserId),
      this.repository.getAssertions(cleanUserId, {
        includeExpired: false,
        includeRejected: false,
        includeSuperseded: false,
      }),
    ]);

    const disabledDimensions = new Set<UnderstandingDimension>(settings.disabledDimensions);
    const requestedDimensions =
      Array.isArray(input.dimensions) && input.dimensions.length > 0
        ? new Set<UnderstandingDimension>(input.dimensions)
        : null;

    // Track groups that have unresolved uncertain assertions so contradictory topics are damped
    const uncertainConflictGroups = new Set<string>();
    for (const assertion of activeAndUncertain) {
      if (assertion.userId !== cleanUserId) continue;
      if (assertion.status === 'uncertain') {
        uncertainConflictGroups.add(conflictGroupKey(assertion));
      }
    }

    const combinedQueryText = `${input.query ?? ''} ${input.intent ?? ''}`.trim();
    const rawQueryTokens = tokenizeForRetrieval(combinedQueryText);
    const contentTokens = rawQueryTokens.filter((tok) => !GREETING_ONLY_TOKENS.has(tok));
    const isBroadOrGreetingQuery = contentTokens.length === 0;
    const matchedDimensions = inferMatchedDimensions(rawQueryTokens);

    const scored: Array<{
      assertion: UnderstandingAssertion;
      score: number;
      epistemicRank: number;
      lastSupportedMs: number;
    }> = [];

    for (const assertion of activeAndUncertain) {
      if (assertion.userId !== cleanUserId) continue;

      // Exclude rejected, superseded, expired, candidate, and unresolved uncertain records
      const activeOnly: AssertionStatus = 'active';
      if (assertion.status !== activeOnly) continue;

      if (disabledDimensions.has(assertion.dimension)) continue;
      if (requestedDimensions && !requestedDimensions.has(assertion.dimension)) continue;
      if (!input.includeRestricted && assertion.sensitivity === 'restricted') continue;

      // Temporal validity gate
      const validUntilMs = parseIsoMs(assertion.validUntil);
      if (validUntilMs > 0 && validUntilMs <= nowMs) continue;

      const validFromMs = parseIsoMs(assertion.validFrom);
      if (validFromMs > nowMs + 86_400_000) continue;

      const { tokens: assertionTokens, normalizedText } = buildAssertionTokenSet(assertion);
      const lexicalOverlap = computeLexicalOverlap(
        contentTokens,
        assertionTokens,
        normalizedText,
      );
      const isCommPref = isCommunicationStylePreference(assertion);
      const hasDimAffinity =
        Boolean(requestedDimensions?.has(assertion.dimension)) ||
        matchedDimensions.has(assertion.dimension);

      // Sensitive assertions require direct query relevance unless caller explicitly scoped dimension
      if (
        assertion.sensitivity === 'sensitive' &&
        lexicalOverlap === 0 &&
        !requestedDimensions?.has(assertion.dimension)
      ) {
        continue;
      }

      // Unrelated-record exclusion gate on focused topical queries
      if (!isBroadOrGreetingQuery && !requestedDimensions) {
        const passesTopicalRelevance =
          lexicalOverlap > 0 ||
          isCommPref ||
          (assertion.dimension === 'identity' && matchedDimensions.has('identity'));

        if (!passesTopicalRelevance) {
          continue;
        }
      }

      // On pure greeting/empty queries, surface core anchors (communication style, active goals, identity)
      if (
        isBroadOrGreetingQuery &&
        !requestedDimensions &&
        !isCommPref &&
        assertion.dimension !== 'identity' &&
        assertion.dimension !== 'goals_motivations' &&
        assertion.epistemicType === 'inferred'
      ) {
        continue;
      }

      const lexicalScore =
        lexicalOverlap > 0 ? Math.min(7.5, lexicalOverlap * 2.6) : isCommPref ? 1.15 : 0;
      const dimensionScore = requestedDimensions?.has(assertion.dimension)
        ? 1.9
        : hasDimAffinity
          ? 1.35
          : 0;
      const epistemicScore = EPISTEMIC_PRIORITY_WEIGHT[assertion.epistemicType] ?? 0.4;
      const confidenceScore = CONFIDENCE_WEIGHT[assertion.confidence] ?? 0.2;
      const evidenceScore = Math.min(1.6, Math.max(1, assertion.evidenceIds.length) * 0.45);
      const recencyScore = computeRecencyScore(assertion.lastSupportedAt, nowMs);
      const contradictionPenalty = uncertainConflictGroups.has(conflictGroupKey(assertion))
        ? -1.1
        : 0;
      const sensitivityPenalty = assertion.sensitivity === 'sensitive' ? -0.35 : 0;

      const totalScore =
        lexicalScore +
        dimensionScore +
        epistemicScore +
        confidenceScore +
        evidenceScore +
        recencyScore +
        contradictionPenalty +
        sensitivityPenalty;

      // Require minimum score when filtering broad queries so low-confidence guesses drop off
      if (!requestedDimensions && !isBroadOrGreetingQuery && totalScore < minScore) {
        continue;
      }

      scored.push({
        assertion,
        score: totalScore,
        epistemicRank: EPISTEMIC_PRIORITY_WEIGHT[assertion.epistemicType] ?? 0,
        lastSupportedMs: parseIsoMs(assertion.lastSupportedAt),
      });
    }

    scored.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.001) {
        return b.score - a.score;
      }
      if (b.epistemicRank !== a.epistemicRank) {
        return b.epistemicRank - a.epistemicRank;
      }
      return b.lastSupportedMs - a.lastSupportedMs;
    });

    const selected = scored.slice(0, maxResults).map((entry) => toRetrievedAssertion(entry.assertion));

    globalPueTelemetry.recordLatency(
      'contextRetrieval',
      Date.now() - startedAt,
      'retrieveRelevantUnderstanding',
    );

    return {
      profileRevision,
      assertions: selected,
    };
  }
}
