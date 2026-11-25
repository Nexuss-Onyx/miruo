import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearServerSessionStore,
  prepareServerTurnContext,
} from '../memory/serverMemory';
import { packInferenceContext } from '../memory/contextManager';
import { createEmptyMemorySnapshot } from '../memory/store';
import {
  buildCompactListenTransportSnapshot,
  buildListenRetrievalContext,
  mergeListenTransportSnapshots,
  type ListenMemoryTransportSnapshot,
} from './contextAdapter';
import type { ListenSession, TranscriptPassage } from './contracts';
import { searchListenMemory } from './search';
import type { StoredContextualChunkRecord } from './sessionStore';

function buildFixtureDataset(): {
  sessions: ListenSession[];
  chunks: StoredContextualChunkRecord[];
  passages: TranscriptPassage[];
} {
  const sessionA: ListenSession = {
    sessionId: 'lsn_sess_budget_q4',
    userId: 'user_alice',
    title: 'Meeting: Q4 Budget & Cloud Migration (Nov 19)',
    type: 'meeting',
    status: 'ready',
    startedAt: '2026-11-19T15:00:00.000Z',
    endedAt: '2026-11-19T15:45:00.000Z',
    activeDurationMs: 45 * 60_000,
    audioRetentionPolicy: 'retain_90_days',
    consentConfirmedAt: '2026-11-19T14:59:50.000Z',
    chunkIds: ['lsn_chk_a1', 'lsn_chk_a2'],
    overview: 'Reviewed Q4 infrastructure budget and signed off on PostgreSQL migration.',
    summary:
      'Team approved a $48,000 Q4 cloud migration cap and assigned database cutover to Speaker 2.',
    mainTopics: ['Q4 Budget', 'Cloud Migration', 'PostgreSQL'],
    importantDiscussions: ['Latency comparison between Aurora and Cloud SQL'],
    findings: ['Spot workers reduce batch compute cost by 32%.'],
    decisions: [
      {
        text: 'Cap Q4 cloud migration spend at $48,000 and freeze non-essential GPU instances.',
        attribution: 'explicit',
        confidence: 'high',
        references: [
          {
            passageId: 'lsn_pas_a2',
            segmentId: 'lsn_seg_a1',
            startMs: 65_000,
            endMs: 90_000,
            excerpt: 'Let us cap Q4 cloud migration at 48,000 dollars.',
          },
        ],
      },
    ],
    actionItems: [
      {
        description: 'Deliver PostgreSQL dry-run cutover checklist by Friday.',
        ownerLabel: 'Speaker 2',
        dueHint: 'Friday',
        attribution: 'explicit',
        confidence: 'high',
        references: [
          {
            passageId: 'lsn_pas_a3',
            segmentId: 'lsn_seg_a2',
            startMs: 140_000,
            endMs: 165_000,
          },
        ],
      },
    ],
    questions: ['Do we need multi-region read replicas before January?'],
    bookmarks: [],
    annotations: [
      {
        annotationId: 'lsn_ann_a1',
        sessionId: 'lsn_sess_budget_q4',
        chunkId: 'lsn_chk_a1',
        text: 'Double-check finance signoff email',
        createdAt: '2026-11-19T16:00:00.000Z',
        updatedAt: '2026-11-19T16:00:00.000Z',
      },
    ],
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: '2026-11-19T16:00:00.000Z',
  };

  const sessionB: ListenSession = {
    sessionId: 'lsn_sess_lecture_ml',
    userId: 'user_alice',
    title: 'Lecture: Transformer Attention Scaling (Nov 10)',
    type: 'lecture',
    status: 'ready',
    startedAt: '2026-11-10T18:00:00.000Z',
    endedAt: '2026-11-10T19:15:00.000Z',
    activeDurationMs: 75 * 60_000,
    audioRetentionPolicy: 'retain_indefinitely',
    consentConfirmedAt: '2026-11-10T17:59:45.000Z',
    chunkIds: ['lsn_chk_b1'],
    overview: 'Covered quadratic KV cache growth and FlashAttention tiling.',
    summary:
      'Professor explained FlashAttention SRAM tiling and rotary positional embeddings.',
    mainTopics: ['FlashAttention', 'KV Cache', 'RoPE'],
    importantDiscussions: ['Why HBM bandwidth bottlenecks naive self-attention'],
    findings: ['Tiling avoids materializing the full N-by-N score matrix in HBM.'],
    decisions: [],
    actionItems: [],
    questions: ['How does grouped-query attention affect recall at 128K context?'],
    bookmarks: [],
    annotations: [],
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: '2026-11-10T19:20:00.000Z',
  };

  const sessionOtherUser: ListenSession = {
    ...sessionA,
    sessionId: 'lsn_sess_other_user',
    userId: 'user_bob',
    title: 'Meeting: Bob Secret Roadmap',
    summary: 'Confidential notes for Bob only.',
    chunkIds: [],
  };

  const chunks: StoredContextualChunkRecord[] = [
    {
      chunkId: 'lsn_chk_a1',
      sessionId: 'lsn_sess_budget_q4',
      index: 0,
      title: 'Q4 Infrastructure Spend Cap',
      startMs: 0,
      endMs: 95_000,
      passageIds: ['lsn_pas_a1', 'lsn_pas_a2'],
      segmentIds: ['lsn_seg_a1'],
      transcript: 'Speaker 1: Let us review Q4 spend. Speaker 2: Cap Q4 cloud migration at $48,000.',
      status: 'completed',
      retryCount: 0,
      structured: {
        chunkId: 'lsn_chk_a1',
        sessionId: 'lsn_sess_budget_q4',
        title: 'Q4 Infrastructure Spend Cap',
        summary: 'Agreed to cap Q4 cloud migration spending at $48,000.',
        keyPoints: ['Freeze idle GPU nodes', '$48,000 hard migration cap'],
        topics: ['Q4 Budget', 'Cloud Migration'],
        entities: ['Aurora', 'Cloud SQL'],
        facts: [],
        decisions: [
          {
            text: 'Cap Q4 cloud migration spend at $48,000.',
            attribution: 'explicit',
            confidence: 'high',
            references: [{ passageId: 'lsn_pas_a2', startMs: 65_000, endMs: 90_000 }],
          },
        ],
        actionItems: [],
        questions: [],
        highlights: [],
        explicitVsInferred: [],
        references: [{ passageId: 'lsn_pas_a2', startMs: 65_000, endMs: 90_000 }],
      },
    },
    {
      chunkId: 'lsn_chk_a2',
      sessionId: 'lsn_sess_budget_q4',
      index: 1,
      title: 'PostgreSQL Cutover Plan',
      startMs: 120_000,
      endMs: 185_000,
      passageIds: ['lsn_pas_a3'],
      segmentIds: ['lsn_seg_a2'],
      transcript: 'Speaker 2: I will deliver the PostgreSQL dry-run cutover checklist by Friday.',
      status: 'completed',
      retryCount: 0,
      structured: {
        chunkId: 'lsn_chk_a2',
        sessionId: 'lsn_sess_budget_q4',
        title: 'PostgreSQL Cutover Plan',
        summary: 'Speaker 2 took ownership of Friday dry-run checklist for PostgreSQL cutover.',
        keyPoints: ['Dry-run checklist due Friday'],
        topics: ['PostgreSQL'],
        entities: ['PostgreSQL'],
        facts: [],
        decisions: [],
        actionItems: [
          {
            description: 'Deliver PostgreSQL dry-run cutover checklist',
            ownerLabel: 'Speaker 2',
            dueHint: 'Friday',
            attribution: 'explicit',
            confidence: 'high',
            references: [{ passageId: 'lsn_pas_a3', startMs: 140_000, endMs: 165_000 }],
          },
        ],
        questions: ['Do we need multi-region read replicas before January?'],
        highlights: [],
        explicitVsInferred: [],
        references: [{ passageId: 'lsn_pas_a3', startMs: 140_000, endMs: 165_000 }],
      },
    },
    {
      chunkId: 'lsn_chk_b1',
      sessionId: 'lsn_sess_lecture_ml',
      index: 0,
      title: 'FlashAttention SRAM Tiling',
      startMs: 0,
      endMs: 110_000,
      passageIds: ['lsn_pas_b1'],
      segmentIds: ['lsn_seg_b1'],
      transcript:
        'Speaker 1: FlashAttention keeps softmax blocks in fast SRAM so HBM writes drop drastically.',
      status: 'completed',
      retryCount: 0,
      structured: {
        chunkId: 'lsn_chk_b1',
        sessionId: 'lsn_sess_lecture_ml',
        title: 'FlashAttention SRAM Tiling',
        summary: 'Explained SRAM block tiling to avoid HBM memory bottlenecks.',
        keyPoints: ['Softmax rescaling stays inside on-chip SRAM'],
        topics: ['FlashAttention', 'KV Cache'],
        entities: ['SRAM', 'HBM'],
        facts: [],
        decisions: [],
        actionItems: [],
        questions: [],
        highlights: [],
        explicitVsInferred: [],
        references: [{ passageId: 'lsn_pas_b1', startMs: 15_000, endMs: 45_000 }],
      },
    },
  ];

  const passages: TranscriptPassage[] = [
    {
      passageId: 'lsn_pas_a1',
      sessionId: 'lsn_sess_budget_q4',
      segmentId: 'lsn_seg_a1',
      startMs: 10_000,
      endMs: 40_000,
      speakerLabel: 'Speaker 1',
      text: 'Let us walk through our Q4 infrastructure spending before freezing headcount.',
      rawText: 'Let us walk through our Q4 infrastructure spending before freezing headcount.',
      userEdited: false,
      confidence: 'high',
      createdAt: '2026-11-19T15:00:40.000Z',
    },
    {
      passageId: 'lsn_pas_a2',
      sessionId: 'lsn_sess_budget_q4',
      segmentId: 'lsn_seg_a1',
      startMs: 65_000,
      endMs: 90_000,
      speakerLabel: 'Speaker 2',
      text: 'We agreed to cap Q4 cloud migration spend at $48,000 and pause unused GPU instances.',
      rawText: 'We agreed to cap Q4 cloud migration spend at $48,000 and pause unused GPU instances.',
      userEdited: false,
      confidence: 'high',
      createdAt: '2026-11-19T15:01:30.000Z',
    },
    {
      passageId: 'lsn_pas_a3',
      sessionId: 'lsn_sess_budget_q4',
      segmentId: 'lsn_seg_a2',
      startMs: 140_000,
      endMs: 165_000,
      speakerLabel: 'Speaker 2',
      text: 'I will deliver the PostgreSQL dry-run cutover checklist by Friday afternoon.',
      rawText: 'I will deliver the PostgreSQL dry-run cutover checklist by Friday afternoon.',
      userEdited: false,
      confidence: 'uncertain',
      createdAt: '2026-11-19T15:02:45.000Z',
    },
    {
      passageId: 'lsn_pas_b1',
      sessionId: 'lsn_sess_lecture_ml',
      segmentId: 'lsn_seg_b1',
      startMs: 15_000,
      endMs: 45_000,
      speakerLabel: 'Speaker 1',
      text: 'FlashAttention keeps softmax blocks in fast SRAM so HBM writes drop drastically.',
      rawText: 'FlashAttention keeps softmax blocks in fast SRAM so HBM writes drop drastically.',
      userEdited: false,
      confidence: 'high',
      createdAt: '2026-11-10T18:00:45.000Z',
    },
  ];

  return {
    sessions: [sessionA, sessionB, sessionOtherUser],
    chunks,
    passages,
  };
}

test('search.ts and contextAdapter.ts remain browser-safe (no Node fs/path/url imports)', () => {
  for (const rel of ['src/listen/search.ts', 'src/listen/contextAdapter.ts']) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(content, /from\s+['"](node:)?(fs|path|url|os|crypto|child_process)['"]/);
  }
});

test('global, session-scoped, and user-isolated hybrid search work accurately', () => {
  const data = buildFixtureDataset();

  const globalRes = searchListenMemory(data, 'What was our cloud migration cap in the budget meeting?', {
    scope: { mode: 'global', userId: 'user_alice' },
    nowIso: '2026-11-20T12:00:00.000Z',
  });
  assert.equal(globalRes.hits.length, 1);
  assert.equal(globalRes.hits[0].session.sessionId, 'lsn_sess_budget_q4');
  assert.ok(globalRes.citations.some((c) => c.passageId === 'lsn_pas_a2'));

  // Session-specific scope strictly constrains results to the chosen session
  const sessionConstrained = searchListenMemory(data, 'FlashAttention SRAM', {
    scope: { mode: 'session', sessionId: 'lsn_sess_budget_q4', userId: 'user_alice' },
    nowIso: '2026-11-20T12:00:00.000Z',
  });
  assert.equal(sessionConstrained.hits.length, 1);
  assert.equal(sessionConstrained.hits[0].session.sessionId, 'lsn_sess_budget_q4');

  // Cross-user isolation
  const crossUser = searchListenMemory(data, 'Bob Secret Roadmap', {
    scope: { mode: 'global', userId: 'user_alice' },
    nowIso: '2026-11-20T12:00:00.000Z',
  });
  assert.equal(crossUser.hits.length, 0);
});

test('temporal date-range parsing matches yesterday and last week accurately', () => {
  const data = buildFixtureDataset();

  // "today" is 2026-11-20; sessionA occurred on 2026-11-19 ("yesterday")
  const yesterdayRes = searchListenMemory(data, "What did we agree in yesterday's meeting?", {
    scope: { mode: 'global', userId: 'user_alice' },
    nowIso: '2026-11-20T18:00:00.000Z',
    timeZone: 'UTC',
  });
  assert.equal(yesterdayRes.analysis.temporalWindow?.label, 'yesterday');
  assert.ok(yesterdayRes.hits.length >= 1);
  assert.equal(yesterdayRes.hits[0].session.sessionId, 'lsn_sess_budget_q4');

  // sessionB occurred on 2026-11-10 (10 days ago -> falls inside "last week" window)
  const lastWeekRes = searchListenMemory(data, 'Remind me what the lecture last week covered', {
    scope: { mode: 'global', userId: 'user_alice' },
    nowIso: '2026-11-20T18:00:00.000Z',
    timeZone: 'UTC',
  });
  assert.equal(lastWeekRes.analysis.temporalWindow?.label, 'last week');
  assert.equal(lastWeekRes.hits[0].session.sessionId, 'lsn_sess_lecture_ml');
});

test('contextual auto-retrieval stays silent on casual banter unless a session is pinned', () => {
  const data = buildFixtureDataset();
  const snapshot: ListenMemoryTransportSnapshot = {
    schemaVersion: 1,
    userId: 'user_alice',
    updatedAt: '2026-11-20T12:00:00.000Z',
    ...data,
  };

  const banter = buildListenRetrievalContext(snapshot, {
    queryText: 'Hey Miruo, how is your morning going?',
    userId: 'user_alice',
    maxTokens: 2000,
    nowIso: '2026-11-20T12:00:00.000Z',
  });
  assert.equal(banter.scopeUsed, 'none');
  assert.equal(banter.contextBlock, '');
  assert.equal(banter.citations.length, 0);

  // When a session is pinned, even a generic follow-up pulls that session in
  const pinned = buildListenRetrievalContext(snapshot, {
    queryText: 'Can you summarize the main action items?',
    pinnedSessionId: 'lsn_sess_budget_q4',
    userId: 'user_alice',
    maxTokens: 2000,
    nowIso: '2026-11-20T12:00:00.000Z',
  });
  assert.equal(pinned.scopeUsed, 'session');
  assert.deepEqual(pinned.stage1SessionIds, ['lsn_sess_budget_q4']);
  assert.ok(pinned.contextBlock.includes('Q4 Budget & Cloud Migration'));
  assert.ok(pinned.citations.length >= 1);
  assert.equal(pinned.citations[0].sessionId, 'lsn_sess_budget_q4');
});

test('progressive disclosure bounds multi-hour transcripts and contextManager preserves 185K ceiling', () => {
  // Simulate a 4-hour session (16 chunks, 160 long transcript passages)
  const passages: TranscriptPassage[] = [];
  const chunks: StoredContextualChunkRecord[] = [];
  const chunkIds: string[] = [];

  for (let c = 0; c < 16; c++) {
    const chunkId = `lsn_chk_marathon_${c}`;
    chunkIds.push(chunkId);
    const pIds: string[] = [];
    for (let p = 0; p < 10; p++) {
      const idx = c * 10 + p;
      const passageId = `lsn_pas_marathon_${idx}`;
      pIds.push(passageId);
      const isTarget = c === 11 && p === 4;
      passages.push({
        passageId,
        sessionId: 'lsn_sess_marathon',
        segmentId: `lsn_seg_marathon_${c}`,
        startMs: idx * 90_000,
        endMs: idx * 90_000 + 85_000,
        speakerLabel: `Speaker ${(idx % 3) + 1}`,
        text: isTarget
          ? 'Critical safety telemetry threshold: cobalt cooling pressure must never exceed 42 bar during turbine spin-up.'
          : `Routine status update block ${idx} reviewing ongoing maintenance telemetry logs, staging checks, and compliance paperwork for subsystem delta-${idx}.`,
        rawText: 'raw',
        userEdited: false,
        confidence: isTarget ? 'high' : 'medium',
        createdAt: '2026-11-20T10:00:00.000Z',
      });
    }
    chunks.push({
      chunkId,
      sessionId: 'lsn_sess_marathon',
      index: c,
      title: c === 11 ? 'Cobalt Cooling Telemetry Safety Limit' : `Operations Block ${c + 1}`,
      startMs: c * 900_000,
      endMs: (c + 1) * 900_000,
      passageIds: pIds,
      segmentIds: [`lsn_seg_marathon_${c}`],
      transcript: pIds.length + ' passages',
      status: 'completed',
      retryCount: 0,
      structured: {
        chunkId,
        sessionId: 'lsn_sess_marathon',
        title: c === 11 ? 'Cobalt Cooling Telemetry Safety Limit' : `Operations Block ${c + 1}`,
        summary:
          c === 11
            ? 'Established 42 bar ceiling for cobalt cooling pressure during turbine spin-up.'
            : `Operations review segment ${c + 1}.`,
        keyPoints: c === 11 ? ['Max pressure 42 bar'] : [`Checkpoint ${c + 1}`],
        topics: c === 11 ? ['Cobalt Cooling', 'Safety Limit'] : ['Operations'],
        entities: c === 11 ? ['Cobalt Turbine'] : [],
        facts: [],
        decisions: [],
        actionItems: [],
        questions: [],
        highlights: [],
        explicitVsInferred: [],
        references: [{ passageId: pIds[4], startMs: pIds.length, endMs: pIds.length + 1000 }],
      },
    });
  }

  const marathonSession: ListenSession = {
    sessionId: 'lsn_sess_marathon',
    userId: 'user_alice',
    title: 'Meeting: 4-Hour Plant Engineering Review',
    type: 'meeting',
    status: 'ready',
    startedAt: '2026-11-20T08:00:00.000Z',
    endedAt: '2026-11-20T12:00:00.000Z',
    activeDurationMs: 4 * 3_600_000,
    audioRetentionPolicy: 'retain_indefinitely',
    consentConfirmedAt: '2026-11-20T07:59:00.000Z',
    chunkIds,
    overview: 'Comprehensive 4-hour engineering safety and operations review.',
    summary: 'Reviewed plant readiness, turbine safety thresholds, and compliance tracking.',
    mainTopics: ['Turbine Safety', 'Cobalt Cooling', 'Compliance'],
    importantDiscussions: [],
    findings: [],
    decisions: [],
    actionItems: [],
    questions: [],
    bookmarks: [],
    annotations: [],
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: '2026-11-20T12:05:00.000Z',
  };

  const listenSnapshot: ListenMemoryTransportSnapshot = {
    schemaVersion: 1,
    userId: 'user_alice',
    updatedAt: '2026-11-20T12:05:00.000Z',
    sessions: [marathonSession],
    chunks,
    passages,
  };

  const progressive = buildListenRetrievalContext(listenSnapshot, {
    queryText: 'What was the cobalt cooling pressure limit in the engineering review?',
    maxTokens: 1_100,
    nowIso: '2026-11-20T14:00:00.000Z',
  });

  assert.ok(progressive.tokenEstimate <= 1_100);
  assert.ok(progressive.stage2PassageIds.length < 15, 'must not dump full multi-hour transcript');
  assert.ok(progressive.stage2PassageIds.includes('lsn_pas_marathon_114'));
  assert.ok(progressive.contextBlock.includes('42 bar'));
  assert.equal(progressive.citations[0].passageId, 'lsn_pas_marathon_114');
  assert.equal(progressive.citations[0].chunkId, 'lsn_chk_marathon_11');

  // Verify packInferenceContext stays strictly <= 185,000 hard ceiling
  const packed = packInferenceContext(createEmptyMemorySnapshot(), {
    sessionId: 'chat_marathon',
    channelMode: 'chat',
    baseSystemInstruction: 'You are Miruo.',
    recentTurns: [{ role: 'user', content: 'What was the cobalt cooling pressure limit?' }],
    listenSnapshot,
    nowIso: '2026-11-20T14:00:00.000Z',
  });

  assert.ok(packed.allocation.totalEstimatedTokens <= 185_000);
  assert.ok((packed.listenCitations ?? []).some((c) => c.passageId === 'lsn_pas_marathon_114'));
  assert.ok(packed.systemInstruction.includes('42 bar'));
});

test('prepareServerTurnContext returns traceable listenCitations across Chat and Live modes', async () => {
  clearServerSessionStore();
  const data = buildFixtureDataset();
  const listenSnapshot: ListenMemoryTransportSnapshot = {
    schemaVersion: 1,
    userId: 'user_alice',
    updatedAt: '2026-11-20T12:00:00.000Z',
    sessions: data.sessions.filter((s) => s.userId === 'user_alice'),
    chunks: data.chunks,
    passages: data.passages,
  };

  const chatPrep = await prepareServerTurnContext({
    sessionId: 'stream_chat_1',
    userId: 'user_alice',
    channelMode: 'chat',
    baseSystemInstruction: 'You are Miruo.',
    messages: [{ id: 'm1', role: 'user', content: 'When is the PostgreSQL checklist due?' }],
    listenSnapshot,
    pinnedListenSessionId: 'lsn_sess_budget_q4',
    nowIso: '2026-11-20T12:00:00.000Z',
  });

  assert.ok(chatPrep.listenCitations.length >= 1);
  const topCite = chatPrep.listenCitations[0];
  assert.equal(topCite.sessionId, 'lsn_sess_budget_q4');
  assert.equal(topCite.chunkId, 'lsn_chk_a2');
  assert.equal(topCite.passageId, 'lsn_pas_a3');
  assert.equal(topCite.startMs, 140_000);
  assert.equal(topCite.endMs, 165_000);
  assert.ok(chatPrep.packed.systemInstruction.includes('PostgreSQL Cutover Plan'));

  const livePrep = await prepareServerTurnContext({
    sessionId: 'stream_live_1',
    userId: 'user_alice',
    channelMode: 'live',
    baseSystemInstruction: 'You are Miruo.',
    queryText: 'What did we decide on Q4 cloud migration spending?',
    listenSnapshot,
    pinnedListenSessionId: 'lsn_sess_budget_q4',
    nowIso: '2026-11-20T12:00:00.000Z',
  });

  assert.ok(livePrep.listenCitations.length >= 1);
  assert.ok(livePrep.packed.systemInstruction.includes('LIVE VOICE'));
  assert.ok(livePrep.packed.systemInstruction.includes('48,000'));
});

test('mergeListenTransportSnapshots and buildCompactListenTransportSnapshot preserve pinned sessions', () => {
  const data = buildFixtureDataset();
  const base: ListenMemoryTransportSnapshot = {
    schemaVersion: 1,
    userId: 'user_alice',
    updatedAt: '2026-11-19T16:00:00.000Z',
    sessions: [data.sessions[0]],
    chunks: [data.chunks[0]],
    passages: [data.passages[0]],
  };
  const incoming: ListenMemoryTransportSnapshot = {
    schemaVersion: 1,
    userId: 'user_alice',
    updatedAt: '2026-11-20T09:00:00.000Z',
    pinnedSessionId: 'lsn_sess_lecture_ml',
    sessions: [data.sessions[1]],
    chunks: [data.chunks[2]],
    passages: [data.passages[3]],
  };

  const merged = mergeListenTransportSnapshots(base, incoming);
  assert.equal(merged.sessions.length, 2);
  assert.equal(merged.chunks.length, 2);
  assert.equal(merged.passages.length, 2);
  assert.equal(merged.pinnedSessionId, 'lsn_sess_lecture_ml');

  // Force tight compaction under tiny byte cap while keeping pinned session
  const compacted = buildCompactListenTransportSnapshot(merged, 2_200);
  assert.ok(compacted.sessions.some((s) => s.sessionId === 'lsn_sess_lecture_ml'));
});
