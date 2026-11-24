import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemoryStoreAdapter } from './store';
import { MemoryController, MemoryControllerError } from './controller';
import { buildNavigationManifest } from './manifest';

test('migrateLegacyMessages converts valid thread turns into L0 ExperienceRecords idempotently', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const legacy = [
    { id: 'm1', role: 'user' as const, content: 'Let us design v2 memory.', createdAt: 1_700_000_000_000 },
    { id: 'm2', role: 'assistant' as const, content: 'Great, start with metadata.', createdAt: 1_700_000_005_000 },
    { id: 'm3', role: 'assistant' as const, content: 'Upstream failed.', createdAt: 1_700_000_010_000, isError: true },
  ];

  const firstRun = controller.migrateLegacyMessages(legacy, 'sess_main');
  assert.equal(firstRun.added, 2);
  assert.equal(firstRun.skipped, 1);

  const secondRun = controller.migrateLegacyMessages(legacy, 'sess_main');
  assert.equal(secondRun.added, 0);
  assert.equal(Object.keys(controller.getSnapshot().experiences).length, 2);
});

test('commitMemoryProposal enforces L0 provenance and records versioned supersedes history', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  assert.throws(
    () =>
      controller.commitMemoryProposal({
        type: 'preference',
        category: 'preferences',
        subcategory: 'theme',
        entities: ['ui_theme'],
        topics: ['contrast'],
        occurredAt: '2026-11-24T01:00:00Z',
        importance: 0.85,
        confidence: 0.95,
        summary: 'Prefers dark mode.',
        content: 'User prefers dark mode.',
        sourceRefs: ['msg_missing'],
      }),
    MemoryControllerError,
  );

  const exp1 = controller.appendExperience({
    sessionId: 'sess_1',
    channel: 'chat',
    role: 'user',
    content: 'Use bright light mode for now.',
    occurredAt: '2026-11-20T10:00:00Z',
  });

  const first = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'theme',
      entities: ['ui_theme'],
      topics: ['theme'],
      occurredAt: '2026-11-20T10:00:00Z',
      importance: 0.8,
      confidence: 0.95,
      summary: 'Previously preferred bright light mode.',
      content: 'User initially used bright light mode.',
      sourceRefs: [exp1.id],
      retentionPolicy: 'lifelong',
      provenanceType: 'explicit_statement',
    },
    '2026-11-20T10:00:05Z',
  );

  const exp2 = controller.appendExperience({
    sessionId: 'sess_1',
    channel: 'chat',
    role: 'user',
    content: 'Fix white mode to darkened white grey so it stops straining my eyes.',
    occurredAt: '2026-11-24T01:00:00Z',
  });

  const replacement = controller.supersedeMemory(
    first.record.metadata.id,
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'theme',
      entities: ['ui_theme'],
      topics: ['contrast', 'theme'],
      occurredAt: '2026-11-24T01:00:00Z',
      importance: 0.9,
      confidence: 0.98,
      summary: 'Prefers darkened white-grey light surface to avoid eye strain.',
      content: 'User switched light mode to darkened cool-grey to reduce eye strain.',
      sourceRefs: [exp2.id],
      retentionPolicy: 'lifelong',
      provenanceType: 'explicit_statement',
    },
    '2026-11-24T01:00:05Z',
  );

  assert.equal(replacement.supersededId, first.record.metadata.id);
  const snap = controller.getSnapshot();
  assert.equal(snap.memories[first.record.metadata.id].metadata.status, 'superseded');
  assert.equal(snap.memories[first.record.metadata.id].metadata.temporal.valid_until, '2026-11-24T01:00:05Z');
  assert.equal(snap.memories[replacement.record.metadata.id].metadata.supersedes, first.record.metadata.id);
});

test('upsertTemporalNode, recordMemoryAccess, resolveOpenLoop, and retention expiration maintain integrity', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const exp = controller.appendExperience({
    sessionId: 'sess_2',
    channel: 'live',
    role: 'user',
    content: 'Need to ship Vercel routing before Friday.',
    occurredAt: '2026-11-24T02:00:00Z',
  });

  const { record: loop } = controller.commitMemoryProposal(
    {
      type: 'open_loop',
      category: 'open_loops',
      subcategory: 'deployment',
      entities: ['project_miruo'],
      topics: ['vercel', 'live_voice'],
      occurredAt: '2026-11-24T02:00:00Z',
      importance: 0.92,
      confidence: 0.95,
      summary: 'Ship Vercel Live Voice routing before Friday.',
      content: 'Pending deployment task for Vercel Live Voice.',
      sourceRefs: [exp.id],
      retentionPolicy: 'standard',
    },
    '2026-11-24T02:00:01Z',
  );

  const { record: ephemeralRec } = controller.commitMemoryProposal(
    {
      type: 'episodic',
      category: 'knowledge',
      subcategory: 'scratch',
      entities: ['temp_note'],
      topics: ['scratch'],
      occurredAt: '2026-11-20T02:00:00Z',
      importance: 0.2,
      confidence: 0.5,
      summary: 'Temporary test output note.',
      content: 'Transient test check.',
      sourceRefs: [exp.id],
      retentionPolicy: 'ephemeral',
    },
    '2026-11-20T02:00:01Z',
  );

  const node = controller.upsertTemporalNode(
    {
      granularity: 'day',
      start_at: '2026-11-24T00:00:00Z',
      end_at: '2026-11-24T23:59:59Z',
      summary: 'Focused on stabilizing Vercel Live Voice routing.',
      topics: ['vercel', 'live_voice'],
      entities: ['project_miruo'],
      key_decisions: ['Use model discovery fallback on /api/live-token'],
      open_loop_refs: [loop.metadata.id],
      child_refs: [],
      evidence_refs: [exp.id, loop.metadata.id],
    },
    '2026-11-24T03:00:00Z',
  );

  assert.equal(node.consolidation_status, 'reconciled');
  assert.equal(node.coverage.message_count, 1);
  assert.equal(node.coverage.episode_count, 1);

  assert.equal(controller.recordMemoryAccess([loop.metadata.id], '2026-11-24T03:05:00Z'), 1);
  assert.equal(controller.getSnapshot().memories[loop.metadata.id].metadata.access_count, 1);

  controller.resolveOpenLoop(loop.metadata.id, 'resolved', '2026-11-24T03:10:00Z');
  assert.equal(controller.getSnapshot().memories[loop.metadata.id].metadata.status, 'resolved');

  const pruned = controller.removeOrExpireByRetention('2026-11-24T03:15:00Z');
  assert.deepEqual(pruned.removedMemoryIds, [ephemeralRec.metadata.id]);
  assert.ok(controller.getSnapshot().memories[loop.metadata.id]);
});

test('buildNavigationManifest summarizes L1 metadata and temporal inventory with pagination', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const exp = controller.appendExperience({
    sessionId: 'sess_3',
    channel: 'chat',
    role: 'user',
    content: 'Working on MIRUO architecture and planning goal.',
    occurredAt: '2026-11-24T03:00:00Z',
  });

  controller.commitMemoryProposal(
    {
      type: 'semantic',
      category: 'projects',
      subcategory: 'architecture',
      entities: ['project_miruo'],
      topics: ['hierarchical_memory'],
      occurredAt: '2026-11-24T03:00:00Z',
      importance: 0.95,
      confidence: 0.95,
      summary: 'MIRUO v2 uses five-layer hierarchical memory.',
      content: 'Full architecture details.',
      sourceRefs: [exp.id],
    },
    '2026-11-24T03:00:05Z',
  );

  controller.commitMemoryProposal(
    {
      type: 'open_loop',
      category: 'open_loops',
      subcategory: 'roadmap',
      entities: ['project_miruo'],
      topics: ['phase_3'],
      occurredAt: '2026-11-24T03:01:00Z',
      importance: 0.88,
      confidence: 0.9,
      summary: 'Build metadata-first retriever in Phase 3.',
      content: 'Open task for Phase 3.',
      sourceRefs: [exp.id],
    },
    '2026-11-24T03:01:05Z',
  );

  controller.upsertTemporalNode(
    {
      granularity: 'day',
      start_at: '2026-11-24T00:00:00Z',
      end_at: '2026-11-24T23:59:59Z',
      summary: 'Started v2 phases.',
      topics: ['architecture'],
      entities: ['project_miruo'],
      key_decisions: [],
      open_loop_refs: [],
      child_refs: [],
      evidence_refs: [exp.id],
    },
    '2026-11-24T03:02:00Z',
  );

  const snap = controller.getSnapshot();
  const page0 = buildNavigationManifest(snap, {
    page: 0,
    pageSize: 1,
    nowMs: Date.parse('2026-11-24T03:05:00Z'),
  });

  assert.equal(page0.categories.length, 1);
  assert.equal(page0.hasMore, true);
  assert.equal(page0.activeEntityCount, 1);
  assert.equal(page0.unresolvedOpenLoops, 1);
  assert.equal(page0.temporalInventory.day, 1);
  assert.equal(page0.temporalInventory.latestDayAt, '2026-11-24T23:59:59Z');
});
