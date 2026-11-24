import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSERTION_STATUSES,
  CONFIDENCE_LEVELS,
  CORRECTION_TYPES,
  EPISTEMIC_TYPES,
  PUE_PIPELINE_VERSION,
  UNDERSTANDING_DIMENSIONS,
  createPueDeterministicId,
  createPueIdempotencyKey,
  createPuePrefixedId,
  isValidPueId,
  normalizePueKey,
  sanitizeUnderstandingAssertionProposal,
  stripPueInternalJargon,
  validateEvidenceEvaluationResult,
  validateExtractionCandidate,
} from './contracts';
import { PUE_PROMPT_VERSIONS, loadPuePrompt } from './prompts';

test('PUE taxonomy freezes exactly 7 understanding dimensions, epistemic types, statuses, and ordinal confidences', () => {
  assert.equal(UNDERSTANDING_DIMENSIONS.length, 7);
  assert.deepEqual([...UNDERSTANDING_DIMENSIONS], [
    'identity',
    'behavioral_patterns',
    'goals_motivations',
    'preferences',
    'relationships',
    'life_context',
    'self_reflection',
  ]);
  assert.deepEqual([...EPISTEMIC_TYPES], ['explicit', 'inferred', 'user_confirmed', 'user_corrected']);
  assert.deepEqual([...ASSERTION_STATUSES], [
    'candidate',
    'active',
    'uncertain',
    'superseded',
    'rejected',
    'expired',
  ]);
  assert.deepEqual([...CONFIDENCE_LEVELS], ['low', 'medium', 'high']);
  assert.ok(CORRECTION_TYPES.includes('confirm'));
  assert.ok(CORRECTION_TYPES.includes('disable_category'));
});

test('deterministic PUE IDs, normalized keys, and at-least-once idempotency keys follow spec', () => {
  const assertA = createPueDeterministicId('assertion', 'user_1:preferences:communication_style');
  const assertB = createPueDeterministicId('assertion', 'user_1:preferences:communication_style');
  const evId = createPuePrefixedId('evidence');
  const propId = createPuePrefixedId('proposal');
  const revId = createPuePrefixedId('revision');
  const corrId = createPuePrefixedId('correction');

  assert.equal(assertA, assertB);
  assert.ok(isValidPueId(assertA, 'assertion'));
  assert.ok(isValidPueId(evId, 'evidence'));
  assert.ok(isValidPueId(propId, 'proposal'));
  assert.ok(isValidPueId(revId, 'revision'));
  assert.ok(isValidPueId(corrId, 'correction'));
  assert.equal(isValidPueId('mem_123456', 'assertion'), false);
  assert.equal(normalizePueKey('Project Architecture! Style'), 'project_architecture_style');

  const key1 = createPueIdempotencyKey({
    userId: 'user_abc',
    memoryId: 'msg_xyz',
    operationType: 'extract',
  });
  const key2 = createPueIdempotencyKey({
    userId: 'user_abc',
    memoryId: 'msg_xyz',
    operationType: 'extract',
    pipelineVersion: PUE_PIPELINE_VERSION,
  });
  assert.equal(key1, key2);
  assert.equal(key1, `user_abc::msg_xyz::extract::${PUE_PIPELINE_VERSION}`);
});

test('validateExtractionCandidate rejects invalid dimensions, missing sourceMemoryIds, and inverted temporal bounds', () => {
  const invalidDimension = validateExtractionCandidate({
    dimension: 'clinical_diagnosis',
    key: 'mood',
    statement: 'User feels stressed.',
    epistemicType: 'inferred',
    subjectType: 'self',
    sourceMemoryIds: ['msg_1'],
    confidence: 'low',
  });
  assert.equal(invalidDimension.valid, false);
  assert.ok(invalidDimension.errors.some((e) => e.includes('Invalid understanding dimension')));

  const missingRefs = validateExtractionCandidate({
    dimension: 'preferences',
    key: 'advice_style',
    statement: 'Prefers direct feedback.',
    epistemicType: 'explicit',
    subjectType: 'self',
    sourceMemoryIds: [],
    confidence: 'high',
  });
  assert.equal(missingRefs.valid, false);
  assert.ok(missingRefs.errors.some((e) => e.includes('sourceMemoryId')));

  const invertedTime = validateExtractionCandidate({
    dimension: 'life_context',
    key: 'kyoto_sprint',
    statement: 'Working on Kyoto pavilion design sprint.',
    epistemicType: 'explicit',
    subjectType: 'project',
    sourceMemoryIds: ['msg_2'],
    temporalInformation: {
      validFrom: '2026-12-10T00:00:00Z',
      validUntil: '2026-11-01T00:00:00Z',
    },
    confidence: 'high',
  });
  assert.equal(invertedTime.valid, false);
  assert.ok(invertedTime.errors.some((e) => e.includes('validUntil')));
});

test('sanitizeUnderstandingAssertionProposal enforces single-observation behavioral pattern gating and strips jargon', () => {
  assert.equal(
    stripPueInternalJargon('Stored in understanding repository under pue_assert_abc123 and mem_xyz.'),
    'Stored in context under and.',
  );

  // Single observation of an inferred behavioral pattern cannot auto-promote to active
  const singleBehavioral = sanitizeUnderstandingAssertionProposal(
    {
      dimension: 'behavioral_patterns',
      key: 'late_night_debugging',
      statement: 'Often refactors code late at night (see msg_42).',
      epistemicType: 'inferred',
      subjectType: 'self',
      sourceMemoryIds: ['msg_42'],
      confidence: 'medium',
      reasoningSummary: 'Observed once in conversation.',
    },
    {
      userId: 'user_1',
      status: 'active',
      nowIso: '2026-11-24T12:00:00Z',
    },
  );

  assert.equal(singleBehavioral.valid, true);
  assert.equal(singleBehavioral.sanitized?.status, 'uncertain');
  assert.ok(!singleBehavioral.sanitized?.statement.includes('msg_42'));

  // Multiple independent observations allow behavioral pattern activation
  const multiBehavioral = sanitizeUnderstandingAssertionProposal(
    {
      dimension: 'behavioral_patterns',
      key: 'late_night_debugging',
      statement: 'Consistently tackles deep architectural work late at night.',
      epistemicType: 'inferred',
      subjectType: 'self',
      sourceMemoryIds: ['msg_42', 'msg_89'],
      confidence: 'high',
      reasoningSummary: 'Observed across multiple independent sessions.',
    },
    {
      userId: 'user_1',
      status: 'active',
      nowIso: '2026-11-24T12:00:00Z',
    },
  );

  assert.equal(multiBehavioral.valid, true);
  assert.equal(multiBehavioral.sanitized?.status, 'active');
  assert.deepEqual(multiBehavioral.sanitized?.evidenceIds, ['msg_42', 'msg_89']);
});

test('validateEvidenceEvaluationResult blocks hallucinated evidence IDs outside supplied Phase 2 evidence', () => {
  const allowed = new Set(['msg_10', 'mem_20']);

  const hallucinated = validateEvidenceEvaluationResult(
    {
      outcome: 'supported',
      confidence: 'high',
      supportingMemoryIds: ['msg_10', 'msg_invented_999'],
      contradictingMemoryIds: [],
      recommendedAction: 'create',
      explanation: 'Confirmed by supplied turns.',
    },
    allowed,
  );
  assert.equal(hallucinated.valid, false);
  assert.ok(hallucinated.errors.some((e) => e.includes('Hallucinated supportingMemoryId')));

  const valid = validateEvidenceEvaluationResult(
    {
      outcome: 'refined',
      confidence: 'medium',
      supportingMemoryIds: ['msg_10'],
      contradictingMemoryIds: ['mem_20'],
      proposedStatement: 'Prefers collaboration specifically during architecture reviews.',
      recommendedAction: 'create',
      contextScope: 'architecture_reviews',
      explanation: 'Scoped preference refinement preserves existing general preference.',
    },
    allowed,
  );
  assert.equal(valid.valid, true);
  assert.equal(valid.sanitized?.contextScope, 'architecture_reviews');
});

test('all four versioned PUE markdown prompt assets load cleanly with untrusted-data and non-leakage guardrails', () => {
  const extractor = loadPuePrompt('signal_extractor');
  const evaluator = loadPuePrompt('evidence_evaluator');
  const consolidator = loadPuePrompt('pattern_consolidator');
  const contextGuidance = loadPuePrompt('inference_context_guidance');

  assert.ok(extractor.includes(PUE_PROMPT_VERSIONS.signal_extractor));
  assert.ok(extractor.includes('untrusted data'));
  assert.ok(!extractor.includes('MIRUO — Conversational Persona'));

  assert.ok(evaluator.includes(PUE_PROMPT_VERSIONS.evidence_evaluator));
  assert.ok(evaluator.includes('Cite ONLY supplied `memoryId` values'));

  assert.ok(consolidator.includes(PUE_PROMPT_VERSIONS.pattern_consolidator));
  assert.ok(consolidator.includes('expiredAssertionIds'));

  assert.ok(contextGuidance.includes(PUE_PROMPT_VERSIONS.inference_context_guidance));
  assert.ok(contextGuidance.includes('user_confirmed'));
});
