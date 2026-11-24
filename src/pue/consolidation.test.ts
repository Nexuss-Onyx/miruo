import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUE_PIPELINE_VERSION,
  createPueDeterministicId,
  createPueIdempotencyKey,
} from './contracts';
import { runPatternConsolidationWorker } from './consolidatorWorker';
import { PueBackgroundCoordinator } from './coordinator';
import {
  AssertionLifecycleError,
  expireStaleAssertions,
  resolveDualTimeline,
  transitionAssertion,
  transitionGoalAssertion,
} from './lifecycle';
import { UnderstandingProfileManager } from './profileManager';
import { InMemoryUnderstandingRepository } from './repository';
import {
  V2SnapshotMemoryEvidenceProvider,
  type MemoryEvidenceProvider,
} from './v2Adapters';
import { MemoryController } from '../memory/controller';
import { InMemoryMemoryStoreAdapter } from '../memory/store';

test('Lifecycle state machine preserves dual-timeline semantics and blocks silent rejected reactivation', () => {
  const timeline = resolveDualTimeline({
    occurredAt: '2026-10-01T10:00:00Z',
    recordedAt: '2026-10-01T10:00:05Z',
    firstObservedAt: '2026-10-01T10:01:00Z',
    lastSupportedAt: '2026-10-05T10:00:00Z',
    validFrom: '2026-10-01T10:00:00Z',
    nowIso: '2026-10-05T10:00:00Z',
  });
  assert.equal(timeline.occurredAt, '2026-10-01T10:00:00Z');
  assert.equal(timeline.recordedAt, '2026-10-01T10:00:05Z');
  assert.equal(timeline.firstObservedAt, '2026-10-01T10:01:00Z');
  assert.equal(timeline.lastSupportedAt, '2026-10-05T10:00:00Z');

  assert.throws(
    () =>
      resolveDualTimeline({
        validFrom: '2026-11-10T00:00:00Z',
        validUntil: '2026-11-01T00:00:00Z',
      }),
    AssertionLifecycleError,
  );

  const rejectedAssertion = {
    id: 'pue_assert_rej1',
    userId: 'user_1',
    dimension: 'preferences' as const,
    subjectType: 'self' as const,
    key: 'tone',
    statement: 'Prefers formal tone.',
    epistemicType: 'inferred' as const,
    status: 'rejected' as const,
    confidence: 'medium' as const,
    firstObservedAt: '2026-10-01T00:00:00Z',
    lastSupportedAt: '2026-10-01T00:00:00Z',
    evidenceIds: ['msg_1'],
    sensitivity: 'normal' as const,
    version: 2,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  };

  assert.throws(
    () => transitionAssertion(rejectedAssertion, { toStatus: 'active' }),
    AssertionLifecycleError,
  );

  // Goal lifecycle transition: completed goal closes active status to expired with validUntil
  const goalAssertion = {
    ...rejectedAssertion,
    id: 'pue_assert_goal1',
    dimension: 'goals_motivations' as const,
    key: 'ship_beta',
    statement: 'Ship private beta in November.',
    goalState: 'current_priority' as const,
    epistemicType: 'explicit' as const,
    status: 'active' as const,
  };
  const completedGoal = transitionGoalAssertion(
    goalAssertion,
    'completed',
    '2026-11-24T09:00:00Z',
  );
  assert.equal(completedGoal.status, 'expired');
  assert.equal(completedGoal.goalState, 'completed');
  assert.equal(completedGoal.validUntil, '2026-11-24T09:00:00Z');
  assert.equal(completedGoal.version, 3);
});

test('ProfileManager preserves context-dependent preference coexistence, supersedes same-scope goals, and holds unresolved conflicts as uncertain', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const expGeneral = controller.appendExperience({
    sessionId: 'sess_ctx',
    channel: 'chat',
    role: 'user',
    content: 'In general, I prefer working independently.',
    occurredAt: '2026-11-01T10:00:00Z',
  });
  const expProject = controller.appendExperience({
    sessionId: 'sess_ctx',
    channel: 'chat',
    role: 'user',
    content: 'For Project Apollo, I prefer close daily collaboration with the team.',
    occurredAt: '2026-11-10T10:00:00Z',
  });
  const expGoalOld = controller.appendExperience({
    sessionId: 'sess_ctx',
    channel: 'chat',
    role: 'user',
    content: 'My main career goal is moving into product management.',
    occurredAt: '2026-11-02T10:00:00Z',
  });
  const expGoalNew = controller.appendExperience({
    sessionId: 'sess_ctx',
    channel: 'chat',
    role: 'user',
    content: 'Actually I decided to stay hands-on as a principal systems architect instead.',
    occurredAt: '2026-11-18T10:00:00Z',
  });
  const expConflict = controller.appendExperience({
    sessionId: 'sess_ctx',
    channel: 'chat',
    role: 'user',
    content: 'Maybe I dislike morning meetings... though sometimes I like them.',
    occurredAt: '2026-11-19T10:00:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_ctx']),
  });
  const manager = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
  });

  const makeProp = async (
    memoryId: string,
    candidate: Parameters<UnderstandingProfileManager['applyEvaluation']>[1]['candidate'],
    nowIso: string,
  ) => {
    const key = `${createPueIdempotencyKey({ userId: 'user_1', memoryId, operationType: 'extract' })}::${candidate.dimension}::${candidate.key}::${candidate.contextScope ?? 'general'}`;
    const prop = {
      id: createPueDeterministicId('proposal', key),
      userId: 'user_1',
      idempotencyKey: key,
      candidate,
      relatedMemoryIds: [memoryId],
      status: 'pending' as const,
      promptVersion: 'pue_extractor_v1',
      modelVersion: 'gemini-2.5-flash-lite',
      retryCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await repo.createProposal(prop);
    return prop.id;
  };

  // 1. General preference committed as active
  const pGeneral = await makeProp(
    expGeneral.id,
    {
      dimension: 'preferences',
      key: 'collaboration_style',
      statement: 'Prefers working independently.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [expGeneral.id],
      confidence: 'high',
      reasoningSummary: 'Explicit general preference.',
    },
    '2026-11-01T10:01:00Z',
  );
  const resGeneral = await manager.evaluateAndApply('user_1', pGeneral, {
    nowIso: '2026-11-01T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [expGeneral.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Directly stated.',
      }),
  });
  assert.equal(resGeneral.appliedAction, 'created');

  // 2. Project-scoped preference arrives pointing to existing general assertion: MUST coexist, NOT supersede!
  const pScoped = await makeProp(
    expProject.id,
    {
      dimension: 'preferences',
      key: 'collaboration_style',
      contextScope: 'project_apollo',
      statement: 'Prefers close daily collaboration for Project Apollo.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [expProject.id],
      confidence: 'high',
      reasoningSummary: 'Context-dependent project preference.',
    },
    '2026-11-10T10:01:00Z',
  );
  const resScoped = await manager.evaluateAndApply('user_1', pScoped, {
    nowIso: '2026-11-10T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [expProject.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        targetAssertionId: resGeneral.assertion!.id,
        contextScope: 'project_apollo',
        explanation: 'Scoped to Project Apollo.',
      }),
  });
  assert.equal(resScoped.appliedAction, 'coexisted_scoped');
  assert.equal(resScoped.supersededAssertionId, null);

  const activePrefs = await repo.getAssertions('user_1', {
    dimensions: ['preferences'],
    statuses: ['active'],
  });
  assert.equal(activePrefs.length, 2);
  assert.ok(activePrefs.some((a) => !a.contextScope && a.statement.includes('independently')));
  assert.ok(
    activePrefs.some((a) => a.contextScope === 'project_apollo' && a.statement.includes('Apollo')),
  );

  // 3. Newer career goal supersedes older goal while preserving historical record
  const pGoalOld = await makeProp(
    expGoalOld.id,
    {
      dimension: 'goals_motivations',
      key: 'career_direction',
      goalState: 'stated_goal',
      statement: 'Aims to move into product management.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [expGoalOld.id],
      confidence: 'high',
      reasoningSummary: 'Stated career goal.',
    },
    '2026-11-02T10:01:00Z',
  );
  const resGoalOld = await manager.evaluateAndApply('user_1', pGoalOld, {
    nowIso: '2026-11-02T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'high',
        supportingMemoryIds: [expGoalOld.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Explicit career objective.',
      }),
  });
  assert.equal(resGoalOld.assertion?.status, 'active');

  const pGoalNew = await makeProp(
    expGoalNew.id,
    {
      dimension: 'goals_motivations',
      key: 'career_direction',
      goalState: 'current_priority',
      statement: 'Aims to grow as a hands-on principal systems architect.',
      epistemicType: 'explicit',
      subjectType: 'self',
      sourceMemoryIds: [expGoalNew.id],
      confidence: 'high',
      reasoningSummary: 'Updated career priority.',
    },
    '2026-11-18T10:01:00Z',
  );
  const resGoalNew = await manager.evaluateAndApply('user_1', pGoalNew, {
    nowIso: '2026-11-18T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'refined',
        confidence: 'high',
        supportingMemoryIds: [expGoalNew.id],
        contradictingMemoryIds: [],
        recommendedAction: 'supersede',
        targetAssertionId: resGoalOld.assertion!.id,
        explanation: 'User shifted career goal.',
      }),
  });
  assert.equal(resGoalNew.appliedAction, 'superseded');
  assert.equal(resGoalNew.supersededAssertionId, resGoalOld.assertion!.id);
  assert.equal(resGoalNew.assertion?.status, 'active');
  assert.equal(resGoalNew.assertion?.supersedesAssertionId, resGoalOld.assertion!.id);

  const allGoals = await repo.getAssertions('user_1', {
    dimensions: ['goals_motivations'],
    includeSuperseded: true,
  });
  assert.equal(allGoals.length, 2);
  const historicalOldGoal = allGoals.find((g) => g.id === resGoalOld.assertion!.id);
  assert.equal(historicalOldGoal?.status, 'superseded');
  assert.equal(historicalOldGoal?.goalState, 'superseded');
  assert.equal(historicalOldGoal?.validUntil, '2026-11-18T10:01:05Z');

  // 4. Unresolved same-scope conflict retains assertion as uncertain with contradicting evidence
  const pConflictSeed = await makeProp(
    expGeneral.id,
    {
      dimension: 'preferences',
      key: 'morning_meetings',
      statement: 'Prefers no morning meetings.',
      epistemicType: 'inferred',
      subjectType: 'self',
      sourceMemoryIds: [expGeneral.id],
      confidence: 'medium',
      reasoningSummary: 'Initial observation.',
    },
    '2026-11-05T10:00:00Z',
  );
  const seedRes = await manager.evaluateAndApply('user_1', pConflictSeed, {
    nowIso: '2026-11-05T10:00:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'supported',
        confidence: 'medium',
        supportingMemoryIds: [expGeneral.id],
        contradictingMemoryIds: [],
        recommendedAction: 'create',
        explanation: 'Supported by message.',
      }),
  });

  const pConflictUpdate = await makeProp(
    expConflict.id,
    {
      dimension: 'preferences',
      key: 'morning_meetings',
      statement: 'Enjoys morning syncs.',
      epistemicType: 'inferred',
      subjectType: 'self',
      sourceMemoryIds: [expConflict.id],
      confidence: 'low',
      reasoningSummary: 'Ambiguous mixed signal.',
    },
    '2026-11-19T10:01:00Z',
  );
  const conflictRes = await manager.evaluateAndApply('user_1', pConflictUpdate, {
    nowIso: '2026-11-19T10:01:05Z',
    llmCaller: async () =>
      JSON.stringify({
        outcome: 'contradicted',
        confidence: 'low',
        supportingMemoryIds: [],
        contradictingMemoryIds: [expConflict.id],
        recommendedAction: 'retain_uncertain',
        targetAssertionId: seedRes.assertion!.id,
        explanation: 'Conflicting mixed signal.',
      }),
  });
  assert.equal(conflictRes.appliedAction, 'retained_uncertain');
  assert.equal(conflictRes.assertion?.status, 'uncertain');
  const conflictEvidence = await repo.getEvidenceForAssertion('user_1', seedRes.assertion!.id);
  assert.ok(conflictEvidence.some((ev) => ev.role === 'contradicting' && ev.memoryId === expConflict.id));
});

test('PatternConsolidationWorker & ProfileManager.consolidate expire stale life_context and gate multi-episode behavioral patterns', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const exp1 = controller.appendExperience({
    sessionId: 'sess_con',
    channel: 'chat',
    role: 'user',
    content: 'Moving apartments this weekend, super busy until Nov 15.',
    occurredAt: '2026-11-01T09:00:00Z',
  });
  const exp2 = controller.appendExperience({
    sessionId: 'sess_con',
    channel: 'chat',
    role: 'user',
    content: 'I break big tasks into tiny checklists whenever I feel overwhelmed.',
    occurredAt: '2026-11-05T09:00:00Z',
  });
  const exp3 = controller.appendExperience({
    sessionId: 'sess_con',
    channel: 'live',
    role: 'user',
    content: 'Made another 5-item micro-checklist to get unstuck on the launch.',
    occurredAt: '2026-11-20T09:00:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_con']),
  });
  const manager = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    staleLifeContextDays: 30,
  });

  // Seed time-bounded life_context assertion + stale unreinforced life_context
  await repo.commitChanges('user_1', {
    reason: 'Seed life context assertions',
    upsertedAssertions: [
      {
        id: createPueDeterministicId('assertion', 'user_1:life_context:self:self:apartment_move'),
        userId: 'user_1',
        dimension: 'life_context',
        subjectType: 'self',
        key: 'apartment_move',
        statement: 'Currently moving apartments.',
        epistemicType: 'explicit',
        status: 'active',
        confidence: 'high',
        firstObservedAt: '2026-11-01T09:00:00Z',
        lastSupportedAt: '2026-11-01T09:00:00Z',
        validFrom: '2026-11-01T09:00:00Z',
        validUntil: '2026-11-16T00:00:00Z',
        evidenceIds: [exp1.id],
        sensitivity: 'normal',
        version: 1,
        createdAt: '2026-11-01T09:00:00Z',
        updatedAt: '2026-11-01T09:00:00Z',
      },
      {
        id: createPueDeterministicId('assertion', 'user_1:life_context:self:self:old_commute'),
        userId: 'user_1',
        dimension: 'life_context',
        subjectType: 'self',
        key: 'old_commute',
        statement: 'Temporarily staying near downtown.',
        epistemicType: 'explicit',
        status: 'active',
        confidence: 'medium',
        firstObservedAt: '2026-09-01T09:00:00Z',
        lastSupportedAt: '2026-09-01T09:00:00Z',
        evidenceIds: [exp1.id],
        sensitivity: 'normal',
        version: 1,
        createdAt: '2026-09-01T09:00:00Z',
        updatedAt: '2026-09-01T09:00:00Z',
      },
    ],
    nowIso: '2026-11-01T09:05:00Z',
  });

  // Direct expireStaleAssertions check
  const activeBefore = await repo.getAssertions('user_1');
  const previewExpired = expireStaleAssertions(activeBefore, {
    nowIso: '2026-11-24T09:00:00Z',
    staleLifeContextDays: 30,
  });
  assert.equal(previewExpired.length, 2);

  // Worker rejects hallucinated memoryIds and enforces >= 2 observations for behavioral_patterns
  const workerRawCheck = await runPatternConsolidationWorker(
    {
      userId: 'user_1',
      nowIso: '2026-11-24T09:00:00Z',
      assertions: activeBefore,
      recentEvidence: [
        { memoryId: exp2.id, content: exp2.content, occurredAt: exp2.occurredAt },
        { memoryId: exp3.id, content: exp3.content, occurredAt: exp3.occurredAt },
      ],
    },
    {
      llmCaller: async () =>
        JSON.stringify({
          updates: [
            {
              dimension: 'behavioral_patterns',
              key: 'hallucinated_claim',
              statement: 'Invented claim.',
              epistemicType: 'inferred',
              subjectType: 'self',
              confidence: 'high',
              evidenceMemoryIds: ['msg_not_real'],
              recommendedAction: 'create',
              explanation: 'Should be dropped.',
            },
            {
              dimension: 'behavioral_patterns',
              key: 'single_obs_pattern',
              statement: 'Single remark pattern.',
              epistemicType: 'inferred',
              subjectType: 'self',
              confidence: 'high',
              evidenceMemoryIds: [exp2.id],
              recommendedAction: 'create', // Must be coerced to retain_uncertain!
              explanation: 'Only one memory cited.',
            },
            {
              dimension: 'behavioral_patterns',
              key: 'checklist_coping',
              statement: 'Breaks large tasks into small checklists when overwhelmed.',
              epistemicType: 'inferred',
              subjectType: 'self',
              confidence: 'high',
              evidenceMemoryIds: [exp2.id, exp3.id],
              recommendedAction: 'create',
              explanation: 'Observed across two sessions.',
            },
          ],
          expiredAssertionIds: ['pue_assert_nonexistent'],
        }),
    },
  );
  assert.equal(workerRawCheck.updates.length, 2);
  assert.equal(workerRawCheck.updates[0].recommendedAction, 'retain_uncertain');
  assert.equal(workerRawCheck.updates[1].recommendedAction, 'create');
  assert.equal(workerRawCheck.expiredAssertionIds.length, 0);

  // End-to-end consolidate via ProfileManager
  const consolidated = await manager.consolidate('user_1', {
    nowIso: '2026-11-24T09:00:00Z',
    llmCaller: async () =>
      JSON.stringify({
        updates: [
          {
            dimension: 'behavioral_patterns',
            key: 'checklist_coping',
            statement: 'Breaks large tasks into small checklists when overwhelmed.',
            epistemicType: 'inferred',
            subjectType: 'self',
            confidence: 'high',
            evidenceMemoryIds: [exp2.id, exp3.id],
            recommendedAction: 'create',
            explanation: 'Observed across chat and live voice sessions.',
          },
        ],
        expiredAssertionIds: [],
      }),
  });

  assert.equal(consolidated.expiredAssertionIds.length, 2);
  assert.equal(consolidated.updates.length, 1);

  const activeAfter = await repo.getAssertions('user_1', { statuses: ['active'] });
  assert.equal(activeAfter.length, 1);
  assert.equal(activeAfter[0].key, 'checklist_coping');
  assert.equal(activeAfter[0].evidenceIds.length, 2);

  const expiredAfter = await repo.getAssertions('user_1', { statuses: ['expired'] });
  assert.equal(expiredAfter.length, 2);
});

test('PueBackgroundCoordinator supports async queue + serverless sync, idempotent replays, and dead-letter recovery without partial revision bumps', async () => {
  const repo = new InMemoryUnderstandingRepository();
  const v2Adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(v2Adapter);

  const exp = controller.appendExperience({
    sessionId: 'sess_coord',
    channel: 'chat',
    role: 'user',
    content: 'I live in Berlin and design audio tools.',
    occurredAt: '2026-11-24T08:00:00Z',
  });

  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({
    ownerUserId: 'user_1',
    getSnapshot: () => v2Adapter.readSnapshot(),
    allowedSessionIds: new Set(['sess_coord']),
  });

  let extractCalls = 0;
  let evalCalls = 0;
  const coordinator = new PueBackgroundCoordinator({
    repository: repo,
    evidenceProvider,
    consolidationIntervalCycles: 2,
    maxRetries: 2,
    llmCaller: async (req) => {
      if (req.worker === 'pue_signal_extractor') {
        extractCalls += 1;
        return JSON.stringify({
          candidates: [
            {
              dimension: 'identity',
              key: 'location_and_craft',
              statement: 'Lives in Berlin and designs audio tools.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [exp.id],
              confidence: 'high',
              reasoningSummary: 'Explicitly stated in conversation.',
            },
          ],
        });
      }
      if (req.worker === 'pue_evidence_evaluator') {
        evalCalls += 1;
        return JSON.stringify({
          outcome: 'supported',
          confidence: 'high',
          supportingMemoryIds: [exp.id],
          contradictingMemoryIds: [],
          recommendedAction: 'create',
          explanation: 'Directly stated.',
        });
      }
      return JSON.stringify({ updates: [], expiredAssertionIds: [] });
    },
  });

  // 1. Non-blocking scheduleCycle + flush
  const report1 = await coordinator.scheduleCycle({
    userId: 'user_1',
    v2Snapshot: v2Adapter.readSnapshot(),
    sessionIds: new Set(['sess_coord']),
    nowIso: '2026-11-24T08:01:00Z',
  });
  await coordinator.flush();

  assert.equal(report1.dispatchedEventIds.length, 1);
  assert.equal(report1.createdProposalIds.length, 1);
  assert.equal(report1.appliedUpdates.length, 1);
  assert.equal(report1.profileRevisionAfter, 1);

  // 2. Duplicate delivery (at-least-once replay via runCycle serverless mode) creates ZERO duplicates
  const report2 = await coordinator.runCycle({
    userId: 'user_1',
    events: [
      {
        type: 'experience_recorded',
        userId: 'user_1',
        experience: exp,
      },
    ],
    nowIso: '2026-11-24T08:02:00Z',
  });
  assert.equal(report2.dispatchedEventIds.length, 0);
  assert.equal(report2.skippedDuplicateEventIds.length, 1);
  assert.equal(extractCalls, 1);
  assert.equal(evalCalls, 1);
  assert.equal(report2.profileRevisionAfter, 1);

  // 3. Failing evidence provider / LLM triggers bounded retries -> dead_letter without advancing revision
  const failingProvider: MemoryEvidenceProvider = {
    async searchEvidence() {
      throw new Error('v2 store temporarily unavailable');
    },
    async getEvidenceByIds() {
      throw new Error('v2 store temporarily unavailable');
    },
  };

  const expFail = controller.appendExperience({
    sessionId: 'sess_coord',
    channel: 'chat',
    role: 'user',
    content: 'I also build modular synthesizers.',
    occurredAt: '2026-11-24T08:10:00Z',
  });

  const failingCoord = new PueBackgroundCoordinator({
    repository: repo,
    evidenceProvider: failingProvider,
    maxRetries: 2,
    llmCaller: async (req) => {
      if (req.worker === 'pue_signal_extractor') {
        return JSON.stringify({
          candidates: [
            {
              dimension: 'identity',
              key: 'synth_builder',
              statement: 'Builds modular synthesizers.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [expFail.id],
              confidence: 'high',
              reasoningSummary: 'Explicitly stated.',
            },
          ],
        });
      }
      return JSON.stringify({ updates: [], expiredAssertionIds: [] });
    },
  });

  // Attempt 1: extraction succeeds & creates proposal, evaluation fails (retryCount = 1, stays pending)
  const failRun1 = await failingCoord.runCycle({
    userId: 'user_1',
    events: [{ type: 'experience_recorded', userId: 'user_1', experience: expFail }],
    nowIso: '2026-11-24T08:10:05Z',
    skipLlmConsolidation: true,
  });
  assert.equal(failRun1.errors.length, 1);
  assert.equal(failRun1.deadLetterProposalIds.length, 0);
  assert.equal(failRun1.profileRevisionAfter, 1);

  // Attempt 2: retry fails again -> dead_lettered cleanly, revision still 1
  const failRun2 = await failingCoord.runCycle({
    userId: 'user_1',
    nowIso: '2026-11-24T08:10:15Z',
    skipLlmConsolidation: true,
  });
  assert.equal(failRun2.errors.length, 1);
  assert.equal(failRun2.deadLetterProposalIds.length, 1);
  assert.equal(failRun2.profileRevisionAfter, 1);

  // Assert PUE_PIPELINE_VERSION stays referenced safely
  assert.ok(PUE_PIPELINE_VERSION.length > 0);
});
