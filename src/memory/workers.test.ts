import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryController } from './controller';
import { InMemoryMemoryStoreAdapter } from './store';
import {
  extractJsonFromModelText,
  runConsolidationManagerWorker,
  runExperienceExtractorWorker,
  runIntegrityAuditorWorker,
  runKnowledgeSynthesizerWorker,
  runMemoryRetrieverPlannerWorker,
  runMetadataManagerWorker,
  runTaxonomyManagerWorker,
  type BackgroundLlmRequest,
} from './workers';
import { BackgroundMemoryCoordinator } from './backgroundCoordinator';

test('extractJsonFromModelText unwraps fenced JSON and rejects invalid payloads', () => {
  const parsed = extractJsonFromModelText('```json\n{"ok":true,"items":[1,2]}\n```') as {
    ok: boolean;
    items: number[];
  };
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.items, [1, 2]);

  assert.throws(() => extractJsonFromModelText('not json at all'));
});

test('Workers 1-3 extract structured proposals, enforce 9-category taxonomy, cite valid L0 refs, and detect supersedes', async () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const oldExp = controller.appendExperience({
    sessionId: 'sess_w1',
    channel: 'chat',
    role: 'user',
    content: 'Use pure stark white UI mode for daytime.',
    occurredAt: '2026-11-10T10:00:00Z',
  });

  const { record: oldPref } = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'ui_theme',
      entities: ['ui_theme'],
      topics: ['light_mode'],
      occurredAt: '2026-11-10T10:00:00Z',
      importance: 0.85,
      confidence: 0.95,
      summary: 'Previously preferred stark white UI mode.',
      content: 'User previously used pure white UI mode.',
      sourceRefs: [oldExp.id],
    },
    '2026-11-10T10:00:05Z',
  );

  const newExp = controller.appendExperience({
    sessionId: 'sess_w1',
    channel: 'chat',
    role: 'user',
    content: 'Switch daytime light mode to darkened cool-grey so it does not hurt my eyes.',
    occurredAt: '2026-11-24T04:00:00Z',
  });

  const llmCaller = async (req: BackgroundLlmRequest): Promise<string> => {
    if (req.worker === 'experience_extractor') {
      return JSON.stringify({
        candidates: [
          {
            type: 'preference',
            category: 'invented_bucket', // Should be sanitized to valid 9-bucket category
            subcategory: 'UI Theme',
            entities: ['UI Theme'],
            topics: ['Cool Grey', 'Eye Comfort'],
            importance: 0.92,
            confidence: 0.98,
            summary: 'Prefers darkened cool-grey light mode instead of stark white. mem_fake_123',
            content: 'Switched daytime light mode to darkened cool-grey for eye comfort.',
            sourceRefs: ['msg_invented_not_in_turn', newExp.id],
            provenanceType: 'explicit_statement',
          },
        ],
        resolvedLoopIds: [],
        sessionUpdate: {
          topic: 'UI contrast comfort',
          userIntent: 'refine light theme',
          activeEntities: ['ui_theme'],
          sessionDecisions: ['Use darkened cool-grey light mode'],
        },
      });
    }
    if (req.worker === 'taxonomy_manager') {
      return JSON.stringify({
        assignments: [
          {
            index: 0,
            category: 'preferences',
            subcategory: 'ui_theme',
            entities: ['ui_theme'],
            topics: ['cool_grey', 'contrast'],
          },
        ],
      });
    }
    if (req.worker === 'metadata_manager') {
      return JSON.stringify({
        patches: [
          {
            index: 0,
            importance: 0.94,
            confidence: 0.99,
            retentionPolicy: 'lifelong',
            provenanceType: 'explicit_statement',
            supersedes: oldPref.metadata.id,
          },
        ],
      });
    }
    return '{}';
  };

  const snap = controller.getSnapshot();
  const extracted = await runExperienceExtractorWorker(
    {
      sessionId: 'sess_w1',
      experiences: [newExp],
      existingMemories: Object.values(snap.memories),
      knownEntities: ['ui_theme'],
    },
    { llmCaller },
  );

  assert.equal(extracted.candidates.length, 1);
  assert.deepEqual(extracted.candidates[0].sourceRefs, [newExp.id]);
  assert.equal(extracted.candidates[0].summary.includes('mem_fake_123'), false);

  const assignments = await runTaxonomyManagerWorker(
    { candidates: extracted.candidates, knownEntities: ['ui_theme'] },
    { llmCaller },
  );
  assert.equal(assignments[0].category, 'preferences');
  assert.equal(assignments[0].subcategory, 'ui_theme');

  const proposals = await runMetadataManagerWorker(
    {
      candidates: extracted.candidates,
      assignments,
      existingMemories: Object.values(snap.memories),
    },
    { llmCaller, nowIso: '2026-11-24T04:00:05Z' },
  );

  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].supersedes, oldPref.metadata.id);

  const committed = controller.commitMemoryProposal(proposals[0], '2026-11-24T04:00:05Z');
  assert.equal(committed.supersededId, oldPref.metadata.id);
  assert.equal(
    controller.getSnapshot().memories[oldPref.metadata.id].metadata.status,
    'superseded',
  );
});

test('Worker 4 Consolidation Manager enforces anti-drift reconciliation against underlying episodes', async () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  await assert.rejects(() =>
    runConsolidationManagerWorker(
      {
        granularity: 'week',
        start_at: '2026-11-18T00:00:00Z',
        end_at: '2026-11-24T23:59:59Z',
        childNodes: [],
        episodes: [],
        experiences: [],
      },
      { llmCaller: async () => '{"summary":"Drifted summary"}' },
    ),
  );

  const exp = controller.appendExperience({
    sessionId: 'sess_w4',
    channel: 'chat',
    role: 'user',
    content: 'Finalized Miruo Flash Lite 500-RPD routing and Vercel live token fallback.',
    occurredAt: '2026-11-24T02:00:00Z',
  });
  const { record: ep } = controller.commitMemoryProposal(
    {
      type: 'episodic',
      category: 'events_decisions',
      subcategory: 'routing',
      entities: ['project_miruo'],
      topics: ['flash_lite', 'vercel'],
      occurredAt: '2026-11-24T02:00:00Z',
      importance: 0.9,
      confidence: 0.95,
      summary: 'Finalized Flash Lite routing and Vercel live token fallback.',
      content: 'Routing decision content.',
      sourceRefs: [exp.id],
    },
    '2026-11-24T02:00:05Z',
  );

  const proposal = await runConsolidationManagerWorker(
    {
      granularity: 'day',
      start_at: '2026-11-24T00:00:00Z',
      end_at: '2026-11-24T23:59:59Z',
      childNodes: [],
      episodes: [ep],
      experiences: [exp],
    },
    {
      llmCaller: async () =>
        JSON.stringify({
          summary: 'Day focused on Flash Lite 500-RPD routing and Vercel live voice stability.',
          topics: ['flash_lite', 'vercel'],
          entities: ['project_miruo'],
          key_decisions: ['Prioritize 500-RPD Flash Lite tiers'],
          open_loop_refs: [],
          evidence_refs: ['msg_invented', ep.metadata.id, exp.id],
        }),
    },
  );

  assert.deepEqual(proposal.evidence_refs, [ep.metadata.id, exp.id]);
  const node = controller.upsertTemporalNode(proposal, '2026-11-24T03:00:00Z');
  assert.equal(node.consolidation_status, 'reconciled');
});

test('Worker 5 & Worker 6 synthesize multi-episode insights, strip jargon from Core Memory, and assist ambiguous retrieval queries', async () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const exp1 = controller.appendExperience({
    sessionId: 'sess_w5',
    channel: 'chat',
    role: 'user',
    content: 'I focus better late at night when shipping architecture.',
    occurredAt: '2026-11-20T23:00:00Z',
  });
  const exp2 = controller.appendExperience({
    sessionId: 'sess_w5',
    channel: 'chat',
    role: 'user',
    content: 'Another late night sprint got the retriever finished cleanly.',
    occurredAt: '2026-11-23T23:30:00Z',
  });

  const { record: rec1 } = controller.commitMemoryProposal({
    type: 'episodic',
    category: 'projects',
    subcategory: 'workflow',
    entities: ['project_miruo'],
    topics: ['late_night', 'focus'],
    occurredAt: '2026-11-20T23:00:00Z',
    importance: 0.8,
    confidence: 0.9,
    summary: 'Ships deep architecture late at night.',
    content: 'Deep work happens late at night.',
    sourceRefs: [exp1.id],
  });

  const synth = await runKnowledgeSynthesizerWorker(controller.getSnapshot(), {
    llmCaller: async () =>
      JSON.stringify({
        insights: [
          {
            summary: 'Single-source unbacked claim',
            content: 'Should be rejected because it only cites 1 L0 ref.',
            entities: ['project_miruo'],
            topics: ['focus'],
            importance: 0.5,
            confidence: 0.4,
            sourceRefs: [exp1.id],
          },
          {
            summary: 'Consistently enters deep architectural flow during late-night sprints.',
            content: 'Multiple late-night sessions correlate with major architectural milestones.',
            entities: ['project_miruo'],
            topics: ['late_night', 'deep_work'],
            importance: 0.86,
            confidence: 0.82,
            sourceRefs: [exp1.id, exp2.id],
          },
        ],
        coreMemory: {
          profileSummary: 'Builder crafting MIRUO during late-night sessions without Working Memory Workspace jargon.',
          communicationPreferences: ['Crisp direct feedback'],
          activeGoals: ['Complete hierarchical memory phases'],
          activeProjects: ['MIRUO'],
          keyRelationships: [],
          priorityOpenLoops: [],
          recordRefs: [rec1.metadata.id, 'mem_nonexistent'],
        },
      }),
    nowIso: '2026-11-24T04:00:00Z',
  });

  assert.equal(synth.insightProposals.length, 1);
  assert.deepEqual(synth.insightProposals[0].sourceRefs, [exp1.id, exp2.id]);
  assert.deepEqual(synth.coreMemoryProposal.recordRefs, [rec1.metadata.id]);
  assert.equal(
    /Working Memory Workspace/i.test(synth.coreMemoryProposal.profileSummary),
    false,
  );

  // Worker 6 query planner refinement + fallback safety
  const refined = await runMemoryRetrieverPlannerWorker(
    {
      rawText: 'How did that late thing go?',
      sessionId: 'sess_w5',
      knownEntities: ['project_miruo'],
    },
    {
      llmCaller: async () =>
        JSON.stringify({
          profile: 'historical',
          targetCategories: ['projects', 'insights'],
          targetEntities: ['project_miruo'],
          targetTopics: ['late_night'],
          needsEvidence: true,
        }),
    },
  );
  assert.equal(refined.profile, 'historical');
  assert.equal(refined.needsEvidence, true);
  assert.deepEqual(refined.targetEntities, ['project_miruo']);

  const fallbackQuery = await runMemoryRetrieverPlannerWorker(
    { rawText: 'What theme do I prefer?', sessionId: 'sess_w5' },
    {
      llmCaller: async () => {
        throw new Error('Transient worker failure');
      },
    },
  );
  assert.equal(fallbackQuery.profile, 'preference');
});

test('Worker 7 Integrity Auditor & BackgroundMemoryCoordinator execute non-blocking cycles and repair conflicts/stale loops', async () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const expOld = controller.appendExperience({
    sessionId: 'sess_coord',
    channel: 'chat',
    role: 'user',
    content: 'Remind me to check old prototype.',
    occurredAt: '2026-09-01T10:00:00Z',
  });
  const expPref1 = controller.appendExperience({
    sessionId: 'sess_coord',
    channel: 'chat',
    role: 'user',
    content: 'Use serif typography.',
    occurredAt: '2026-10-01T10:00:00Z',
  });
  const expPref2 = controller.appendExperience({
    sessionId: 'sess_coord',
    channel: 'chat',
    role: 'user',
    content: 'Use DM Sans typography.',
    occurredAt: '2026-11-20T10:00:00Z',
  });

  // Stale open loop (>45 days old)
  const { record: staleLoop } = controller.commitMemoryProposal(
    {
      type: 'open_loop',
      category: 'open_loops',
      subcategory: 'prototype',
      entities: ['project_miruo'],
      topics: ['prototype'],
      occurredAt: '2026-09-01T10:00:00Z',
      importance: 0.5,
      confidence: 0.8,
      summary: 'Check old prototype.',
      content: 'Old prototype check.',
      sourceRefs: [expOld.id],
    },
    '2026-09-01T10:00:05Z',
  );

  // Conflicting active preferences on identical entity + subcategory
  const { record: oldConflict } = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'typography',
      entities: ['ui_theme'],
      topics: ['font'],
      occurredAt: '2026-10-01T10:00:00Z',
      importance: 0.7,
      confidence: 0.9,
      summary: 'Use serif typography.',
      content: 'Serif font preference.',
      sourceRefs: [expPref1.id],
    },
    '2026-10-01T10:00:05Z',
  );

  const { record: newerPref } = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'typography',
      entities: ['ui_theme'],
      topics: ['font'],
      occurredAt: '2026-11-20T10:00:00Z',
      importance: 0.85,
      confidence: 0.95,
      summary: 'Use DM Sans typography.',
      content: 'DM Sans font preference.',
      sourceRefs: [expPref2.id],
    },
    '2026-11-20T10:00:05Z',
  );

  const findings = await runIntegrityAuditorWorker(controller.getSnapshot(), {
    nowIso: '2026-11-24T04:30:00Z',
    useLlmSemanticAudit: false,
  });
  assert.ok(findings.some((f) => f.kind === 'stale_open_loop' && f.affectedIds.includes(staleLoop.metadata.id)));
  assert.ok(findings.some((f) => f.kind === 'contradiction' && f.replacementId === newerPref.metadata.id));

  const coordinator = new BackgroundMemoryCoordinator(controller, {
    llmCaller: async (req) => {
      if (req.worker === 'experience_extractor') {
        return JSON.stringify({
          candidates: [
            {
              type: 'semantic',
              category: 'projects',
              subcategory: 'memory_system',
              entities: ['project_miruo'],
              topics: ['workers', 'background'],
              importance: 0.9,
              confidence: 0.92,
              summary: 'Background workers propose structured updates to the controller.',
              content: 'Coordinated background workers execute silently via Flash Lite.',
              sourceRefs: [],
              provenanceType: 'explicit_statement',
            },
          ],
          resolvedLoopIds: [],
          sessionUpdate: {
            topic: 'Background worker verification',
            userIntent: 'verify Phase 5 pipeline',
            activeEntities: ['project_miruo'],
          },
        });
      }
      if (req.worker === 'taxonomy_manager') {
        return JSON.stringify({
          assignments: [
            {
              index: 0,
              category: 'projects',
              subcategory: 'memory_system',
              entities: ['project_miruo'],
              topics: ['workers', 'background'],
            },
          ],
        });
      }
      if (req.worker === 'metadata_manager') {
        return JSON.stringify({
          patches: [{ index: 0, importance: 0.9, confidence: 0.95, retentionPolicy: 'lifelong' }],
        });
      }
      if (req.worker === 'consolidation_manager') {
        return JSON.stringify({
          summary: 'Consolidated background worker testing and typography updates.',
          topics: ['workers', 'typography'],
          entities: ['project_miruo'],
          key_decisions: ['Use DM Sans typography'],
          open_loop_refs: [],
          evidence_refs: [newerPref.metadata.id],
        });
      }
      if (req.worker === 'knowledge_synthesizer') {
        return JSON.stringify({
          insights: [],
          coreMemory: {
            profileSummary: 'Focused on crisp monochrome design and reliable background continuity.',
            communicationPreferences: ['Direct and grounded'],
            activeGoals: ['Complete Phase 5'],
            activeProjects: ['MIRUO'],
            keyRelationships: [],
            priorityOpenLoops: [],
            recordRefs: [newerPref.metadata.id],
          },
        });
      }
      return JSON.stringify({ audit_findings: [] });
    },
  });

  // 1. Pre-turn preparation updates Session Working Memory & packs L4 context cleanly
  const prepared = await coordinator.prepareTurnContext({
    sessionId: 'sess_coord',
    channelMode: 'chat',
    baseSystemInstruction: 'You are MIRUO.',
    recentTurns: [{ role: 'user', content: 'What font style do we use for Miruo?' }],
    nowIso: '2026-11-24T04:30:00Z',
  });
  assert.ok(prepared.systemInstruction.includes('DM Sans'));

  // 2. Non-blocking scheduled post-turn cycle runs cleanly & flush() completes
  const scheduled = coordinator.schedulePostTurnCycle({
    sessionId: 'sess_coord',
    turns: [
      {
        id: 'turn_u1',
        role: 'user',
        content: 'Make sure the background workers stay silent and atomic.',
        occurredAt: '2026-11-24T04:31:00Z',
      },
    ],
    nowIso: '2026-11-24T04:31:00Z',
    forceConsolidation: true,
    forceSynthesis: true,
    forceAudit: true,
  });

  await coordinator.flush();
  const report = await scheduled;

  assert.equal(report.errors.length, 0);
  assert.equal(report.committedMemoryIds.length, 1);
  assert.ok(report.upsertedTemporalNodeIds.length >= 1);
  assert.equal(report.coreMemoryUpdated, true);
  assert.ok(report.repairedMemoryIds.includes(staleLoop.metadata.id));
  assert.ok(report.repairedMemoryIds.includes(oldConflict.metadata.id));

  const finalSnap = controller.getSnapshot();
  assert.equal(finalSnap.memories[staleLoop.metadata.id].metadata.status, 'archived');
  assert.equal(finalSnap.memories[oldConflict.metadata.id].metadata.status, 'superseded');
  assert.equal(finalSnap.memories[newerPref.metadata.id].metadata.status, 'active');
  assert.ok(finalSnap.coreMemory?.profileSummary.includes('monochrome'));
});
