import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTEXT_BUDGET_POLICY,
  MEMORY_CATEGORIES,
  createDeterministicId,
  sanitizeMemoryProposal,
  type MemoryCategory,
} from './contracts';
import { MemoryController } from './controller';
import {
  InMemoryMemoryStoreAdapter,
  createEmptyMemorySnapshot,
} from './store';
import {
  assembleWorkingMemoryWorkspace,
  formatWorkspaceContextBlock,
} from './workspace';
import {
  packInferenceContext,
  packInferenceContextWithProvider,
  type ConversationTurnInput,
} from './contextManager';

function seedMultiYearArchive(options: {
  recordCount: number;
  nowIso?: string;
}): {
  adapter: InMemoryMemoryStoreAdapter;
  controller: MemoryController;
  recentExperienceIds: string[];
} {
  const nowIso = options.nowIso ?? '2026-11-24T04:00:00Z';
  const baseMs = Date.parse(nowIso);
  const snapshot = createEmptyMemorySnapshot(nowIso);
  const recentExperienceIds: string[] = [];

  for (let i = 0; i < options.recordCount; i++) {
    const dayOffset = Math.floor((i * 730) / Math.max(1, options.recordCount));
    const occurredAt = new Date(baseMs - dayOffset * 24 * 60 * 60 * 1000).toISOString();
    const category = MEMORY_CATEGORIES[i % MEMORY_CATEGORIES.length] as MemoryCategory;
    const expId = createDeterministicId('message', `seed:${i}:${occurredAt}`);

    snapshot.experiences[expId] = {
      id: expId,
      sessionId: `sess_${Math.floor(i / 10)}`,
      channel: i % 5 === 0 ? 'live' : 'chat',
      role: 'user',
      content: `Archive experience #${i}: detailed discussion about Miruo architecture, business strategy, and roadmap milestone ${i}. ${'Context detail '.repeat(18)}`,
      occurredAt,
    };

    if (i < 3) {
      recentExperienceIds.push(expId);
    }

    const validated = sanitizeMemoryProposal(
      {
        type:
          category === 'open_loops'
            ? 'open_loop'
            : category === 'preferences'
              ? 'preference'
              : category === 'insights'
                ? 'insight'
                : 'episodic',
        category,
        subcategory: `sub_${i % 6}`,
        entities: ['project_miruo', `milestone_${i % 25}`],
        topics: ['miruo', 'architecture', 'business_strategy', `topic_${i % 15}`],
        occurredAt,
        importance: Math.min(1, 0.45 + (i % 55) / 100),
        confidence: i % 7 === 0 ? 0.55 : 0.9,
        summary: `Milestone ${i} decision regarding Miruo ${category} and strategy execution.`,
        content: `Full record body for milestone ${i}: ${'Detailed engineering and product rationale. '.repeat(22)}`,
        sourceRefs: [expId],
        retentionPolicy: 'lifelong',
        provenanceType: 'explicit_statement',
      },
      occurredAt,
    );
    if (validated.sanitized) {
      snapshot.memories[validated.sanitized.metadata.id] = validated.sanitized;
    }

    if (i % 40 === 0) {
      const startIso = new Date(Date.parse(occurredAt) - 12 * 60 * 60 * 1000).toISOString();
      const granularity = i % 120 === 0 ? 'month' : 'day';
      const tempId = createDeterministicId('temporal', `${granularity}:${startIso}:${occurredAt}`);
      snapshot.temporalNodes[tempId] = {
        id: tempId,
        granularity,
        start_at: startIso,
        end_at: occurredAt,
        summary: `Temporal digest around milestone ${i} covering Miruo business strategy and releases.`,
        topics: ['miruo', 'business_strategy'],
        entities: ['project_miruo'],
        key_decisions: [`Decision at milestone ${i}`],
        open_loop_refs: [],
        child_refs: [],
        evidence_refs: [expId],
        coverage: { message_count: 1, episode_count: 0, completeness_score: 1 },
        consolidation_status: 'reconciled',
        version: 1,
        updatedAt: occurredAt,
      };
    }
  }

  const adapter = new InMemoryMemoryStoreAdapter(snapshot);
  const controller = new MemoryController(adapter);

  controller.setCoreMemory({
    profileSummary: 'Builder focused on MIRUO monochrome personal intelligence.',
    communicationPreferences: ['Direct, sharp prose without robotic preambles'],
    activeGoals: ['Ship continuity features cleanly without altering UI'],
    activeProjects: ['MIRUO v2 architecture'],
    keyRelationships: ['Core engineering collaborators'],
    priorityOpenLoops: ['Complete Phase 4–6 integration'],
    recordRefs: [],
  });

  controller.updateSessionMemory('sess_active', {
    topic: 'Phase 4 context budgeting',
    userIntent: 'Verify 25K-40K target and 185K hard ceiling',
    activeEntities: ['project_miruo'],
    sessionDecisions: ['Keep daily continuity notes concise'],
    unresolvedQuestions: ['How does deep recall expand Component D safely?'],
  });

  return { adapter, controller, recentExperienceIds };
}

test('packInferenceContext maintains 25K-40K normal operating footprint even on large multi-year archives', () => {
  const { controller } = seedMultiYearArchive({ recordCount: 600 });
  const snapshot = controller.getSnapshot();

  const recentTurns: ConversationTurnInput[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `turn_${idx}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `Turn ${idx}: Let us review our current architecture plan for Miruo. ${'Working through clean modular details. '.repeat(12)}`,
  }));

  const packed = packInferenceContext(snapshot, {
    sessionId: 'sess_active',
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO — a sharp, perceptive thinking partner.',
    recentTurns,
    queryText: 'How is our Miruo architecture plan looking?',
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.equal(packed.allocation.policyCeiling, DEFAULT_CONTEXT_BUDGET_POLICY.hardCeilingTokens);
  assert.ok(
    packed.allocation.totalEstimatedTokens <= DEFAULT_CONTEXT_BUDGET_POLICY.normalOperatingTargetMax,
    `Expected normal turn <= 40000 tokens, got ${packed.allocation.totalEstimatedTokens}`,
  );
  assert.ok(packed.allocation.remainingHeadroom >= 145_000);
  assert.equal(packed.allocation.deepRecallExpanded, false);
  assert.ok(packed.retrievalTrace.scannedCount === 600);
  assert.ok(packed.workspace.retrievedPayload.memories.length <= 8);
});

test('packInferenceContext expands Component D for deep historical recall while preserving 185K ceiling', () => {
  const { controller } = seedMultiYearArchive({ recordCount: 450 });
  const snapshot = controller.getSnapshot();

  const packed = packInferenceContext(snapshot, {
    sessionId: 'sess_active',
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO — a sharp, perceptive thinking partner.',
    recentTurns: [
      {
        role: 'user',
        content: 'Give me exact wording from our November 2026 business strategy history and milestones.',
      },
    ],
    deepRecall: true,
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.equal(packed.allocation.deepRecallExpanded, true);
  assert.ok(
    packed.workspace.retrievedPayload.memories.length > 8,
    'Deep recall should load more than normal 8-record cap',
  );
  assert.ok(packed.workspace.retrievedPayload.temporalNodes.length >= 1);
  assert.ok(packed.workspace.retrievedPayload.evidenceRecords.length >= 1);
  assert.ok(packed.allocation.totalEstimatedTokens <= DEFAULT_CONTEXT_BUDGET_POLICY.hardCeilingTokens);
});

test('packInferenceContext deduplicates memories and L0 evidence already present in recent turns', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const expRecent = controller.appendExperience({
    sessionId: 'sess_dedup',
    channel: 'chat',
    role: 'user',
    content: 'We decided to keep MIRUO strictly monochrome with cool darkened grey light surfaces.',
    occurredAt: '2026-11-24T03:55:00Z',
  });

  const expOlder = controller.appendExperience({
    sessionId: 'sess_dedup',
    channel: 'chat',
    role: 'user',
    content: 'Use Gemini Flash Lite 500 RPD tiers first for chat routing.',
    occurredAt: '2026-11-10T03:55:00Z',
  });

  const { record: recentMem } = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'theme',
      entities: ['project_miruo'],
      topics: ['monochrome', 'darkened_grey'],
      occurredAt: '2026-11-24T03:55:00Z',
      importance: 0.95,
      confidence: 0.55, // Low confidence normally triggers L0 evidence escalation
      summary: 'Monochrome darkened grey light surfaces preference.',
      content: 'We decided to keep MIRUO strictly monochrome with cool darkened grey light surfaces.',
      sourceRefs: [expRecent.id],
    },
    '2026-11-24T03:55:05Z',
  );

  const { record: olderMem } = controller.commitMemoryProposal(
    {
      type: 'semantic',
      category: 'projects',
      subcategory: 'routing',
      entities: ['project_miruo'],
      topics: ['flash_lite', 'monochrome'],
      occurredAt: '2026-11-10T03:55:00Z',
      importance: 0.9,
      confidence: 0.95,
      summary: 'Use Gemini Flash Lite 500 RPD tiers first for chat routing.',
      content: 'Chat routing prioritizes 500 RPD Flash Lite tiers.',
      sourceRefs: [expOlder.id],
    },
    '2026-11-10T03:55:05Z',
  );

  const packed = packInferenceContext(controller.getSnapshot(), {
    sessionId: 'sess_dedup',
    baseSystemInstruction: 'You are MIRUO.',
    recentTurns: [
      {
        experienceId: expRecent.id,
        role: 'user',
        content: 'We decided to keep MIRUO strictly monochrome with cool darkened grey light surfaces.',
      },
      {
        role: 'user',
        content: 'What about our Flash Lite routing and monochrome setup for Miruo?',
      },
    ],
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.ok(packed.deduplicatedRecordIds.includes(recentMem.metadata.id));
  assert.ok(
    !packed.workspace.retrievedPayload.memories.some((m) => m.metadata.id === recentMem.metadata.id),
    'Memory whose source_ref is already verbatim in recent turns should be deduplicated out',
  );
  assert.ok(
    packed.workspace.retrievedPayload.memories.some((m) => m.metadata.id === olderMem.metadata.id),
    'Older non-recent memory should remain in Component D',
  );
});

test('packInferenceContext enforces strict 185K hard ceiling under massive multi-year archives and oversized inputs', () => {
  const { controller } = seedMultiYearArchive({ recordCount: 900 });
  const snapshot = controller.getSnapshot();

  const hugeTurns: ConversationTurnInput[] = Array.from({ length: 80 }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `Long turn ${idx}: ${'Detailed multi-paragraph architectural discussion. '.repeat(120)}`,
  }));

  const oversizedBasePrompt = `You are MIRUO.\n${'Persona anchor note. '.repeat(25_000)}`;

  const packed = packInferenceContext(snapshot, {
    sessionId: 'sess_active',
    baseSystemInstruction: oversizedBasePrompt,
    recentTurns: hugeTurns,
    deepRecall: true,
    providerAccounting: {
      reasoningTokens: 4_000,
      cachedTokens: 2_500,
    },
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.ok(
    packed.allocation.totalEstimatedTokens <= 185_000,
    `Hard ceiling breached: ${packed.allocation.totalEstimatedTokens}`,
  );
  assert.ok(packed.allocation.remainingHeadroom >= 0);
  assert.equal(packed.cachedTokenCount, 2_500);
  assert.ok(packed.recentMessages.length >= 1);
});

test('workspace formatter emits natural continuity without leaking internal IDs or system jargon', () => {
  const { controller } = seedMultiYearArchive({ recordCount: 25 });
  const assembled = assembleWorkingMemoryWorkspace(controller.getSnapshot(), {
    sessionId: 'sess_active',
    queryText: 'Exactly what did we decide about Miruo business strategy?',
    nowIso: '2026-11-24T04:00:00Z',
  });

  const block = formatWorkspaceContextBlock(assembled.workspace, { mode: 'chat' });
  assert.ok(block.length > 0);
  assert.equal(/\b(mem_|msg_|ep_|temp_|ent_|trace_)/.test(block), false);
  assert.equal(/Working Memory Workspace|RetrievalTrace|MetadataEnvelope/i.test(block), false);
});

test('packInferenceContextWithProvider reconciles provider countTokens and re-packs on overflow', async () => {
  const { controller } = seedMultiYearArchive({ recordCount: 120 });
  const snapshot = controller.getSnapshot();
  let callCount = 0;

  const packed = await packInferenceContextWithProvider(snapshot, {
    sessionId: 'sess_active',
    baseSystemInstruction: 'You are MIRUO.',
    recentTurns: [
      {
        role: 'user',
        content: 'Give me full history on Miruo strategy and decisions.',
      },
    ],
    deepRecall: true,
    model: 'gemini-3.5-flash-lite',
    countTokensHook: async () => {
      callCount += 1;
      // Simulate provider reporting overflow on first pass, then safe count after re-pack
      return callCount === 1 ? 182_500 : 34_200;
    },
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.equal(callCount, 2);
  assert.equal(packed.providerTokenCount, 34_200);
  assert.ok(
    packed.allocation.totalEstimatedTokens <= 185_000,
    `Expected <= 185000 after provider rebalance, got ${packed.allocation.totalEstimatedTokens}`,
  );
});
