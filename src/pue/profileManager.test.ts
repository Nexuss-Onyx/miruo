import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUE_PIPELINE_VERSION,
  createPueDeterministicId,
  createPueIdempotencyKey,
} from './contracts';
import {
  EvidenceEvaluationWorkerError,
  runEvidenceEvaluationWorker,
} from './evaluatorWorker';
import { runPersonalSignalExtractionWorker } from './extractorWorker';
import {
  ProfileManagerError,
  UnderstandingProfileManager,
} from './profileManager';
import { InMemoryUnderstandingRepository } from './repository';
import { V2SnapshotMemoryEvidenceProvider } from './v2Adapters';
import { MemoryController } from '../memory/controller';
import { InMemoryMemoryStoreAdapter } from '../memory/store';

test('EvidenceEvaluationWorker rejects hallucinated memoryIds and unknown targetAssertionIds', async () => {
  const candidate = {
    dimension: 'identity' as const,
    key: 'profession',
    statement: 'Works as a systems architect.',
    epistemicType: 'explicit' as const,
    subjectType: 'self' as const,
    sourceMemoryIds: ['msg_10'],
    confidence: 'high' as const,
    reasoningSummary: 'Stated in conversation.',
  };

  // Hallucinated supportingMemoryId
  await assert.rejects(
    () =>
      runEvidenceEvaluationWorker(
        {
          candidate,
          historicalEvidence: [{ memoryId: 'msg_10', content: 'I am a systems architect.' }],
          existingAssertions: [],
        },
        {
          llmCaller: async () =>
            JSON.stringify({
              outcome: 'supported',
              confidence: 'high',
              supportingMemoryIds: ['msg_10', 'msg_hallucinated_999'],
              contradictingMemoryIds: [],
              recommendedAction: 'create',
              explanation: 'Supported by conversation.',
            }),
        },
      ),
    EvidenceEvaluationWorkerError,
  );

  // Hallucinated targetAssertionId
  await assert.rejects(
    () =>
      runEvidenceEvaluationWorker(
        {
          candidate,
          historicalEvidence: [{ memoryId: 'msg_10', content: 'I am a systems architect.' }],
          existingAssertions: [],
        },
        {
          llmCaller: async () =>
            JSON.stringify({
              outcome: 'duplicate',
              confidence: 'high',
              supportingMemoryIds: ['msg_10'],
              contradictingMemoryIds: [],
              recommendedAction: 'no_change',
              targetAssertionId: 'pue_assert_nonexistent',
              explanation: 'Matches existing assertion.',
            }),
        },
      ),
    EvidenceEvaluationWorkerError,
  );

  // Anti-false-certainty: insufficient_evidence coerces create -> retain_uncertain
  const clamped = await runEvidenceEvaluationWorker(
    {
      candidate: {
        ...candidate,
        dimension: 'goals_motivations',
        epistemicType: 'inferred',
        key: 'hidden_motive',
        statement: 'May want to switch careers.',
      },
      historicalEvidence: [{ memoryId: 'msg_10', content: 'Long day at work.' }],
      existingAssertions: [],
    },
    {
      llmCaller: async () =>
        JSON.stringify({
          outcome: 'insufficient_evidence',
          confidence: 'high',
          supportingMemoryIds: [],
          contradictingMemoryIds: [],
          recommendedAction: 'create',
          explanation: 'Only a single tired remark.',
        }),
    },
  );
  assert.equal(clamped.recommendedAction, 'retain_uncertain');
  assert.equal(clamped.confidence, 'medium');
});

test('UnderstandingProfileManager promotes explicit identity with direct provenance and creates reference-only UnderstandingEvidence', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const exp = controller.appendExperience({
    sessionId: 'sess_1',
    channel: 'chat',
    role: 'user',
    content: 'I am a computational designer based in Kyoto.',
    occurredAt: '2026-11-24T09:00:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_1']),
  });

  const extraction = await runPersonalSignalExtractionWorker(
    {
      userId: 'user_1',
      memoryId: exp.id,
      conversationContent: exp.content,
      occurredAt: exp.occurredAt,
      taxonomyVersion: PUE_PIPELINE_VERSION,
    },
    {
      repository: repo,
      nowIso: '2026-11-24T09:00:05Z',
      llmCaller: async () =>
        JSON.stringify({
          candidates: [
            {
              dimension: 'identity',
              key: 'profession_and_city',
              statement: 'Works as a computational designer based in Kyoto.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [exp.id],
              confidence: 'high',
              reasoningSummary: 'Explicitly stated profession and location.',
            },
          ],
        }),
    },
  );
  assert.equal(extraction.proposals.length, 1);
  assert.equal(await repo.getProfileRevision('user_1'), 0);

  const profileManager = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [exp.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Directly stated in user message.',
      }),
  });

  const update = await profileManager.evaluateAndApply('user_1', extraction.proposals[0].id, {
    nowIso: '2026-11-24T09:00:10Z',
  });

  assert.equal(update.appliedAction, 'created');
  assert.equal(update.assertion?.status, 'active');
  assert.equal(update.assertion?.epistemicType, 'explicit');
  assert.equal(update.revision?.revisionNumber, 1);
  assert.equal(update.addedEvidenceCount, 1);

  const evidenceLinks = await repo.getEvidenceForAssertion('user_1', update.assertion!.id);
  assert.equal(evidenceLinks.length, 1);
  assert.equal(evidenceLinks[0].memoryId, exp.id);
  assert.equal(evidenceLinks[0].role, 'supporting');
  assert.equal('content' in evidenceLinks[0], false);
});

test('UnderstandingProfileManager gates single behavioral_patterns observation to uncertain and promotes on second independent observation', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const exp1 = controller.appendExperience({
    sessionId: 'sess_bp',
    channel: 'chat',
    role: 'user',
    content: 'I ended up refactoring the whole module at 1am again.',
    occurredAt: '2026-11-20T01:00:00Z',
  });
  const exp2 = controller.appendExperience({
    sessionId: 'sess_bp',
    channel: 'live',
    role: 'user',
    content: 'Did another midnight deep-dive refactor to get the state machine clean.',
    occurredAt: '2026-11-23T01:30:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_bp']),
  });

  const makeProposal = async (memoryId: string, nowIso: string) => {
    const key = `${createPueIdempotencyKey({ userId: 'user_1', memoryId, operationType: 'extract' })}::behavioral_patterns::late_night_refactoring`;
    const propId = createPueDeterministicId('proposal', key);
    await repo.createProposal({
      id: propId,
      userId: 'user_1',
      idempotencyKey: key,
      candidate: {
        dimension: 'behavioral_patterns',
        key: 'late_night_refactoring',
        statement: 'Frequently performs deep refactoring late at night.',
        epistemicType: 'inferred',
        subjectType: 'self',
        sourceMemoryIds: [memoryId],
        confidence: 'medium',
        reasoningSummary: 'Observed late-night refactoring session.',
      },
      relatedMemoryIds: [memoryId],
      status: 'pending',
      promptVersion: 'pue_extractor_v1',
      modelVersion: 'gemini-2.5-flash-lite',
      retryCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    return propId;
  };

  const prop1Id = await makeProposal(exp1.id, '2026-11-20T01:05:00Z');
  const manager1 = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported', // Even if LLM claims supported, single behavioral observation must be gated!
        confidence: 'high',
        supportingMemoryIds: [exp1.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Single late-night remark.',
      }),
  });

  const res1 = await manager1.evaluateAndApply('user_1', prop1Id, {
    nowIso: '2026-11-20T01:05:10Z',
  });
  assert.equal(res1.appliedAction, 'retained_uncertain');
  assert.equal(res1.assertion?.status, 'uncertain');
  assert.equal(res1.assertion?.epistemicType, 'inferred');

  // Second independent observation promotes uncertain -> active
  const prop2Id = await makeProposal(exp2.id, '2026-11-23T01:35:00Z');
  const manager2 = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [exp1.id, exp2.id],
        contradictingMemoryIds: [],
        recommendedAction: 'update',
        targetAssertionId: res1.assertion!.id,
        explanation: 'Confirmed across two independent sessions.',
      }),
  });

  const res2 = await manager2.evaluateAndApply('user_1', prop2Id, {
    nowIso: '2026-11-23T01:35:10Z',
  });
  assert.equal(res2.appliedAction, 'updated');
  assert.equal(res2.assertion?.status, 'active');
  assert.equal(res2.assertion?.evidenceIds.length, 2);
  assert.equal(await repo.getProfileRevision('user_1'), 2);
});

test('UnderstandingProfileManager blocks silent reactivation of rejected assertions, deduplicates repeats, and handles unsupported/failure retries', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const exp1 = controller.appendExperience({
    sessionId: 'sess_guard',
    channel: 'chat',
    role: 'user',
    content: 'Maybe I like overly verbose step-by-step tutorials.',
    occurredAt: '2026-11-21T10:00:00Z',
  });
  const exp2 = controller.appendExperience({
    sessionId: 'sess_guard',
    channel: 'chat',
    role: 'user',
    content: 'Please keep responses concise and direct.',
    occurredAt: '2026-11-22T10:00:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_guard']),
  });

  const manager = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    maxRetries: 2,
  });

  // 1. Unsupported inference with no evidence stays uncommitted
  const unsupportedKey = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp1.id, operationType: 'extract' })}::goals_motivations::unbacked_motive`;
  const unsupportedPropId = createPueDeterministicId('proposal', unsupportedKey);
  await repo.createProposal({
    id: unsupportedPropId,
    userId: 'user_1',
    idempotencyKey: unsupportedKey,
    candidate: {
      dimension: 'goals_motivations',
      key: 'unbacked_motive',
      statement: 'Wants to become a manager.',
      epistemicType: 'inferred',
      subjectType: 'self',
      goalState: 'inferred_motivation',
      sourceMemoryIds: [exp1.id],
      confidence: 'low',
      reasoningSummary: 'Weak speculative guess.',
    },
    relatedMemoryIds: [exp1.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-21T10:01:00Z',
    updatedAt: '2026-11-21T10:01:00Z',
  });

  const unsupportedRes = await manager.evaluateAndApply('user_1', unsupportedPropId, {
    nowIso: '2026-11-21T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'insufficient_evidence',
        confidence: 'low',
        supportingMemoryIds: [],
        contradictingMemoryIds: [],
        recommendedAction: 'no_change',
        explanation: 'No supporting evidence in conversation.',
      }),
  });
  assert.equal(unsupportedRes.appliedAction, 'no_change');
  assert.equal(unsupportedRes.assertion, null);
  assert.equal(await repo.getProfileRevision('user_1'), 0);

  // 2. Commit preference, then reject it, then verify repeated extraction is blocked
  const prefKey1 = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp1.id, operationType: 'extract' })}::preferences::explanation_depth`;
  const prefProp1 = createPueDeterministicId('proposal', prefKey1);
  await repo.createProposal({
    id: prefProp1,
    userId: 'user_1',
    idempotencyKey: prefKey1,
    candidate: {
      dimension: 'preferences',
      key: 'explanation_depth',
      statement: 'Prefers overly verbose tutorials.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [exp1.id],
      confidence: 'medium',
      reasoningSummary: 'Tentative statement.',
    },
    relatedMemoryIds: [exp1.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-21T10:02:00Z',
    updatedAt: '2026-11-21T10:02:00Z',
  });

  const createdPref = await manager.evaluateAndApply('user_1', prefProp1, {
    nowIso: '2026-11-21T10:02:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'medium',
        supportingMemoryIds: [exp1.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Supported by message.',
      }),
  });
  assert.equal(createdPref.appliedAction, 'created');
  const prefAssertionId = createdPref.assertion!.id;

  // User rejects the assertion
  await manager.correct({
    userId: 'user_1',
    assertionId: prefAssertionId,
    correctionType: 'reject',
    reason: 'User rejected verbose tutorial preference',
    nowIso: '2026-11-21T10:05:00Z',
  });

  // Repeated extraction for the same key must NOT reactivate the rejected assertion
  const prefKey2 = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp2.id, operationType: 'extract' })}::preferences::explanation_depth`;
  const prefProp2 = createPueDeterministicId('proposal', prefKey2);
  await repo.createProposal({
    id: prefProp2,
    userId: 'user_1',
    idempotencyKey: prefKey2,
    candidate: {
      dimension: 'preferences',
      key: 'explanation_depth',
      statement: 'Prefers overly verbose tutorials.',
      epistemicType: 'inferred',
      subjectType: 'self',
      sourceMemoryIds: [exp2.id],
      confidence: 'medium',
      reasoningSummary: 'Repeated extraction.',
    },
    relatedMemoryIds: [exp2.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-22T10:01:00Z',
    updatedAt: '2026-11-22T10:01:00Z',
  });

  let evaluatorCalledForRejected = false;
  const blockedRes = await manager.evaluateAndApply('user_1', prefProp2, {
    nowIso: '2026-11-22T10:01:05Z',
    llmCaller: async () => {
      evaluatorCalledForRejected = true;
      return '{}';
    },
  });
  assert.equal(blockedRes.appliedAction, 'blocked_rejected');
  assert.equal(evaluatorCalledForRejected, false);
  const allIncludingRejected = await repo.getAssertions('user_1', { includeRejected: true });
  assert.equal(allIncludingRejected.find((a) => a.id === prefAssertionId)?.status, 'rejected');

  // 3. Deduplication & atomic revision bump on active assertion
  const conciseKey1 = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp2.id, operationType: 'extract' })}::preferences::concise_style`;
  const conciseProp1 = createPueDeterministicId('proposal', conciseKey1);
  await repo.createProposal({
    id: conciseProp1,
    userId: 'user_1',
    idempotencyKey: conciseKey1,
    candidate: {
      dimension: 'preferences',
      key: 'concise_style',
      statement: 'Prefers concise and direct responses.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [exp2.id],
      confidence: 'high',
      reasoningSummary: 'Directly stated.',
    },
    relatedMemoryIds: [exp2.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-22T10:02:00Z',
    updatedAt: '2026-11-22T10:02:00Z',
  });

  const conciseRes = await manager.evaluateAndApply('user_1', conciseProp1, {
    nowIso: '2026-11-22T10:02:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [exp2.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Explicit user preference.',
      }),
  });
  assert.equal(conciseRes.appliedAction, 'created');
  const revBeforeDup = await repo.getProfileRevision('user_1');

  const conciseKeyDup = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp1.id, operationType: 'extract' })}::preferences::concise_style`;
  const concisePropDup = createPueDeterministicId('proposal', conciseKeyDup);
  await repo.createProposal({
    id: concisePropDup,
    userId: 'user_1',
    idempotencyKey: conciseKeyDup,
    candidate: {
      dimension: 'preferences',
      key: 'concise_style',
      statement: 'Likes concise direct answers.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [exp1.id],
      confidence: 'high',
      reasoningSummary: 'Duplicate confirmation.',
    },
    relatedMemoryIds: [exp1.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-22T10:03:00Z',
    updatedAt: '2026-11-22T10:03:00Z',
  });

  const dupRes = await manager.evaluateAndApply('user_1', concisePropDup, {
    nowIso: '2026-11-22T10:03:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'duplicate',
        confidence: 'high',
        supportingMemoryIds: [exp1.id],
        contradictingMemoryIds: [],
        recommendedAction: 'no_change',
        targetAssertionId: conciseRes.assertion!.id,
        explanation: 'Matches existing preference; attaches additional supporting evidence.',
      }),
  });
  assert.equal(dupRes.appliedAction, 'deduplicated');
  assert.equal((await repo.getAssertions('user_1')).length, 1);
  assert.equal(await repo.getProfileRevision('user_1'), revBeforeDup + 1);

  // 4. Hallucinated evaluation failure increments retry and dead-letters after maxRetries without bumping revision
  const failKey = `${createPueIdempotencyKey({ userId: 'user_1', memoryId: exp2.id, operationType: 'extract' })}::identity::fail_case`;
  const failPropId = createPueDeterministicId('proposal', failKey);
  await repo.createProposal({
    id: failPropId,
    userId: 'user_1',
    idempotencyKey: failKey,
    candidate: {
      dimension: 'identity',
      key: 'fail_case',
      statement: 'Has a background in industrial design.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [exp2.id],
      confidence: 'high',
      reasoningSummary: 'Test failure handling.',
    },
    relatedMemoryIds: [exp2.id],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: '2026-11-22T10:04:00Z',
    updatedAt: '2026-11-22T10:04:00Z',
  });

  const revBeforeFail = await repo.getProfileRevision('user_1');
  const hallucinatedCaller = async () =>
    JSON.stringify({
      outcome: 'supported',
      confidence: 'high',
      supportingMemoryIds: ['msg_invented_123'],
      contradictingMemoryIds: [],
      recommendedAction: 'create',
      explanation: 'Invented reference.',
    });

  await assert.rejects(
    () => manager.evaluateAndApply('user_1', failPropId, { llmCaller: hallucinatedCaller }),
    EvidenceEvaluationWorkerError,
  );
  assert.equal((await repo.getProposalById('user_1', failPropId))?.status, 'pending');
  assert.equal((await repo.getProposalById('user_1', failPropId))?.retryCount, 1);

  await assert.rejects(
    () => manager.evaluateAndApply('user_1', failPropId, { llmCaller: hallucinatedCaller }),
    EvidenceEvaluationWorkerError,
  );
  const deadLetters = await repo.listDeadLetterProposals('user_1');
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0].id, failPropId);
  assert.equal(await repo.getProfileRevision('user_1'), revBeforeFail);

  // Cross-user evaluateAndApply rejected cleanly
  await assert.rejects(
    () => manager.evaluateAndApply('user_2', conciseProp1),
    ProfileManagerError,
  );
});
