import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemoryStoreAdapter } from './store';
import { MemoryController } from './controller';
import { retrieveFromMemorySnapshot, understandRetrievalQuery } from './retriever';

test('understandRetrievalQuery classifies profiles, time windows, and evidence escalation cues', () => {
  const hist = understandRetrievalQuery('What did we decide about Miruo back in November 2026? Give me exact wording.', {
    knownEntities: ['project_miruo'],
    now: '2026-11-24T04:00:00Z',
  });
  assert.equal(hist.profile, 'historical');
  assert.equal(hist.needsEvidence, true);
  assert.deepEqual(hist.targetEntities, ['project_miruo']);
  assert.ok(hist.timeWindow?.startAt?.startsWith('2026-11-01'));

  const pref = understandRetrievalQuery('What theme color style do I prefer?');
  assert.equal(pref.profile, 'preference');
  assert.ok(pref.targetCategories?.includes('preferences'));

  const banter = understandRetrievalQuery('Hey morning!');
  assert.equal(banter.profile, 'casual_banter');
  assert.equal(banter.maxRecords, 2);
});

test('retrieveFromMemorySnapshot applies hard filters, adaptive scoring, and RetrievalTrace logging', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const expNov = controller.appendExperience({
    sessionId: 'sess_r1',
    channel: 'chat',
    role: 'user',
    content: 'We decided to keep Miruo monochrome with darkened white-grey light surfaces.',
    occurredAt: '2026-11-18T10:00:00Z',
  });
  const expOld = controller.appendExperience({
    sessionId: 'sess_r1',
    channel: 'chat',
    role: 'user',
    content: 'Use bright pure white UI mode initially.',
    occurredAt: '2026-09-10T10:00:00Z',
  });
  const expSecret = controller.appendExperience({
    sessionId: 'sess_r1',
    channel: 'chat',
    role: 'user',
    content: 'Restricted vault code note.',
    occurredAt: '2026-11-23T10:00:00Z',
  });

  const oldPref = controller.commitMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'theme',
      entities: ['ui_theme'],
      topics: ['white_mode'],
      occurredAt: '2026-09-10T10:00:00Z',
      importance: 0.85,
      confidence: 0.9,
      summary: 'Previously used bright pure white UI.',
      content: 'Old white UI preference.',
      sourceRefs: [expOld.id],
      retentionPolicy: 'lifelong',
    },
    '2026-09-10T10:00:05Z',
  );

  const activePref = controller.supersedeMemory(
    oldPref.record.metadata.id,
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'theme',
      entities: ['ui_theme'],
      topics: ['monochrome', 'darkened_grey', 'contrast'],
      occurredAt: '2026-11-18T10:00:00Z',
      importance: 0.95,
      confidence: 0.98,
      summary: 'Prefers monochrome darkened white-grey light surface to reduce eye strain.',
      content: 'Current monochrome darkened white-grey preference.',
      sourceRefs: [expNov.id],
      retentionPolicy: 'lifelong',
      provenanceType: 'explicit_statement',
    },
    '2026-11-18T10:00:05Z',
  );

  const restrictedMem = controller.commitMemoryProposal(
    {
      type: 'semantic',
      category: 'identity',
      subcategory: 'restricted_note',
      entities: ['vault'],
      topics: ['monochrome'],
      occurredAt: '2026-11-23T10:00:00Z',
      importance: 0.99,
      confidence: 0.99,
      sensitivity: 'restricted',
      summary: 'Restricted private key note.',
      content: 'Should never be loaded by default retrieval.',
      sourceRefs: [expSecret.id],
    },
    '2026-11-23T10:00:05Z',
  );

  const result = retrieveFromMemorySnapshot(
    controller.getSnapshot(),
    'What exact wording did I say about monochrome darkened grey contrast in November 2026?',
  );

  assert.equal(result.memories.length, 1);
  assert.equal(result.memories[0].metadata.id, activePref.record.metadata.id);
  assert.deepEqual(result.evidenceRecords.map((e) => e.id), [expNov.id]);

  // Verify RetrievalTrace captures included, superseded, and sensitivity-blocked entries
  assert.equal(result.trace.scannedCount, 3);
  assert.equal(result.trace.filteredOutCount, 2);
  assert.deepEqual(result.trace.selectedIds, [activePref.record.metadata.id]);
  assert.deepEqual(result.trace.evidenceIdsLoaded, [expNov.id]);

  const oldTrace = result.trace.entries.find((e) => e.memoryId === oldPref.record.metadata.id);
  assert.equal(oldTrace?.exclusionReason, 'status_superseded');

  const secretTrace = result.trace.entries.find((e) => e.memoryId === restrictedMem.record.metadata.id);
  assert.equal(secretTrace?.exclusionReason, 'sensitivity_restricted_blocked');

  const activeTrace = result.trace.entries.find((e) => e.memoryId === activePref.record.metadata.id);
  assert.equal(activeTrace?.escalatedToEvidence, true);
});

test('retrieveFromMemorySnapshot pulls matching temporal nodes on historical queries without inflating casual banter', () => {
  const adapter = new InMemoryMemoryStoreAdapter();
  const controller = new MemoryController(adapter);

  const exp = controller.appendExperience({
    sessionId: 'sess_r2',
    channel: 'chat',
    role: 'user',
    content: 'Shipped Vercel Live Voice routing and Flash Lite chat router in November.',
    occurredAt: '2026-11-24T02:00:00Z',
  });

  controller.upsertTemporalNode(
    {
      granularity: 'month',
      start_at: '2026-11-01T00:00:00Z',
      end_at: '2026-11-30T23:59:59Z',
      summary: 'November focused on Miruo Vercel shipping and Live Voice reliability.',
      topics: ['vercel', 'live_voice', 'flash_lite'],
      entities: ['project_miruo'],
      key_decisions: ['Prioritize 500-RPD Flash Lite for chat'],
      open_loop_refs: [],
      child_refs: [],
      evidence_refs: [exp.id],
    },
    '2026-11-24T03:00:00Z',
  );

  const historicalResult = retrieveFromMemorySnapshot(
    controller.getSnapshot(),
    'What happened with Vercel in November 2026?',
  );
  assert.equal(historicalResult.temporalNodes.length, 1);
  assert.ok(historicalResult.temporalNodes[0].summary.includes('Vercel'));

  const banterResult = retrieveFromMemorySnapshot(controller.getSnapshot(), 'Hey!');
  assert.equal(banterResult.query.profile, 'casual_banter');
  assert.equal(banterResult.temporalNodes.length, 0);
  assert.equal(banterResult.evidenceRecords.length, 0);
});
