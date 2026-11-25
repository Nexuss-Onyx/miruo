import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TieredRateAwareRouter } from '../lib/rateRouter';
import { CHAT_TIER_MODELS } from '../server/miruoApi';
import { ApiHttpError } from '../server/miruoApi';
import { handleListenActionRequest } from '../server/listenApi';
import { InMemoryListenAudioStore } from './audioStore';
import {
  buildHeuristicContextBoundaries,
  IncrementalContextSegmenter,
  materializeContextualChunks,
  validateAndRepairBoundaries,
} from './chunker';
import {
  buildInitialListenSessionTitle,
  createListenDeterministicId,
  type AudioSegmentRecord,
  type ListenSession,
  type TranscriptPassage,
} from './contracts';
import {
  finalizeListenSession,
  ListenChunkStructuringQueue,
  retryIncompleteListenTasks,
} from './finalizer';
import {
  runListenChunkStructurerWorker,
  runListenContextSegmenterWorker,
  runListenSessionSynthesizerWorker,
} from './listenWorkers';
import { InMemoryListenSessionStore } from './sessionStore';

function makePassage(params: {
  id: string;
  sessionId?: string;
  segmentId?: string;
  startMs: number;
  endMs: number;
  text: string;
  speakerLabel?: string;
  confidence?: TranscriptPassage['confidence'];
}): TranscriptPassage {
  return {
    passageId: params.id,
    sessionId: params.sessionId ?? 'lsn_sess_demo',
    segmentId: params.segmentId ?? 'lsn_seg_0',
    startMs: params.startMs,
    endMs: params.endMs,
    ...(params.speakerLabel ? { speakerLabel: params.speakerLabel } : {}),
    text: params.text,
    rawText: params.text,
    userEdited: false,
    confidence: params.confidence ?? 'high',
    createdAt: new Date(1_700_000_000_000 + params.startMs).toISOString(),
  };
}

function makeSession(overrides: Partial<ListenSession> = {}): ListenSession {
  const startedAt = overrides.startedAt ?? '2026-11-25T15:00:00.000Z';
  const type = overrides.type ?? 'meeting';
  return {
    sessionId: 'lsn_sess_demo',
    userId: 'user_1',
    title: buildInitialListenSessionTitle(type, startedAt),
    type,
    status: 'recording',
    startedAt,
    endedAt: null,
    activeDurationMs: 120_000,
    audioRetentionPolicy: 'retain_indefinitely',
    consentConfirmedAt: startedAt,
    chunkIds: [],
    overview: '',
    summary: '',
    mainTopics: [],
    importantDiscussions: [],
    findings: [],
    decisions: [],
    actionItems: [],
    questions: [],
    bookmarks: [],
    annotations: [],
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: startedAt,
    ...overrides,
  };
}

function makeSegment(params: {
  segId: string;
  sessionId?: string;
  index: number;
  startMs: number;
  endMs: number;
  status?: AudioSegmentRecord['transcriptionStatus'];
}): AudioSegmentRecord {
  return {
    segId: params.segId,
    sessionId: params.sessionId ?? 'lsn_sess_demo',
    index: params.index,
    startMs: params.startMs,
    endMs: params.endMs,
    mimeType: 'audio/wav',
    byteLength: 32_000,
    checksum: `chk_${params.segId}`,
    storageKey: `key_${params.segId}`,
    transcriptionStatus: params.status ?? 'completed',
    retryCount: 0,
  };
}

test('chunker.ts and finalizer.ts remain strictly browser-safe without Node fs/path imports', () => {
  for (const relPath of ['src/listen/chunker.ts', 'src/listen/finalizer.ts']) {
    const source = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.doesNotMatch(source, /from ['"](node:)?(fs|path|url)['"]/);
  }
});

test('semantic boundary detection groups by topic shifts, pauses, and overlap rather than fixed word count', () => {
  const passages: TranscriptPassage[] = [
    makePassage({
      id: 'lsn_pas_1',
      startMs: 0,
      endMs: 25_000,
      speakerLabel: 'Speaker 1',
      text: 'Let us start with the Q4 infrastructure budget and review compute costs.',
    }),
    makePassage({
      id: 'lsn_pas_2',
      startMs: 25_500,
      endMs: 52_000,
      speakerLabel: 'Speaker 2',
      text: 'Our cloud spend dropped twelve percent after moving batch jobs off peak.',
    }),
    // 6-second pause + explicit topic transition
    makePassage({
      id: 'lsn_pas_3',
      startMs: 58_000,
      endMs: 85_000,
      speakerLabel: 'Speaker 1',
      text: 'Moving on to the hiring plan for January, we need two backend engineers.',
    }),
    makePassage({
      id: 'lsn_pas_4',
      startMs: 85_400,
      endMs: 112_000,
      speakerLabel: 'Speaker 2',
      text: 'Agreed, let us finalize the interview rubric by Friday.',
    }),
  ];

  const boundaries = buildHeuristicContextBoundaries({
    passages,
    limits: {
      minPassagesPerChunk: 2,
      minChunkDurationMs: 40_000,
      pauseGapBoundaryMs: 4_500,
      overlapPassageCount: 1,
    },
  });

  assert.equal(boundaries.length, 2);
  assert.deepEqual(boundaries[0].passageIds, ['lsn_pas_1', 'lsn_pas_2']);
  assert.deepEqual(boundaries[0].overlapPassageIds, []);
  assert.deepEqual(boundaries[1].passageIds, ['lsn_pas_3', 'lsn_pas_4']);
  // Preserves trailing overlap from preceding chunk
  assert.deepEqual(boundaries[1].overlapPassageIds, ['lsn_pas_2']);
  assert.ok(boundaries[0].boundaryReason.includes('pause gap'));
});

test('validateAndRepairBoundaries enforces hard safety caps without dropping passages or slicing mid-thought', () => {
  const passages: TranscriptPassage[] = [
    makePassage({
      id: 'lsn_pas_a',
      startMs: 0,
      endMs: 120_000,
      speakerLabel: 'Speaker 1',
      text: 'First we reviewed the baseline metrics across every region in detail.',
    }),
    makePassage({
      id: 'lsn_pas_b',
      startMs: 125_000,
      endMs: 250_000,
      speakerLabel: 'Speaker 2',
      text: 'Second we examined latency regressions during peak evening traffic.',
    }),
    makePassage({
      id: 'lsn_pas_c',
      startMs: 255_000,
      endMs: 480_000,
      speakerLabel: 'Speaker 1',
      text: 'Finally we agreed to add automated canary rollbacks next sprint.',
    }),
  ];

  // LLM proposes one oversized chunk covering 480s (> maxChunkDurationMs) and omits lsn_pas_c
  const { boundaries, repaired } = validateAndRepairBoundaries({
    rawProposal: {
      boundaries: [
        {
          title: 'Oversized Block',
          passageIds: ['lsn_pas_a', 'lsn_pas_b'],
          overlapPassageIds: [],
          boundaryReason: 'Combined',
          startMs: 0,
          endMs: 250_000,
        },
      ],
    },
    candidatePassages: passages,
    limits: {
      minPassagesPerChunk: 1,
      minChunkDurationMs: 30_000,
      maxChunkDurationMs: 200_000,
      maxChunkTokens: 200,
    },
  });

  assert.equal(repaired, true);
  const coveredIds = boundaries.flatMap((b) => b.passageIds);
  assert.deepEqual(coveredIds, ['lsn_pas_a', 'lsn_pas_b', 'lsn_pas_c']);
  for (const b of boundaries) {
    assert.ok(b.endMs - b.startMs <= 250_000);
  }
});

test('IncrementalContextSegmenter buffers mid-thought speech, flushes on stop, and deduplicates on retry', async () => {
  const sessionStore = new InMemoryListenSessionStore();
  const audioStore = new InMemoryListenAudioStore();
  const session = makeSession({ status: 'recording' });
  await sessionStore.saveSession(session);

  // Initial tiny unfinished passage -> buffered, not locked yet
  const p1 = makePassage({
    id: 'lsn_pas_1',
    startMs: 0,
    endMs: 15_000,
    text: 'So when we look at the storage layer',
  });
  await sessionStore.upsertPassages([p1]);

  let llmCalls = 0;
  const segmenter = new IncrementalContextSegmenter({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    audioStore,
    transport: async (input) => {
      llmCalls += 1;
      return {
        proposal: {
          boundaries: buildHeuristicContextBoundaries({
            passages: input.candidatePassages,
            priorOverlapPassages: input.overlapPassages,
            limits: input.limits,
          }),
        },
        model: 'gemini-3.5-flash-lite',
      };
    },
  });

  const early = await segmenter.segmentIncremental({ flushFinal: false });
  assert.equal(early.createdChunks.length, 0);
  assert.equal(early.heldBackPassagesCount, 1);
  assert.equal(llmCalls, 0);

  // Add complete passage + continuous trailing unfinished thought -> locks [p1, p2] while holding p3
  const p2 = makePassage({
    id: 'lsn_pas_2',
    startMs: 15_500,
    endMs: 55_000,
    text: 'we decided to keep audio segments independent from summaries.',
  });
  const p3 = makePassage({
    id: 'lsn_pas_3',
    startMs: 55_400,
    endMs: 65_000,
    text: 'And for the search index we might also',
  });
  await sessionStore.upsertPassages([p2, p3]);

  const mid = await segmenter.segmentIncremental({ flushFinal: false });
  assert.equal(mid.createdChunks.length, 1);
  assert.deepEqual(mid.createdChunks[0].passageIds, ['lsn_pas_1', 'lsn_pas_2']);
  assert.equal(mid.heldBackPassagesCount, 1);

  // Idempotency check: materializing the same boundary again creates zero duplicates
  const existingChunks = await sessionStore.listChunks(session.sessionId);
  const deduped = materializeContextualChunks({
    sessionId: session.sessionId,
    boundaries: [
      {
        title: 'Duplicate attempt',
        passageIds: ['lsn_pas_1', 'lsn_pas_2'],
        overlapPassageIds: [],
        boundaryReason: 'retry',
        startMs: 0,
        endMs: 55_000,
      },
    ],
    allPassages: [p1, p2, p3],
    existingChunks,
  });
  assert.equal(deduped.newChunks.length, 0);
  assert.equal(deduped.allChunks.length, 1);

  // Final flush locks remaining trailing passage with overlap from chunk 0
  const flushed = await segmenter.segmentIncremental({ flushFinal: true });
  assert.equal(flushed.createdChunks.length, 1);
  assert.deepEqual(flushed.createdChunks[0].passageIds, ['lsn_pas_3']);
  assert.deepEqual(flushed.createdChunks[0].overlapPassageIds, ['lsn_pas_1', 'lsn_pas_2']);
});

test('Listen workers route through globalChatRouter (500 RPD Flash Lite first) and preserve uncertainty', async () => {
  const router = new TieredRateAwareRouter(CHAT_TIER_MODELS);

  const p1 = makePassage({
    id: 'lsn_pas_1',
    startMs: 0,
    endMs: 20_000,
    speakerLabel: 'Speaker 1',
    confidence: 'high',
    text: 'We confirmed the launch date is December 10.',
  });
  const p2 = makePassage({
    id: 'lsn_pas_2',
    startMs: 20_500,
    endMs: 42_000,
    speakerLabel: 'Speaker 2',
    confidence: 'uncertain',
    text: '[inaudible] budget might be forty or fifty thousand.',
  });

  const result = await runListenChunkStructurerWorker(
    {
      sessionId: 'lsn_sess_demo',
      sessionType: 'meeting',
      chunk: {
        chunkId: 'lsn_chk_1',
        sessionId: 'lsn_sess_demo',
        index: 0,
        title: 'Launch & Budget',
        startMs: 0,
        endMs: 42_000,
        passageIds: ['lsn_pas_1', 'lsn_pas_2'],
      },
      passages: [p1, p2],
    },
    {
      router,
      llmCaller: async () =>
        JSON.stringify({
          title: 'Launch Date and Tentative Budget',
          summary: 'Speaker 1 confirmed December 10 launch; Speaker 2 mentioned an unclear budget figure.',
          keyPoints: ['Launch date set for December 10'],
          topics: ['Launch', 'Budget'],
          entities: ['Speaker 1', 'Speaker 2'],
          facts: [
            {
              text: 'Launch date is December 10',
              attribution: 'explicit',
              confidence: 'high',
              references: [{ passageId: 'lsn_pas_1', startMs: 0, endMs: 20_000 }],
            },
            {
              text: 'Budget is $40,000-$50,000',
              attribution: 'explicit',
              confidence: 'high',
              references: [{ passageId: 'lsn_pas_2', startMs: 20_500, endMs: 42_000 }],
            },
          ],
          decisions: [],
          actionItems: [],
          questions: ['Confirm exact budget number'],
          highlights: [],
        }),
    },
  );

  // Tier 1 (gemini-3.5-flash-lite, 500 RPD) selected first
  assert.equal(result.model, 'gemini-3.5-flash-lite');
  // Fact referencing high-confidence passage stays medium/inferred or downgraded safely,
  // while fact referencing uncertain passage MUST be downgraded to uncertain + unresolved
  assert.equal(result.structured.facts[1].confidence, 'uncertain');
  assert.equal(result.structured.facts[1].attribution, 'unresolved');

  // When tier 1 is in cooldown, router steps down silently to tier 2 (gemini-3.1-flash-lite)
  router.markErrorCooldown('gemini-3.5-flash-lite', 60_000);
  const segResult = await runListenContextSegmenterWorker(
    {
      sessionId: 'lsn_sess_demo',
      sessionType: 'meeting',
      candidatePassages: [p1, p2],
      flushFinal: true,
    },
    {
      router,
      llmCaller: async () =>
        JSON.stringify({
          boundaries: [
            {
              title: 'Launch & Budget',
              passageIds: ['lsn_pas_1', 'lsn_pas_2'],
              overlapPassageIds: [],
              boundaryReason: 'Single topic',
              startMs: 0,
              endMs: 42_000,
            },
          ],
        }),
    },
  );
  assert.equal(segResult.model, 'gemini-3.1-flash-lite');
});

test('finalizeListenSession supports immediate partial Stop and retryIncompleteListenTasks transitions partial -> ready without duplicating chunks', async () => {
  const sessionStore = new InMemoryListenSessionStore();
  const audioStore = new InMemoryListenAudioStore();

  const session = makeSession({ status: 'recording', activeDurationMs: 90_000 });
  await sessionStore.saveSession(session);
  await audioStore.putSegmentAudio(
    makeSegment({ segId: 'lsn_seg_0', index: 0, startMs: 0, endMs: 45_000, status: 'completed' }),
    new Uint8Array([1, 2, 3, 4]),
    session.userId,
  );
  await audioStore.putSegmentAudio(
    makeSegment({ segId: 'lsn_seg_1', index: 1, startMs: 45_000, endMs: 90_000, status: 'completed' }),
    new Uint8Array([5, 6, 7, 8]),
    session.userId,
  );

  const p1 = makePassage({
    id: 'lsn_pas_1',
    segmentId: 'lsn_seg_0',
    startMs: 0,
    endMs: 42_000,
    text: 'We agreed to build incremental chunking first.',
  });
  const p2 = makePassage({
    id: 'lsn_pas_2',
    segmentId: 'lsn_seg_1',
    startMs: 48_000,
    endMs: 88_000,
    text: 'Moving on to privacy, users must retain full audio deletion control.',
  });
  await sessionStore.upsertPassages([p1, p2]);

  // Pre-segment into 2 chunks; chunk 0 succeeds, chunk 1 fails on first pass
  const segmenter = new IncrementalContextSegmenter({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    audioStore,
    limits: { minPassagesPerChunk: 1, minChunkDurationMs: 20_000, pauseGapBoundaryMs: 4_500 },
    transport: async (input) => ({
      proposal: {
        boundaries: buildHeuristicContextBoundaries({
          passages: input.candidatePassages,
          priorOverlapPassages: input.overlapPassages,
          limits: input.limits,
        }),
      },
    }),
  });
  const segRes = await segmenter.segmentIncremental({ flushFinal: true });
  assert.equal(segRes.createdChunks.length, 2);

  let failChunk1 = true;
  let chunk0ProcessCount = 0;
  const chunkTransport = async (
    input: Parameters<NonNullable<Parameters<typeof finalizeListenSession>[0]['chunkTransport']>>[0],
  ) => {
    if (input.chunk.index === 0) {
      chunk0ProcessCount += 1;
    }
    if (input.chunk.index === 1 && failChunk1) {
      throw new Error('Transient LLM timeout');
    }
    return {
      model: 'gemini-3.5-flash-lite',
      structured: {
        chunkId: input.chunk.chunkId,
        sessionId: input.sessionId,
        title: input.chunk.index === 0 ? 'Incremental Chunking Plan' : 'Privacy & Deletion Controls',
        summary:
          input.chunk.index === 0
            ? 'Team agreed to prioritize incremental chunking.'
            : 'Team required full user control over audio deletion.',
        keyPoints: [
          input.chunk.index === 0
            ? 'Build incremental chunking first'
            : 'Users control original audio deletion',
        ],
        topics: [input.chunk.index === 0 ? 'Architecture' : 'Privacy'],
        entities: ['Listen'],
        facts: [],
        decisions: [
          {
            text:
              input.chunk.index === 0
                ? 'Build incremental chunking first'
                : 'Allow complete audio deletion',
            attribution: 'explicit' as const,
            confidence: 'high' as const,
            references: [
              {
                passageId: input.passages[0].passageId,
                startMs: input.passages[0].startMs,
                endMs: input.passages[0].endMs,
              },
            ],
          },
        ],
        actionItems: [],
        questions: [],
        highlights: [],
        explicitVsInferred: [],
        references: [
          {
            passageId: input.passages[0].passageId,
            startMs: input.passages[0].startMs,
            endMs: input.passages[0].endMs,
          },
        ],
      },
    };
  };

  const queue = new ListenChunkStructuringQueue({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    audioStore,
    transport: chunkTransport,
  });
  await queue.drainAvailable();

  const observedStatuses: string[] = [];
  // Stop & finalize immediately while chunk 1 is failed -> must yield 'partial' yet accessible
  const partialRes = await finalizeListenSession({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    audioStore,
    drainPendingChunks: false,
    onSessionUpdated: (s) => observedStatuses.push(s.status),
    synthesisTransport: async (input) => {
      const workerRes = await runListenSessionSynthesizerWorker(input, {
        llmCaller: async () =>
          JSON.stringify({
            suggestedTitle: 'Architecture & Privacy Sync',
            overview: 'Covered incremental chunking; privacy chunk still incomplete.',
            summary: 'Incremental chunking was prioritized while remaining sections are pending.',
            mainTopics: ['Architecture'],
            importantDiscussions: ['Incremental chunking priority'],
            findings: ['Chunking precedes synthesis'],
            decisions: input.completedChunks.flatMap((c) => c.structured.decisions),
            actionItems: [],
            questions: [],
            referencedChunkIds: input.completedChunks.map((c) => c.chunkId),
          }),
      });
      return workerRes;
    },
  });

  assert.ok(partialRes.session);
  assert.equal(partialRes.session.status, 'partial');
  assert.equal(partialRes.session.failedTasksCount, 1);
  assert.equal(partialRes.completedChunksCount, 1);
  assert.ok(observedStatuses.includes('finalizing'));
  assert.equal(chunk0ProcessCount, 1);

  // Now recover and trigger "Retry incomplete tasks" -> retries ONLY failed chunk 1, transitions partial -> ready
  failChunk1 = false;
  const readyRes = await retryIncompleteListenTasks({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    audioStore,
    chunkTransport,
    synthesisTransport: async (input) =>
      runListenSessionSynthesizerWorker(input, {
        llmCaller: async () =>
          JSON.stringify({
            suggestedTitle: 'Listen Architecture & Privacy Sync',
            overview: 'Aligned on incremental chunking and user-controlled audio deletion.',
            summary:
              'The team decided to build incremental chunking first and guarantee complete user deletion of recorded audio.',
            mainTopics: ['Architecture', 'Privacy'],
            importantDiscussions: ['Incremental chunking', 'Audio retention & deletion'],
            findings: ['Incremental processing protects long recordings'],
            decisions: input.completedChunks.flatMap((c) => c.structured.decisions),
            actionItems: [],
            questions: [],
            referencedChunkIds: input.completedChunks.map((c) => c.chunkId),
          }),
      }),
  });

  assert.ok(readyRes.session);
  assert.equal(readyRes.session.status, 'ready');
  assert.equal(readyRes.session.failedTasksCount, 0);
  assert.equal(readyRes.session.pendingTasksCount, 0);
  assert.equal(readyRes.completedChunksCount, 2);
  // Chunk 0 was already completed, so it was NOT duplicated or re-run!
  assert.equal(chunk0ProcessCount, 1);
  const finalChunks = await sessionStore.listChunks(session.sessionId);
  assert.equal(finalChunks.length, 2);
  assert.equal(readyRes.session.decisions.length, 2);
  // Audio segments & passages remain completely intact
  const finalSegments = await audioStore.listSessionSegments(session.sessionId);
  assert.equal(finalSegments.length, 2);
});

test('graceful degradation: synthesis failure and API validation errors keep audio & transcript safe', async () => {
  const sessionStore = new InMemoryListenSessionStore();
  const session = makeSession({
    sessionId: 'lsn_sess_degrade',
    title: 'Custom Team Title',
    status: 'recording',
  });
  await sessionStore.saveSession(session);
  await sessionStore.upsertPassages([
    makePassage({
      id: 'lsn_pas_d1',
      sessionId: session.sessionId,
      startMs: 0,
      endMs: 30_000,
      text: 'Important discussion preserved in transcript.',
    }),
  ]);

  // Both chunk structuring and synthesis fail -> degrades gracefully to accessible 'partial' session
  const degraded = await finalizeListenSession({
    userId: session.userId,
    sessionId: session.sessionId,
    sessionStore,
    drainPendingChunks: true,
    chunkTransport: async () => {
      throw new Error('Network unavailable');
    },
    synthesisTransport: async () => {
      throw new Error('Synthesizer unavailable');
    },
  });

  assert.ok(degraded.session);
  assert.equal(degraded.session.status, 'partial');
  // Preserves custom user title
  assert.equal(degraded.session.title, 'Custom Team Title');
  assert.ok(degraded.session.summary.includes('Important discussion preserved'));
  const passagesAfter = await sessionStore.listPassages(session.sessionId);
  assert.equal(passagesAfter.length, 1);

  // API action router rejects malformed Phase 4 payloads cleanly with 400
  await assert.rejects(
    () =>
      handleListenActionRequest({
        action: 'segment_context',
        sessionId: 'lsn_sess_degrade',
        candidatePassages: [],
      }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 400,
  );
  await assert.rejects(
    () =>
      handleListenActionRequest({
        action: 'structure_chunk',
        sessionId: 'lsn_sess_degrade',
        chunk: {},
      }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 400,
  );

  // Deterministic ID sanity check for chunk job IDs
  const j1 = createListenDeterministicId('chunk', 'job:lsn_sess_degrade:lsn_chk_1');
  const j2 = createListenDeterministicId('chunk', 'job:lsn_sess_degrade:lsn_chk_1');
  assert.equal(j1, j2);
});
