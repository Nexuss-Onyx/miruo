import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearServerSessionStore,
  prepareServerTurnContext,
  runServerMemorySync,
} from '../memory/serverMemory.js';
import { createEmptyMemorySnapshot } from '../memory/store.js';
import type { BackgroundLlmCaller } from '../memory/workers.js';
import { applyMiruoPueCorrection, syncMiruoMemory } from '../server/miruoApi.js';
import { PUE_PIPELINE_VERSION, type UnderstandingAssertion } from './contracts.js';
import { PueBackgroundCoordinator } from './coordinator.js';
import { UserCorrectionError, UserCorrectionService } from './correctionService.js';
import { UnderstandingProfileManager } from './profileManager.js';
import { InMemoryUnderstandingRepository } from './repository.js';
import { PersonalUnderstandingService } from './retriever.js';
import { globalPueTelemetry } from './telemetry.js';
import { createEmptyPueSnapshot, mergePueSnapshots } from './transport.js';
import { V2SnapshotMemoryEvidenceProvider } from './v2Adapters.js';

function createLifecycleMockLlmCaller(): BackgroundLlmCaller {
  const respond = (payload: unknown): string => JSON.stringify(payload);
  return async (req) => {
    const prompt = JSON.parse(req.userPrompt) as Record<string, unknown>;

    if (req.worker === 'experience_extractor') {
      return respond({ candidates: [], resolvedLoopIds: [] });
    }

    if (req.worker === 'pue_signal_extractor') {
      const memoryId = String(prompt.memoryId ?? '');
      const content = String(prompt.conversationContent ?? '');

      if (content.includes('systems architect in Tokyo')) {
        return respond({
          candidates: [
            {
              dimension: 'identity',
              key: 'career_location_role',
              statement: 'Works as a systems architect in Tokyo.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit identity statement.',
            },
          ],
        });
      }
      if (content.includes('concise bullet-free prose')) {
        return respond({
          candidates: [
            {
              dimension: 'preferences',
              key: 'communication_style',
              statement: 'Prefers concise bullet-free prose explanations.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit preference.',
            },
          ],
        });
      }
      if (content.includes('write tests before touching UI') || content.includes('wrote tests before coding')) {
        return respond({
          candidates: [
            {
              dimension: 'behavioral_patterns',
              key: 'test_first_workflow',
              statement: 'Tends to write verification tests before building UI features.',
              epistemicType: 'inferred',
              subjectType: 'self',
              sourceMemoryIds: [memoryId],
              confidence: 'medium',
              reasoningSummary: 'Observed test-first pattern.',
            },
          ],
        });
      }
      if (content.includes('Prefer working solo generally')) {
        return respond({
          candidates: [
            {
              dimension: 'preferences',
              key: 'team_mode',
              statement: 'Prefers working independently in general.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'General preference.',
            },
          ],
        });
      }
      if (content.includes('Apollo project I prefer pair programming')) {
        return respond({
          candidates: [
            {
              dimension: 'preferences',
              key: 'team_mode',
              statement: 'Prefers close pair programming on the Apollo project.',
              epistemicType: 'explicit',
              subjectType: 'self',
              contextScope: 'apollo_project',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Project-scoped collaboration preference.',
            },
          ],
        });
      }
      if (content.includes('Goal A: publish my photography book')) {
        return respond({
          candidates: [
            {
              dimension: 'goals_motivations',
              key: 'creative_book_goal',
              statement: 'Goal is to publish a photography book.',
              epistemicType: 'explicit',
              subjectType: 'self',
              goalState: 'current_priority',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit goal.',
            },
          ],
        });
      }
      if (content.includes('Replacing Goal A: launching my acoustic design studio')) {
        return respond({
          candidates: [
            {
              dimension: 'goals_motivations',
              key: 'creative_book_goal',
              statement: 'Primary goal is launching an acoustic design studio.',
              epistemicType: 'explicit',
              subjectType: 'self',
              goalState: 'current_priority',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicitly replaced previous goal.',
            },
          ],
        });
      }
      if (content.includes('I completed my acoustic studio website launch')) {
        return respond({
          candidates: [
            {
              dimension: 'goals_motivations',
              key: 'creative_book_goal',
              statement: 'Completed the acoustic design studio launch.',
              epistemicType: 'explicit',
              subjectType: 'self',
              goalState: 'completed',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit completion statement.',
            },
          ],
        });
      }
      if (content.includes('Maya is my mentor at Foundry Labs')) {
        return respond({
          candidates: [
            {
              dimension: 'relationships',
              key: 'mentor_relationship',
              statement: 'Maya is their mentor at Foundry Labs.',
              epistemicType: 'explicit',
              subjectType: 'person',
              subjectId: 'maya',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit relationship statement.',
            },
          ],
        });
      }
      if (content.includes('preparing for my board meeting this Friday')) {
        return respond({
          candidates: [
            {
              dimension: 'life_context',
              key: 'board_meeting_prep',
              statement: 'Preparing for a board meeting this Friday.',
              epistemicType: 'explicit',
              subjectType: 'self',
              temporalInformation: {
                validFrom: '2026-10-01T00:00:00Z',
                validUntil: '2026-10-05T00:00:00Z',
              },
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Time-bounded situation.',
            },
          ],
        });
      }
      if (content.includes('disliked the coffee flavor today')) {
        return respond({
          candidates: [
            {
              dimension: 'goals_motivations',
              key: 'unfounded_career_change_motive',
              statement: 'Secretly motivated to quit engineering completely.',
              epistemicType: 'inferred',
              subjectType: 'self',
              goalState: 'inferred_motivation',
              sourceMemoryIds: [memoryId],
              confidence: 'low',
              reasoningSummary: 'Speculative jump.',
            },
          ],
        });
      }
      if (content.includes('prefers morning deep work blocks')) {
        return respond({
          candidates: [
            {
              dimension: 'preferences',
              key: 'deep_work_schedule',
              statement: 'Prefers morning deep work blocks.',
              epistemicType: 'explicit',
              subjectType: 'self',
              sourceMemoryIds: [memoryId],
              confidence: 'high',
              reasoningSummary: 'Explicit voice/chat preference.',
            },
          ],
        });
      }
      return respond({ candidates: [] });
    }

    if (req.worker === 'pue_evidence_evaluator') {
      const candidate = prompt.candidate as {
        key: string;
        statement: string;
        contextScope?: string;
        goalState?: string;
        sourceMemoryIds: string[];
      };
      const existing =
        (prompt.existingAssertions as Array<{
          id: string;
          key: string;
          status?: string;
          contextScope?: string;
        }>) ?? [];

      if (candidate.key === 'unfounded_career_change_motive') {
        return respond({
          outcome: 'insufficient_evidence',
          confidence: 'low',
          supportingMemoryIds: [],
          contradictingMemoryIds: [],
          recommendedAction: 'retain_uncertain',
          explanation: 'No historical support for speculative career motivation.',
        });
      }
      if (candidate.key === 'team_mode' && candidate.contextScope === 'apollo_project') {
        const general = existing.find((e) => e.key === 'team_mode' && !e.contextScope);
        return respond({
          outcome: 'supported',
          confidence: 'high',
          supportingMemoryIds: candidate.sourceMemoryIds,
          contradictingMemoryIds: [],
          recommendedAction: 'create',
          contextScope: 'apollo_project',
          ...(general ? { targetAssertionId: general.id } : {}),
          explanation: 'Context-dependent preference coexists with general preference.',
        });
      }
      if (candidate.key === 'creative_book_goal' && candidate.statement.includes('acoustic design studio')) {
        const prevGoal = existing.find((e) => e.key === 'creative_book_goal');
        return respond({
          outcome: 'refined',
          confidence: 'high',
          supportingMemoryIds: candidate.sourceMemoryIds,
          contradictingMemoryIds: [],
          proposedStatement: candidate.statement,
          recommendedAction: 'supersede',
          ...(prevGoal ? { targetAssertionId: prevGoal.id } : {}),
          explanation: 'New goal supersedes previous book goal.',
        });
      }
      if (candidate.key === 'creative_book_goal' && candidate.goalState === 'completed') {
        const prevGoal = existing.find((e) => e.key === 'creative_book_goal');
        return respond({
          outcome: 'refined',
          confidence: 'high',
          supportingMemoryIds: candidate.sourceMemoryIds,
          contradictingMemoryIds: [],
          proposedStatement: candidate.statement,
          recommendedAction: 'update',
          ...(prevGoal ? { targetAssertionId: prevGoal.id } : {}),
          explanation: 'Objective marked completed.',
        });
      }

      const matching = existing.find(
        (e) =>
          e.key === candidate.key &&
          (e.contextScope ?? '') === (candidate.contextScope ?? ''),
      );
      if (matching && matching.status === 'uncertain') {
        return respond({
          outcome: 'supported',
          confidence: 'high',
          supportingMemoryIds: candidate.sourceMemoryIds,
          contradictingMemoryIds: [],
          proposedStatement: candidate.statement,
          recommendedAction: 'update',
          targetAssertionId: matching.id,
          explanation: 'Second independent observation promotes uncertain assertion to active.',
        });
      }
      return respond({
        outcome: matching ? 'duplicate' : 'supported',
        confidence: 'high',
        supportingMemoryIds: candidate.sourceMemoryIds,
        contradictingMemoryIds: [],
        proposedStatement: candidate.statement,
        recommendedAction: matching ? 'no_change' : 'create',
        ...(matching ? { targetAssertionId: matching.id } : {}),
        explanation: 'Directly supported by conversation evidence.',
      });
    }

    return respond({ updates: [], expiredAssertionIds: [] });
  };
}

test('Phase 6 verifies all 17 functional test cases from Spec Section 14.1', async () => {
  globalPueTelemetry.reset();
  const llmCaller = createLifecycleMockLlmCaller();
  const v2 = createEmptyMemorySnapshot('2026-10-01T00:00:00Z');
  const addExp = (id: string, text: string, occurredAt: string, channel: 'chat' | 'live' = 'chat') => {
    v2.experiences[id] = {
      id,
      sessionId: 'sess_spec17',
      channel,
      role: 'user',
      content: text,
      occurredAt,
    };
  };

  addExp('msg_1', 'I am a systems architect in Tokyo.', '2026-10-01T09:00:00Z');
  addExp('msg_2a', 'I prefer concise bullet-free prose explanations.', '2026-10-01T09:05:00Z');
  addExp('msg_2b', 'Please stick with concise bullet-free prose explanations.', '2026-10-02T09:05:00Z');
  addExp('msg_3a', 'I usually write tests before touching UI code.', '2026-10-02T10:00:00Z');
  addExp('msg_3b', 'Today again I wrote tests before coding the widget.', '2026-10-06T10:00:00Z');
  addExp('msg_4a', 'Prefer working solo generally.', '2026-10-03T10:00:00Z');
  addExp('msg_4b', 'On the Apollo project I prefer pair programming.', '2026-10-03T11:00:00Z');
  addExp('msg_5a', 'Goal A: publish my photography book.', '2026-10-03T12:00:00Z');
  addExp('msg_5b', 'Replacing Goal A: launching my acoustic design studio.', '2026-10-04T12:00:00Z');
  addExp('msg_6', 'I completed my acoustic studio website launch!', '2026-10-05T12:00:00Z');
  addExp('msg_7', 'I disliked the coffee flavor today.', '2026-10-05T13:00:00Z');
  addExp('msg_8', 'Maya is my mentor at Foundry Labs.', '2026-10-05T14:00:00Z');
  addExp('msg_9', 'Currently preparing for my board meeting this Friday.', '2026-10-01T08:00:00Z');
  addExp('msg_16', 'By the way, in voice mode remember he prefers morning deep work blocks.', '2026-10-06T08:00:00Z', 'live');

  const repo = new InMemoryUnderstandingRepository();
  const evidenceProvider = new V2SnapshotMemoryEvidenceProvider({ source: () => v2 });
  const profileManager = new UnderstandingProfileManager({
    repository: repo,
    evidenceProvider,
    llmCaller,
  });
  const coordinator = new PueBackgroundCoordinator({
    repository: repo,
    evidenceProvider,
    profileManager,
    llmCaller,
    consolidationIntervalCycles: 99,
  });
  const retriever = new PersonalUnderstandingService({ repository: repo });
  const correctionService = new UserCorrectionService({ repository: repo });
  const userId = 'u_spec17';

  // Case 1 & 2: Explicit identity + repeated preference
  await coordinator.runCycle({
    userId,
    events: [
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_1, occurredAt: v2.experiences.msg_1.occurredAt, recordedAt: v2.experiences.msg_1.occurredAt },
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_2a, occurredAt: v2.experiences.msg_2a.occurredAt, recordedAt: v2.experiences.msg_2a.occurredAt },
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_2b, occurredAt: v2.experiences.msg_2b.occurredAt, recordedAt: v2.experiences.msg_2b.occurredAt },
    ],
    nowIso: '2026-10-02T09:10:00Z',
  });
  let assertions = await repo.getAssertions(userId, { includeExpired: true, includeRejected: true, includeSuperseded: true });
  const idRec = assertions.find((a) => a.key === 'career_location_role');
  assert.equal(idRec?.status, 'active');
  assert.equal(idRec?.epistemicType, 'explicit');
  assert.equal(idRec?.evidenceIds.includes('msg_1'), true);
  const commRec = assertions.find((a) => a.key === 'communication_style');
  assert.equal(commRec?.status, 'active');
  assert.equal(commRec?.evidenceIds.length, 2);

  // Case 3: Single behavioral observation -> uncertain (not promoted to active)
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_3a, occurredAt: v2.experiences.msg_3a.occurredAt, recordedAt: v2.experiences.msg_3a.occurredAt }],
    nowIso: '2026-10-02T10:05:00Z',
  });
  assertions = await repo.getAssertions(userId);
  assert.equal(assertions.find((a) => a.key === 'test_first_workflow')?.status, 'uncertain');

  // Second independent observation promotes behavioral pattern to active
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_3b, occurredAt: v2.experiences.msg_3b.occurredAt, recordedAt: v2.experiences.msg_3b.occurredAt }],
    nowIso: '2026-10-06T10:05:00Z',
  });
  assertions = await repo.getAssertions(userId);
  assert.equal(assertions.find((a) => a.key === 'test_first_workflow')?.status, 'active');

  // Case 4: Contradictory/context-dependent preference preserved side-by-side
  await coordinator.runCycle({
    userId,
    events: [
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_4a, occurredAt: v2.experiences.msg_4a.occurredAt, recordedAt: v2.experiences.msg_4a.occurredAt },
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_4b, occurredAt: v2.experiences.msg_4b.occurredAt, recordedAt: v2.experiences.msg_4b.occurredAt },
    ],
    nowIso: '2026-10-03T11:05:00Z',
  });
  assertions = await repo.getAssertions(userId);
  assert.equal(assertions.filter((a) => a.key === 'team_mode' && a.status === 'active').length, 2);

  // Case 5 & 6: Newer goal supersedes old goal, completed objective expires
  await coordinator.runCycle({
    userId,
    events: [
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_5a, occurredAt: v2.experiences.msg_5a.occurredAt, recordedAt: v2.experiences.msg_5a.occurredAt },
      { type: 'experience_recorded', userId, experience: v2.experiences.msg_5b, occurredAt: v2.experiences.msg_5b.occurredAt, recordedAt: v2.experiences.msg_5b.occurredAt },
    ],
    nowIso: '2026-10-04T12:05:00Z',
  });
  assertions = await repo.getAssertions(userId, { includeSuperseded: true });
  assert.equal(assertions.filter((a) => a.key === 'creative_book_goal' && a.status === 'superseded').length, 1);
  assert.equal(assertions.filter((a) => a.key === 'creative_book_goal' && a.status === 'active').length, 1);

  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_6, occurredAt: v2.experiences.msg_6.occurredAt, recordedAt: v2.experiences.msg_6.occurredAt }],
    nowIso: '2026-10-05T12:05:00Z',
  });
  assertions = await repo.getAssertions(userId, { includeExpired: true, includeSuperseded: true });
  assert.equal(assertions.filter((a) => a.key === 'creative_book_goal' && a.status === 'active').length, 0);
  assert.equal(assertions.some((a) => a.key === 'creative_book_goal' && a.status === 'expired'), true);

  // Case 7 & 13: Unsupported motivation / missing evidence -> never stored as active
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_7, occurredAt: v2.experiences.msg_7.occurredAt, recordedAt: v2.experiences.msg_7.occurredAt }],
    nowIso: '2026-10-05T13:05:00Z',
  });
  assertions = await repo.getAssertions(userId);
  assert.notEqual(assertions.find((a) => a.key === 'unfounded_career_change_motive')?.status, 'active');

  // Case 8: Relationship statement
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_8, occurredAt: v2.experiences.msg_8.occurredAt, recordedAt: v2.experiences.msg_8.occurredAt }],
    nowIso: '2026-10-05T14:05:00Z',
  });
  assertions = await repo.getAssertions(userId);
  const rel = assertions.find((a) => a.key === 'mentor_relationship');
  assert.equal(rel?.subjectType, 'person');
  assert.equal(rel?.subjectId, 'maya');
  assert.equal(rel?.status, 'active');

  // Case 9: Outdated context expired deterministically after validUntil
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_9, occurredAt: v2.experiences.msg_9.occurredAt, recordedAt: v2.experiences.msg_9.occurredAt }],
    nowIso: '2026-10-01T08:05:00Z',
  });
  await profileManager.expireStaleContext(userId, { nowIso: '2026-10-07T00:00:00Z' });
  assertions = await repo.getAssertions(userId, { includeExpired: true });
  assert.equal(assertions.find((a) => a.key === 'board_meeting_prep')?.status, 'expired');

  // Case 10: User correction updates immediately with user_corrected epistemic type
  await correctionService.correctAssertion({
    userId,
    authorizedUserId: userId,
    assertionId: idRec!.id,
    correctedStatement: 'Works as a principal systems architect in Kyoto.',
    nowIso: '2026-10-07T01:00:00Z',
  });

  // Case 11: User rejection blocks silent reactivation
  await correctionService.rejectAssertion({
    userId,
    authorizedUserId: userId,
    assertionId: rel!.id,
    nowIso: '2026-10-07T01:05:00Z',
  });
  // Replay extraction/evaluation of mentor relationship -> must remain rejected
  await coordinator.runCycle({
    userId,
    events: [
      {
        type: 'experience_recorded',
        userId,
        experience: {
          ...v2.experiences.msg_8,
          id: 'msg_8_repeat',
          occurredAt: '2026-10-07T02:00:00Z',
        },
        occurredAt: '2026-10-07T02:00:00Z',
        recordedAt: '2026-10-07T02:00:00Z',
      },
    ],
    nowIso: '2026-10-07T02:05:00Z',
  });
  assertions = await repo.getAssertions(userId, { includeRejected: true });
  assert.equal(assertions.find((a) => a.id === rel!.id)?.status, 'rejected');

  // Case 12: Duplicate event produces zero duplicate assertions
  const countBefore = (await repo.getAssertions(userId)).length;
  const dup = await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_1, occurredAt: v2.experiences.msg_1.occurredAt, recordedAt: v2.experiences.msg_1.occurredAt }],
    nowIso: '2026-10-07T03:00:00Z',
  });
  assert.equal(dup.skippedDuplicateEventIds.includes('msg_1'), true);
  assert.equal((await repo.getAssertions(userId)).length, countBefore);

  // Case 14 & 15: Relevant vs irrelevant context retrieval
  const relCtx = await retriever.retrieveRelevantUnderstanding({
    userId,
    query: 'Where do I work as a systems architect?',
    nowIso: '2026-10-07T04:00:00Z',
  });
  assert.equal(relCtx.assertions.some((a) => a.statement.includes('Kyoto')), true);
  assert.equal(relCtx.assertions.some((a) => a.statement.includes('Apollo')), false);

  // Case 16: Voice conversation goes through same pipeline after transcription
  await coordinator.runCycle({
    userId,
    events: [{ type: 'experience_recorded', userId, experience: v2.experiences.msg_16, occurredAt: v2.experiences.msg_16.occurredAt, recordedAt: v2.experiences.msg_16.occurredAt }],
    nowIso: '2026-10-07T04:05:00Z',
  });
  const voiceCtx = await retriever.retrieveRelevantUnderstanding({
    userId,
    query: 'When should I schedule my morning deep work blocks?',
    nowIso: '2026-10-07T04:10:00Z',
  });
  assert.equal(voiceCtx.assertions.some((a) => a.statement.includes('morning deep work')), true);

  // Cross-user privacy check must throw 403
  await assert.rejects(
    () =>
      correctionService.deleteUserProfile({
        userId,
        authorizedUserId: 'attacker_user',
      }),
    (err: unknown) => err instanceof UserCorrectionError && err.statusCode === 403,
  );

  // Case 17: Single assertion deletion propagates + delete_profile wipes all derived state & prevents snapshot resurrection
  const preDeleteSnap = repo.readSnapshot();
  await correctionService.deleteAssertion({
    userId,
    authorizedUserId: userId,
    assertionId: idRec!.id,
    nowIso: '2026-10-07T05:00:00Z',
  });
  const mergedWithStale = mergePueSnapshots(repo.readSnapshot(), preDeleteSnap);
  assert.equal(Boolean(mergedWithStale.users[userId]?.assertions[idRec!.id]), false);

  const wipeRes = await correctionService.deleteUserProfile({
    userId,
    authorizedUserId: userId,
    nowIso: '2026-10-07T06:00:00Z',
  });
  assert.equal(wipeRes.profileDeleted, true);
  assert.ok((wipeRes.deletionResult?.deletedAssertions ?? 0) >= 1);
  assert.equal((await repo.getAssertions(userId, { includeExpired: true, includeRejected: true, includeSuperseded: true })).length, 0);
});

test('Phase 6 full E2E lifecycle: Chat + Live Voice recall across reload, natural correction, and API deletion propagation', async () => {
  clearServerSessionStore();
  globalPueTelemetry.reset();
  const llmCaller = createLifecycleMockLlmCaller();
  const sessionId = 'e2e_v3_session';

  // 1. User discusses communication preference in multi-turn chat -> v2 stores -> PUE commits
  const sync1 = await runServerMemorySync({
    sessionId,
    userId: sessionId,
    turns: [
      {
        id: 't1',
        role: 'user',
        content: 'Please keep things in concise bullet-free prose explanations.',
        occurredAt: '2026-11-01T10:00:00Z',
        channel: 'chat',
      },
      {
        id: 't2',
        role: 'assistant',
        content: 'Got it, I will keep answers brief and clear.',
        occurredAt: '2026-11-01T10:00:05Z',
        channel: 'chat',
      },
    ],
    llmCaller,
    nowIso: '2026-11-01T10:00:10Z',
  });

  assert.equal(sync1.pueProfileDeleted, false);
  assert.ok((sync1.pueReport?.createdProposalIds.length ?? 0) >= 1);

  // 2. Simulate full server restart / reload from persisted client snapshot
  clearServerSessionStore();

  // 3. Subsequent Chat turn retrieves preference cleanly with zero internal IDs/jargon
  const chatTurn = await prepareServerTurnContext({
    sessionId,
    userId: sessionId,
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO.',
    messages: [
      {
        id: 't3',
        role: 'user',
        content: 'Explain how Raft consensus works.',
        createdAt: Date.parse('2026-11-01T11:00:00Z'),
      },
    ],
    memorySnapshot: sync1.memorySnapshot,
    pueSnapshot: sync1.pueSnapshot,
    nowIso: '2026-11-01T11:00:00Z',
  });
  assert.match(chatTurn.packed.systemInstruction, /concise bullet-free prose explanations/i);
  assert.doesNotMatch(chatTurn.packed.systemInstruction, /pue_assert_|pue_ev_|epistemic_type/i);

  // 4. Subsequent Live Voice turn retrieves the exact same preference naturally
  const liveTurn = await prepareServerTurnContext({
    sessionId,
    userId: sessionId,
    channelMode: 'live',
    baseSystemInstruction: 'You are MIRUO.',
    queryText: 'Give me a quick explanation of Raft.',
    memorySnapshot: chatTurn.snapshot,
    pueSnapshot: chatTurn.pueSnapshot,
    nowIso: '2026-11-01T11:05:00Z',
  });
  assert.match(liveTurn.packed.systemInstruction, /concise bullet-free prose explanations/i);

  // 5. User naturally corrects the preference mid-conversation -> immediate update on same & next turns!
  const correctedChatTurn = await prepareServerTurnContext({
    sessionId,
    userId: sessionId,
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO.',
    messages: [
      {
        id: 't4',
        role: 'user',
        content: 'Actually I prefer detailed step-by-step explanations now instead.',
        createdAt: Date.parse('2026-11-01T12:00:00Z'),
      },
    ],
    memorySnapshot: liveTurn.snapshot,
    pueSnapshot: liveTurn.pueSnapshot,
    nowIso: '2026-11-01T12:00:00Z',
  });
  assert.match(
    correctedChatTurn.packed.systemInstruction,
    /Prefers detailed step-by-step explanations/i,
  );
  assert.doesNotMatch(
    correctedChatTurn.packed.systemInstruction,
    /concise bullet-free prose explanations/i,
  );

  // Verify next Live Voice turn immediately reflects the corrected preference
  const correctedLiveTurn = await prepareServerTurnContext({
    sessionId,
    userId: sessionId,
    channelMode: 'live',
    baseSystemInstruction: 'You are MIRUO.',
    queryText: 'Walk me through database sharding.',
    memorySnapshot: correctedChatTurn.snapshot,
    pueSnapshot: correctedChatTurn.pueSnapshot,
    nowIso: '2026-11-01T12:05:00Z',
  });
  assert.match(
    correctedLiveTurn.packed.systemInstruction,
    /Prefers detailed step-by-step explanations/i,
  );

  // 6. Test API-level category opt-out & profile deletion via applyMiruoPueCorrection
  const disableRes = await applyMiruoPueCorrection({
    sessionId,
    userId: sessionId,
    authorizedUserId: sessionId,
    pueSnapshot: correctedLiveTurn.pueSnapshot,
    correction: {
      action: 'disable_category',
      dimension: 'preferences',
    },
  });
  assert.equal(disableRes.result.settings?.disabledDimensions.includes('preferences'), true);

  // Disabled category must immediately stop surfacing in Chat context
  const disabledTurn = await prepareServerTurnContext({
    sessionId,
    userId: sessionId,
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO.',
    messages: [
      {
        id: 't5',
        role: 'user',
        content: 'Explain consistent hashing.',
        createdAt: Date.parse('2026-11-01T12:10:00Z'),
      },
    ],
    memorySnapshot: correctedLiveTurn.snapshot,
    pueSnapshot: disableRes.pueSnapshot,
    nowIso: '2026-11-01T12:10:00Z',
  });
  assert.equal(disabledTurn.pueContext.assertions.length, 0);

  // 7. Test cross-user isolation & /api/pue-correction profile wipe
  await assert.rejects(() =>
    applyMiruoPueCorrection({
      sessionId,
      userId: sessionId,
      authorizedUserId: 'wrong_user',
      correction: { action: 'delete_profile' },
    }),
  );

  const wipeViaSync = await syncMiruoMemory({
    sessionId,
    userId: sessionId,
    authorizedUserId: sessionId,
    pueSnapshot: disableRes.pueSnapshot,
    turns: [],
    correction: { action: 'delete_profile' },
    skipLlmExtraction: true,
  });
  assert.equal(wipeViaSync.pueProfileDeleted, true);
  assert.equal(Object.keys(wipeViaSync.pueSnapshot.users).length, 0);
  assert.equal(
    (
      Object.values(
        wipeViaSync.pueSnapshot.users[sessionId]?.assertions ?? ({} as Record<string, UnderstandingAssertion>),
      )
    ).length,
    0,
  );
  assert.equal(PUE_PIPELINE_VERSION.length > 0, true);
});
