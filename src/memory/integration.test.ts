import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearRetrievalTraces,
  clearServerSessionStore,
  getRecentRetrievalTraces,
  prepareServerTurnContext,
  recordCompletedTurnExperiences,
  runServerMemorySync,
} from './serverMemory';
import { MemoryController } from './controller';
import { InMemoryMemoryStoreAdapter, createEmptyMemorySnapshot } from './store';
import {
  buildCompactMemoryTransportSnapshot,
  mergeMemorySnapshots,
} from './transport';
import { loadMiruoPersonaPrompt } from '../server/miruoApi';

test('transport snapshot compaction preserves referenced L0 source_refs and merges versioned L2 memories', () => {
  const adapter = new InMemoryMemoryStoreAdapter(createEmptyMemorySnapshot('2026-11-20T10:00:00Z'));
  const controller = new MemoryController(adapter);

  const refExp = controller.appendExperience({
    sessionId: 's_compact',
    channel: 'chat',
    role: 'user',
    content: 'Project Miruo uses a strict black-and-white monochrome palette.',
    occurredAt: '2026-11-20T10:00:00Z',
  });

  // Add bulk unreferenced experiences
  for (let i = 0; i < 60; i++) {
    controller.appendExperience({
      sessionId: 's_compact',
      channel: 'chat',
      role: 'user',
      content: `Routine filler note ${i}: ${'alpha '.repeat(80)}`,
      occurredAt: new Date(Date.UTC(2026, 10, 20, 11, i, 0)).toISOString(),
    });
  }

  const mem1 = controller.commitMemoryProposal(
    {
      type: 'semantic',
      category: 'projects',
      subcategory: 'design_system',
      entities: ['project_miruo'],
      topics: ['monochrome_palette'],
      occurredAt: '2026-11-20T10:00:00Z',
      importance: 0.9,
      confidence: 0.95,
      summary: 'Miruo maintains a strict black-and-white monochrome UI.',
      content: 'Miruo avoids colored accents and keeps a pure monochrome design system.',
      sourceRefs: [refExp.id],
      retentionPolicy: 'lifelong',
      provenanceType: 'explicit_statement',
    },
    '2026-11-20T10:01:00Z',
  );

  const fullSnap = controller.getSnapshot();
  const compact = buildCompactMemoryTransportSnapshot(fullSnap, 6_000);

  assert.ok(JSON.stringify(compact).length <= 6_000 || Object.keys(compact.experiences).length <= 8);
  assert.ok(compact.experiences[refExp.id], 'Referenced L0 source_ref must always be preserved');
  assert.ok(compact.memories[mem1.record.metadata.id], 'L2 memory must be preserved');

  // Test merge preferring newer version/status
  const clientCopy = buildCompactMemoryTransportSnapshot(fullSnap);
  const serverCopy = buildCompactMemoryTransportSnapshot(fullSnap);
  const memId = mem1.record.metadata.id;
  serverCopy.memories[memId] = {
    ...serverCopy.memories[memId],
    version: serverCopy.memories[memId].version + 1,
    updatedAt: '2026-11-21T08:00:00Z',
    metadata: {
      ...serverCopy.memories[memId].metadata,
      status: 'superseded',
    },
  };
  serverCopy.updatedAt = '2026-11-21T08:00:00Z';

  const merged = mergeMemorySnapshots(clientCopy, serverCopy);
  assert.equal(merged.memories[memId].metadata.status, 'superseded');
});

test('prepareServerTurnContext preserves MIRUO_PERSONA.md, injects clean WMW continuity, and logs RetrievalTrace', async () => {
  clearServerSessionStore();
  clearRetrievalTraces();

  const persona = loadMiruoPersonaPrompt();
  const adapter = new InMemoryMemoryStoreAdapter(createEmptyMemorySnapshot('2026-11-22T09:00:00Z'));
  const controller = new MemoryController(adapter);

  const exp = controller.appendExperience({
    sessionId: 's_foreground',
    channel: 'chat',
    role: 'user',
    content: 'I decided to ship the Kyoto audio guide first before the Tokyo map.',
    occurredAt: '2026-11-22T09:00:00Z',
  });

  const committed = controller.commitMemoryProposal(
    {
      type: 'episodic',
      category: 'events_decisions',
      subcategory: 'roadmap',
      entities: ['kyoto_audio_guide', 'tokyo_map'],
      topics: ['launch_priority'],
      occurredAt: '2026-11-22T09:00:00Z',
      importance: 0.92,
      confidence: 0.96,
      summary: 'Prioritizing Kyoto audio guide launch ahead of Tokyo map.',
      content: 'User decided to ship the Kyoto audio guide before building the Tokyo map.',
      sourceRefs: [exp.id],
      retentionPolicy: 'lifelong',
      provenanceType: 'explicit_statement',
    },
    '2026-11-22T09:01:00Z',
  );

  // Chat SSE context preparation
  const chatPrepared = await prepareServerTurnContext({
    sessionId: 's_foreground',
    channelMode: 'chat',
    baseSystemInstruction: persona,
    messages: [
      {
        id: 'u2',
        role: 'user',
        content: 'Which launch decision did we finalize for Kyoto?',
        createdAt: Date.parse('2026-11-24T09:00:00Z'),
      },
    ],
    memorySnapshot: controller.getSnapshot(),
    nowIso: '2026-11-24T09:00:00Z',
  });

  assert.ok(chatPrepared.packed.systemInstruction.startsWith(persona));
  assert.ok(chatPrepared.packed.systemInstruction.includes('Active Channel Mode: TEXT CHAT'));
  assert.ok(chatPrepared.packed.systemInstruction.includes('Kyoto audio guide'));
  assert.doesNotMatch(chatPrepared.packed.systemInstruction, /\b(mem_|msg_|ep_|temp_|trace_)/);
  assert.ok(chatPrepared.packed.allocation.totalEstimatedTokens <= 185_000);
  assert.ok(chatPrepared.packed.retrievalTrace.selectedIds.includes(committed.record.metadata.id));

  // Live Voice context preparation (mirrors /live WS & /api/live-token)
  const livePrepared = await prepareServerTurnContext({
    sessionId: 's_foreground',
    channelMode: 'live',
    baseSystemInstruction: persona,
    queryText: 'Kyoto launch priority',
    nowIso: '2026-11-24T09:05:00Z',
  });

  assert.ok(livePrepared.packed.systemInstruction.startsWith(persona));
  assert.ok(livePrepared.packed.systemInstruction.includes('Active Channel Mode: LIVE VOICE'));
  assert.ok(livePrepared.packed.systemInstruction.includes('Kyoto audio guide'));

  const traces = getRecentRetrievalTraces(10);
  assert.equal(traces.length, 2);
  assert.equal(traces[0].profile, 'project_decision');
});

test('multi-turn Chat -> Background Sync -> Live Voice recall updates supersedes and avoids duplicate extraction', async () => {
  clearServerSessionStore();
  clearRetrievalTraces();

  const persona = loadMiruoPersonaPrompt();

  // Seed initial old preference via Turn 1
  const sync1 = await runServerMemorySync({
    sessionId: 's_multiturn',
    turns: [
      {
        id: 'turn_1_u',
        role: 'user',
        content: 'I drink double espresso every morning while coding.',
        occurredAt: '2026-11-20T08:00:00Z',
        channel: 'chat',
      },
      {
        id: 'turn_1_a',
        role: 'assistant',
        content: 'Double espresso to start the morning sprint.',
        occurredAt: '2026-11-20T08:00:10Z',
        channel: 'chat',
      },
    ],
    llmCaller: async (req) => {
      if (req.worker === 'experience_extractor') {
        return JSON.stringify({
          candidates: [
            {
              summary: 'Drinks double espresso every morning while coding.',
              content: 'User drinks double espresso every morning during coding sessions.',
              suggestedCategory: 'preferences',
              suggestedType: 'preference',
              entities: ['morning_coffee'],
              topics: ['coffee_routine'],
              importance: 0.78,
              confidence: 0.94,
              provenanceType: 'explicit_statement',
              sensitivity: 'normal',
              retentionPolicy: 'lifelong',
            },
          ],
          resolvedLoopIds: [],
          sessionUpdate: { topic: 'morning coffee routine' },
        });
      }
      if (req.worker === 'taxonomy_manager') {
        return JSON.stringify({
          assignments: [
            {
              index: 0,
              category: 'preferences',
              subcategory: 'drinks',
              type: 'preference',
              entities: ['morning_drink'],
              topics: ['coffee_routine'],
            },
          ],
        });
      }
      if (req.worker === 'metadata_manager') {
        return JSON.stringify({
          patches: [
            {
              index: 0,
              importance: 0.8,
              confidence: 0.94,
              sensitivity: 'normal',
              retentionPolicy: 'lifelong',
              provenanceType: 'explicit_statement',
              supersedesId: null,
              relations: [],
            },
          ],
        });
      }
      return JSON.stringify({});
    },
    nowIso: '2026-11-20T08:00:15Z',
  });

  const firstMemIds = Object.keys(sync1.memorySnapshot.memories);
  assert.equal(firstMemIds.length, 1);
  const oldPrefId = firstMemIds[0];

  // Duplicate sync on exact same turn IDs must skip redundant LLM extraction
  const dupSync = await runServerMemorySync({
    sessionId: 's_multiturn',
    turns: [
      {
        id: 'turn_1_u',
        role: 'user',
        content: 'I drink double espresso every morning while coding.',
        occurredAt: '2026-11-20T08:00:00Z',
        channel: 'chat',
      },
    ],
    llmCaller: async () => {
      throw new Error('LLM should not be called for already-extracted turn');
    },
  });
  assert.equal(dupSync.skippedDuplicateExtraction, true);

  // Turn 2 updates preference -> supersedes old espresso memory cleanly
  const sync2 = await runServerMemorySync({
    sessionId: 's_multiturn',
    turns: [
      {
        id: 'turn_2_u',
        role: 'user',
        content: 'Actually I quit espresso and switched to roasted Kyoto hojicha tea in the mornings.',
        occurredAt: '2026-11-24T08:15:00Z',
        channel: 'chat',
      },
    ],
    llmCaller: async (req) => {
      if (req.worker === 'experience_extractor') {
        return JSON.stringify({
          candidates: [
            {
              summary: 'Switched from espresso to roasted Kyoto hojicha tea in the mornings.',
              content: 'User quit espresso and now prefers roasted Kyoto hojicha tea each morning.',
              suggestedCategory: 'preferences',
              suggestedType: 'preference',
              entities: ['kyoto_hojicha'],
              topics: ['morning_drink'],
              importance: 0.88,
              confidence: 0.97,
              provenanceType: 'explicit_statement',
              sensitivity: 'normal',
              retentionPolicy: 'lifelong',
            },
          ],
          resolvedLoopIds: [],
        });
      }
      if (req.worker === 'taxonomy_manager') {
        return JSON.stringify({
          assignments: [
            {
              index: 0,
              category: 'preferences',
              subcategory: 'drinks',
              type: 'preference',
              entities: ['kyoto_hojicha'],
              topics: ['morning_drink'],
            },
          ],
        });
      }
      if (req.worker === 'metadata_manager') {
        return JSON.stringify({
          patches: [
            {
              index: 0,
              importance: 0.88,
              confidence: 0.97,
              sensitivity: 'normal',
              retentionPolicy: 'lifelong',
              provenanceType: 'explicit_statement',
              supersedes: oldPrefId,
              relations: [{ type: 'supersedes', target: oldPrefId }],
            },
          ],
        });
      }
      return JSON.stringify({});
    },
    nowIso: '2026-11-24T08:15:05Z',
  });

  assert.equal(sync2.memorySnapshot.memories[oldPrefId].metadata.status, 'superseded');

  // Record immediate completed turn & verify Live Voice recall excludes superseded preference
  recordCompletedTurnExperiences({
    sessionId: 's_multiturn',
    channel: 'live',
    turns: [
      {
        id: 'turn_3_u',
        role: 'user',
        content: 'What do I usually drink in the morning now?',
        occurredAt: '2026-11-24T09:00:00Z',
        channel: 'live',
      },
    ],
  });

  const recall = await prepareServerTurnContext({
    sessionId: 's_multiturn',
    channelMode: 'live',
    baseSystemInstruction: persona,
    queryText: 'What do I prefer to drink in the morning now?',
    nowIso: '2026-11-24T09:00:05Z',
  });

  assert.ok(recall.packed.systemInstruction.includes('hojicha'));
  assert.ok(!recall.packed.retrievalTrace.selectedIds.includes(oldPrefId));
  assert.ok(
    recall.packed.retrievalTrace.entries.some(
      (e) => e.memoryId === oldPrefId && !e.included && e.exclusionReason === 'status_superseded',
    ),
  );
});
