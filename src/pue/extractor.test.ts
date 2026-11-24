import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUE_PIPELINE_VERSION,
  createPueDeterministicId,
  createPueIdempotencyKey,
  createPuePrefixedId,
} from './contracts';
import {
  BrowserStorageUnderstandingRepository,
  InMemoryUnderstandingRepository,
  UnderstandingRepositoryError,
} from './repository';
import {
  PUE_STORAGE_KEY,
  buildCompactPueTransportSnapshot,
  mergePueSnapshots,
  parsePueRepositorySnapshot,
  serializePueSnapshot,
} from './transport';
import {
  MemoryEventAdapter,
  PueIsolationError,
  V2SnapshotMemoryEvidenceProvider,
} from './v2Adapters';
import {
  processExtractionEvent,
  runPersonalSignalExtractionWorker,
  type PersonalSignalExtractionOutput,
} from './extractorWorker';
import { MemoryController } from '../memory/controller';
import { InMemoryMemoryStoreAdapter } from '../memory/store';

test('UnderstandingRepository enforces strict userId isolation, idempotency, dead-lettering, non-duplication, and deletion', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const now = '2026-11-24T10:00:00Z';

  const propAKey = createPueIdempotencyKey({
    userId: 'user_a',
    memoryId: 'msg_101',
    operationType: 'extract',
  });
  const propAId = createPueDeterministicId('proposal', propAKey);

  await repo.createProposal({
    id: propAId,
    userId: 'user_a',
    idempotencyKey: propAKey,
    candidate: {
      dimension: 'preferences',
      key: 'feedback_style',
      statement: 'Prefers direct and practical feedback.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: ['msg_101'],
      confidence: 'high',
      reasoningSummary: 'Explicitly requested direct feedback.',
    },
    relatedMemoryIds: ['msg_101'],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
  });

  // Duplicate idempotencyKey must not create a second proposal or throw
  await repo.createProposal({
    id: createPueDeterministicId('proposal', `${propAKey}:dup`),
    userId: 'user_a',
    idempotencyKey: propAKey,
    candidate: {
      dimension: 'preferences',
      key: 'feedback_style',
      statement: 'Duplicate attempt.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: ['msg_101'],
      confidence: 'high',
      reasoningSummary: 'Duplicate attempt.',
    },
    relatedMemoryIds: ['msg_101'],
    status: 'pending',
    promptVersion: 'pue_extractor_v1',
    modelVersion: 'gemini-2.5-flash-lite',
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
  });

  assert.equal((await repo.listProposals('user_a')).length, 1);
  assert.equal((await repo.listProposals('user_b')).length, 0);
  assert.equal(
    (await repo.getProposalByIdempotencyKey('user_a', propAKey))?.id,
    propAId,
  );
  assert.equal(await repo.getProposalByIdempotencyKey('user_b', propAKey), null);

  // Dead-letter status update stays isolated to user_a
  await repo.markProposalStatus('user_a', propAId, 'dead_letter', {
    failureReason: 'Transient upstream error',
    incrementRetry: true,
    nowIso: '2026-11-24T10:01:00Z',
  });
  const deadA = await repo.listDeadLetterProposals('user_a');
  assert.equal(deadA.length, 1);
  assert.equal(deadA[0].retryCount, 1);
  assert.equal((await repo.listDeadLetterProposals('user_b')).length, 0);

  // Cross-user commit must fail atomically without incrementing revision
  const assertAId = createPueDeterministicId('assertion', 'user_a:preferences:feedback_style');
  await assert.rejects(
    () =>
      repo.commitChanges('user_b', {
        reason: 'Cross-user injection attempt',
        upsertedAssertions: [
          {
            id: assertAId,
            userId: 'user_a',
            dimension: 'preferences',
            subjectType: 'self',
            key: 'feedback_style',
            statement: 'Prefers direct feedback.',
            epistemicType: 'explicit',
            status: 'active',
            confidence: 'high',
            firstObservedAt: now,
            lastSupportedAt: now,
            evidenceIds: ['msg_101'],
            sensitivity: 'normal',
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    UnderstandingRepositoryError,
  );
  assert.equal(await repo.getProfileRevision('user_b'), 0);

  // Reject v2 transcript duplication inside v3 assertion value
  await assert.rejects(
    () =>
      repo.commitChanges('user_a', {
        reason: 'Attempt transcript duplication',
        upsertedAssertions: [
          {
            id: assertAId,
            userId: 'user_a',
            dimension: 'preferences',
            subjectType: 'self',
            key: 'feedback_style',
            statement: 'Prefers direct feedback.',
            value: { conversationContent: 'Full raw v2 transcript copied here' },
            epistemicType: 'explicit',
            status: 'active',
            confidence: 'high',
            firstObservedAt: now,
            lastSupportedAt: now,
            evidenceIds: ['msg_101'],
            sensitivity: 'normal',
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    UnderstandingRepositoryError,
  );

  // Valid commits for user_a and user_b stay isolated
  const revA = await repo.commitChanges('user_a', {
    reason: 'Commit explicit preference',
    nowIso: '2026-11-24T10:02:00Z',
    upsertedAssertions: [
      {
        id: assertAId,
        userId: 'user_a',
        dimension: 'preferences',
        subjectType: 'self',
        key: 'feedback_style',
        statement: 'Prefers direct and practical feedback.',
        epistemicType: 'explicit',
        status: 'active',
        confidence: 'high',
        firstObservedAt: now,
        lastSupportedAt: now,
        evidenceIds: ['msg_101'],
        sensitivity: 'normal',
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ],
    addedEvidence: [
      {
        id: createPuePrefixedId('evidence', 'user_a:msg_101'),
        assertionId: assertAId,
        userId: 'user_a',
        memoryId: 'msg_101',
        role: 'supporting',
        observedAt: now,
        sourceType: 'conversation',
        createdAt: now,
      },
    ],
  });
  assert.equal(revA.revisionNumber, 1);

  const assertBId = createPueDeterministicId('assertion', 'user_b:identity:role');
  await repo.commitChanges('user_b', {
    reason: 'Commit user_b identity',
    nowIso: '2026-11-24T10:02:00Z',
    upsertedAssertions: [
      {
        id: assertBId,
        userId: 'user_b',
        dimension: 'identity',
        subjectType: 'self',
        key: 'role',
        statement: 'Works as a structural engineer.',
        epistemicType: 'explicit',
        status: 'active',
        confidence: 'high',
        firstObservedAt: now,
        lastSupportedAt: now,
        evidenceIds: ['msg_201'],
        sensitivity: 'normal',
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ],
  });

  assert.equal((await repo.getAssertions('user_a')).length, 1);
  assert.equal((await repo.getAssertions('user_b')).length, 1);
  assert.equal((await repo.getAssertions('user_b'))[0].id, assertBId);

  // Full deletion propagation for user_a leaves user_b completely intact
  const deleted = await repo.deleteUserUnderstanding('user_a');
  assert.equal(deleted.deletedAssertions, 1);
  assert.equal(deleted.deletedEvidence, 1);
  assert.equal(deleted.deletedProposals, 1);
  assert.equal((await repo.getAssertions('user_a')).length, 0);
  assert.equal((await repo.getProfileRevision('user_a')), 0);
  assert.equal((await repo.getAssertions('user_b')).length, 1);
  assert.equal(await repo.getProfileRevision('user_b'), 1);
});

test('Portable PUE transport merger, compactor, and BrowserStorageUnderstandingRepository use dedicated key miruo_v3_pue_v1', async () => {
  assert.equal(PUE_STORAGE_KEY, 'miruo_v3_pue_v1');

  const storageMap = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
  };

  try {
    const browserRepo = new BrowserStorageUnderstandingRepository();
    const now = '2026-11-24T11:00:00Z';
    const assertId = createPueDeterministicId('assertion', 'user_1:identity:craft');

    await browserRepo.commitChanges('user_1', {
      reason: 'Initial identity assertion',
      nowIso: now,
      upsertedAssertions: [
        {
          id: assertId,
          userId: 'user_1',
          dimension: 'identity',
          subjectType: 'self',
          key: 'craft',
          statement: 'Designs minimalist software tools.',
          epistemicType: 'explicit',
          status: 'active',
          confidence: 'high',
          firstObservedAt: now,
          lastSupportedAt: now,
          evidenceIds: ['msg_1'],
          sensitivity: 'normal',
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    assert.ok(storageMap.has(PUE_STORAGE_KEY));
    const rehydrated = new BrowserStorageUnderstandingRepository();
    const assertions = await rehydrated.getAssertions('user_1');
    assert.equal(assertions.length, 1);
    assert.equal(assertions[0].statement, 'Designs minimalist software tools.');

    // Merge snapshots preserves higher-priority rejected status over stale candidate
    const baseSnap = parsePueRepositorySnapshot(storageMap.get(PUE_STORAGE_KEY) ?? null);
    const rejectedRepo = new InMemoryUnderstandingRepository(baseSnap);
    await rejectedRepo.applyCorrection({
      userId: 'user_1',
      assertionId: assertId,
      correctionType: 'reject',
      reason: 'User rejected this claim',
      nowIso: '2026-11-24T11:05:00Z',
    });

    const merged = mergePueSnapshots(baseSnap, rejectedRepo.readSnapshot());
    assert.equal(merged.users.user_1.assertions[assertId].status, 'rejected');

    const serialized = serializePueSnapshot(merged);
    const compact = buildCompactPueTransportSnapshot(parsePueRepositorySnapshot(serialized), 2048);
    assert.ok(JSON.stringify(compact).length <= 2048 || Object.keys(compact.users.user_1.proposals).length === 0);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test('V2SnapshotMemoryEvidenceProvider performs read-only L0-L2 lookup and enforces user/session isolation', async () => {
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const expChat = controller.appendExperience({
    sessionId: 'sess_user_a',
    channel: 'chat',
    role: 'user',
    content: 'I prefer concise, practical architecture critiques over long theory.',
    occurredAt: '2026-11-20T09:00:00Z',
  });
  const expVoice = controller.appendExperience({
    sessionId: 'sess_user_a',
    channel: 'live',
    role: 'user',
    content: 'My goal this quarter is shipping the PUE milestone cleanly.',
    occurredAt: '2026-11-22T15:00:00Z',
  });
  const expRestricted = controller.appendExperience({
    sessionId: 'sess_user_a',
    channel: 'chat',
    role: 'user',
    content: 'Restricted private medical note.',
    occurredAt: '2026-11-22T16:00:00Z',
  });
  const expOtherSession = controller.appendExperience({
    sessionId: 'sess_user_b',
    channel: 'chat',
    role: 'user',
    content: 'User B secret session note about photography.',
    occurredAt: '2026-11-23T10:00:00Z',
  });

  const { record: memPref } = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'advice_style',
      entities: ['architecture'],
      topics: ['concise', 'practical'],
      occurredAt: '2026-11-20T09:00:00Z',
      importance: 0.9,
      confidence: 0.95,
      summary: 'Prefers concise, practical architecture critiques.',
      content: 'Prefers concise, practical architecture critiques over long theory.',
      sourceRefs: [expChat.id],
      provenanceType: 'explicit_statement',
    },
    '2026-11-20T09:00:05Z',
  );

  const { record: memRestricted } = controller.commitMemoryProposal(
    {
      type: 'semantic',
      category: 'identity',
      subcategory: 'health',
      entities: ['medical'],
      topics: ['health'],
      occurredAt: '2026-11-22T16:00:00Z',
      importance: 0.5,
      confidence: 0.8,
      sensitivity: 'restricted',
      summary: 'Restricted medical detail.',
      content: 'Restricted private medical note.',
      sourceRefs: [expRestricted.id],
    },
    '2026-11-22T16:00:05Z',
  );

  const snapshotBefore = JSON.stringify(v2Adapter.readSnapshot());

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_a',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_user_a']),
  });

  // Search matching preference memory & L0 voice fallback
  const prefResults = await evidenceProvider.searchEvidence(
    'user_a',
    'architecture feedback style',
    { dimensions: ['preferences'], limit: 5 },
  );
  assert.ok(prefResults.some((item) => item.memoryId === memPref.metadata.id));
  assert.equal(prefResults.some((item) => item.memoryId === expOtherSession.id), false);

  const voiceFallback = await evidenceProvider.searchEvidence(
    'user_a',
    'shipping PUE milestone goal',
    { dimensions: ['goals_motivations'], limit: 5 },
  );
  const voiceItem = voiceFallback.find((item) => item.memoryId === expVoice.id);
  assert.ok(voiceItem);
  assert.equal(voiceItem.sourceType, 'voice_transcript');

  // getEvidenceByIds returns valid records, blocks restricted & other-session records
  const byIds = await evidenceProvider.getEvidenceByIds('user_a', [
    expChat.id,
    memPref.metadata.id,
    memRestricted.metadata.id,
    expOtherSession.id,
  ]);
  assert.deepEqual(
    byIds.map((e) => e.memoryId),
    [expChat.id, memPref.metadata.id],
  );

  // Cross-user access must throw PueIsolationError
  await assert.rejects(
    () => evidenceProvider.searchEvidence('user_b', 'anything'),
    PueIsolationError,
  );

  // Verify v2 snapshot remained strictly unmodified (read-only guarantee)
  assert.equal(JSON.stringify(v2Adapter.readSnapshot()), snapshotBefore);
});

test('MemoryEventAdapter + PersonalSignalExtractionWorker handle trivial banter, explicit vs inferred, clinical guardrails, and idempotent retries', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);
  const eventAdapter = new MemoryEventAdapter({ repository: repo });

  const banterExp = controller.appendExperience({
    sessionId: 'sess_1',
    channel: 'chat',
    role: 'user',
    content: 'Hey, thanks!',
    occurredAt: '2026-11-24T12:00:00Z',
  });

  const richExp = controller.appendExperience({
    sessionId: 'sess_1',
    channel: 'chat',
    role: 'user',
    content:
      'I am a product designer in Tokyo, and I prefer visual diagrams over walls of text. Lately I keep restarting my side project because I worry about shipping something imperfect.',
    occurredAt: '2026-11-24T12:05:00Z',
  });

  let llmCallCount = 0;
  const llmCaller = async (): Promise<string> => {
    llmCallCount += 1;
    return JSON.stringify({
      candidates: [
        {
          dimension: 'identity',
          key: 'profession_location',
          statement: 'Works as a product designer based in Tokyo (see msg_fake).',
          epistemicType: 'explicit',
          subjectType: 'self',
          sourceMemoryIds: [richExp.id],
          confidence: 'high',
          reasoningSummary: 'Directly stated role and city.',
        },
        {
          dimension: 'goals_motivations',
          key: 'perfectionism_hesitation',
          statement: 'Hesitates to ship side projects due to fear of imperfection.',
          epistemicType: 'explicit', // Should be normalized to 'inferred' because goalState is inferred_motivation
          subjectType: 'self',
          goalState: 'inferred_motivation',
          sourceMemoryIds: [richExp.id],
          confidence: 'medium',
          reasoningSummary: 'Inferred motivation behind restarting project.',
        },
        {
          dimension: 'behavioral_patterns',
          key: 'clinical_issue',
          statement: 'Shows signs of clinical depression and obsessive-compulsive disorder.',
          epistemicType: 'inferred',
          subjectType: 'self',
          sourceMemoryIds: [richExp.id],
          confidence: 'low',
          reasoningSummary: 'Unsupported clinical diagnosis.',
        },
        {
          dimension: 'preferences',
          key: 'hallucinated_ref_claim',
          statement: 'Likes audio-only explanations.',
          epistemicType: 'explicit',
          subjectType: 'self',
          sourceMemoryIds: ['msg_invented_999'],
          confidence: 'medium',
          reasoningSummary: 'Invented reference.',
        },
      ],
    });
  };

  // 1. Trivial banter yields empty candidates without invoking LLM
  const banterResult = await runPersonalSignalExtractionWorker(
    {
      userId: 'user_1',
      memoryId: banterExp.id,
      conversationContent: banterExp.content,
      occurredAt: banterExp.occurredAt,
      taxonomyVersion: PUE_PIPELINE_VERSION,
    },
    { llmCaller, repository: repo },
  );
  assert.equal(banterResult.result.candidates.length, 0);
  assert.equal(banterResult.proposals.length, 0);
  assert.equal(llmCallCount, 0);

  // 2. Event ingestion + extraction persists normalized proposals ONLY (never writes active assertions)
  const pendingEvents = await eventAdapter.collectPendingEventsFromSnapshot(
    'user_1',
    v2Adapter.readSnapshot(),
    { sessionIds: new Set(['sess_1']) },
  );
  assert.equal(pendingEvents.length, 2);

  const outputs: PersonalSignalExtractionOutput[] = [];
  const ingestion = await eventAdapter.dispatchCompletedEvents(
    'user_1',
    [
      { type: 'experience_recorded', userId: 'user_1', experience: banterExp },
      { type: 'experience_recorded', userId: 'user_1', experience: richExp },
    ],
    async (normalizedEvent) => {
      const out = await processExtractionEvent(normalizedEvent, {
        repository: repo,
        llmCaller,
        nowIso: '2026-11-24T12:05:10Z',
      });
      outputs.push(out);
    },
    { nowIso: '2026-11-24T12:05:10Z' },
  );

  assert.equal(ingestion.dispatched.length, 2);
  assert.equal(llmCallCount, 1);

  const richOutput = outputs[1];
  assert.equal(richOutput.proposals.length, 2);
  assert.equal(richOutput.rejectedCandidateReasons.length, 2);

  const storedProposals = await repo.listProposals('user_1');
  assert.equal(storedProposals.length, 2);
  assert.ok(storedProposals.every((p) => p.status === 'pending'));

  const identityProp = storedProposals.find((p) => p.candidate.dimension === 'identity');
  const goalProp = storedProposals.find((p) => p.candidate.dimension === 'goals_motivations');
  assert.ok(identityProp);
  assert.equal(identityProp.candidate.epistemicType, 'explicit');
  assert.ok(!identityProp.candidate.statement.includes('msg_fake'));
  assert.deepEqual(identityProp.candidate.sourceMemoryIds, [richExp.id]);

  assert.ok(goalProp);
  assert.equal(goalProp.candidate.epistemicType, 'inferred');

  // Critical boundary: extraction worker NEVER writes active profile assertions directly
  assert.equal((await repo.getAssertions('user_1')).length, 0);

  // 3. Re-delivering the exact same v2 events must be skipped idempotently (0 extra LLM calls, 0 duplicate proposals)
  const retryIngestion = await eventAdapter.dispatchCompletedEvents(
    'user_1',
    [
      { type: 'experience_recorded', userId: 'user_1', experience: banterExp },
      { type: 'experience_recorded', userId: 'user_1', experience: richExp },
    ],
    async (normalizedEvent) => {
      await processExtractionEvent(normalizedEvent, {
        repository: repo,
        llmCaller,
      });
    },
    { nowIso: '2026-11-24T12:06:00Z' },
  );

  assert.equal(retryIngestion.dispatched.length, 0);
  assert.deepEqual(retryIngestion.skippedDuplicates, [banterExp.id, richExp.id]);
  assert.equal(llmCallCount, 1);
  assert.equal((await repo.listProposals('user_1')).length, 2);

  // Also test direct processExtractionEvent retry bypassing checkpoint
  const directRetry = await processExtractionEvent(pendingEvents[1], {
    repository: repo,
    llmCaller,
  });
  assert.equal(directRetry.proposals.length, 0);
  assert.equal(directRetry.skippedDuplicateProposals.length, 2);
  assert.equal(llmCallCount, 1);
});
