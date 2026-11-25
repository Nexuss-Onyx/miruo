/**
 * MIRUO Listen — Phase 7 (L7.1) End-to-End Long-Session & Failure-Recovery Stress Tests
 *
 * Verifies:
 *   - 2+ hour session simulation (246 x 30s = 7,380s) with zero binary audio loss
 *   - Exclusive `gemini-3.5-transcribe-live` usage & 20K TPM live/backfill pacing
 *   - WebSocket rollover stitching across 12+ generations with monotonic timestamps
 *   - Mid-session crash recovery (`recording` -> `partial`) without segment duplication
 *   - Failed transcription & chunk retry idempotency (`partial` -> `ready`)
 *   - Progressive Stage 1/Stage 2 retrieval under 185K ceiling with source citations
 *   - Auditable transcript correction (`rawText` intact) & complete session + audio deletion
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InMemoryListenAudioStore,
  computeAudioChecksum,
} from './audioStore.js';
import {
  IncrementalContextSegmenter,
} from './chunker.js';
import {
  buildListenRetrievalContext,
  createEmptyListenTransportSnapshot,
} from './contextAdapter.js';
import {
  LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
  LISTEN_TRANSCRIPTION_MODEL,
  LISTEN_TRANSCRIPTION_TPM_LIMIT,
  createListenDeterministicId,
  type AudioSegmentRecord,
  type ListenSession,
  type StructuredChunkMemory,
  type TranscriptPassage,
} from './contracts.js';
import {
  ListenChunkStructuringQueue,
  finalizeListenSession,
  retryIncompleteListenTasks,
} from './finalizer.js';
import {
  correctTranscriptPassage,
  deleteListenSessionCompletely,
} from './management.js';
import {
  ListenTranscriptionPipelineQueue,
} from './pipelineQueue.js';
import {
  searchListenMemory,
} from './search.js';
import {
  InMemoryListenSessionStore,
  recoverInterruptedSessions,
} from './sessionStore.js';
import {
  ListenLiveRolloverManager,
  ListenTranscriptionTpmPacer,
  assertAllowedListenTranscriptionModel,
  buildTranscriptPassage,
} from './transcriptionRouter.js';

function createTinyWavBytes(sampleCount = 320): Uint8Array {
  const byteRate = 16_000 * 2;
  const dataSize = sampleCount * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // "RIFF"
  view.setUint32(0, 0x52494646, false);
  view.setUint32(4, 36 + dataSize, true);
  // "WAVE"
  view.setUint32(8, 0x57415645, false);
  // "fmt "
  view.setUint32(12, 0x666d7420, false);
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16_000, true); // 16kHz
  view.setUint32(28, byteRate, true);
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16-bit
  // "data"
  view.setUint32(36, 0x64617461, false);
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.25) * 4_000), true);
  }

  return new Uint8Array(buffer);
}

const LONG_SESSION_TOPICS = [
  'Architecture migration and database sharding timelines',
  'Production latency incident postmortem and circuit breakers',
  'Q4 hiring plan and engineering headcount budget',
  'Zero-trust key rotation and SOC2 security audit',
  'Mobile edge caching and offline IndexedDB sync',
  'Customer beta telemetry and onboarding conversion fixes',
  'Canary deployment rollback safeguards and SRE runbooks',
  'Internationalization roadmap and regional compliance readiness',
  'Observability pipeline cost reduction and OpenTelemetry sampling',
  'Partner API rate limiting and webhook signature verification',
  'Distributed tracing correlation IDs across gateway workers',
  'Launch freeze checklist and final go-live signoff',
];

test('2+ hour Listen session survives WS rollovers, 20K TPM pacing, crash recovery, retry, search, edit, and full deletion', async () => {
  const userId = 'user_long_session';
  const sessionId = 'lsn_sess_2hour_stress';
  const startedAt = '2026-11-24T09:00:00.000Z';
  const audioStore = new InMemoryListenAudioStore();
  const sessionStore = new InMemoryListenSessionStore();
  const tinyWav = createTinyWavBytes(320);
  const tinyChecksum = computeAudioChecksum(tinyWav);

  // Enforce model guard policy upfront
  assert.equal(assertAllowedListenTranscriptionModel(LISTEN_TRANSCRIPTION_MODEL), 'gemini-3.5-transcribe-live');
  for (const prohibited of LISTEN_PROHIBITED_TRANSCRIPTION_MODELS) {
    assert.throws(() => assertAllowedListenTranscriptionModel(prohibited));
  }

  // 1. Persist 246 x 30s audio segments = 7,380 seconds (2 hours 3 minutes)
  const SEGMENT_COUNT = 246;
  const SEGMENT_MS = 30_000;
  const TOTAL_ACTIVE_MS = SEGMENT_COUNT * SEGMENT_MS;

  const initialSession: ListenSession = {
    sessionId,
    userId,
    title: 'Meeting Nov 24',
    type: 'meeting',
    status: 'recording',
    startedAt,
    endedAt: null,
    activeDurationMs: TOTAL_ACTIVE_MS - SEGMENT_MS * 2, // simulate slightly stale pre-crash checkpoint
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
  };
  await sessionStore.saveSession(initialSession);

  // Roll over Live WS every 10 minutes (20 segments) across the 2+ hour session
  const rollover = new ListenLiveRolloverManager({
    sessionId,
    initialOffsetMs: 0,
    maxConnectionMs: 10 * 60_000,
  });
  let wallMs = Date.parse(startedAt);
  rollover.beginGeneration(0, wallMs);

  const livePassages: TranscriptPassage[] = [];
  let prevEndMs = 0;

  for (let i = 0; i < SEGMENT_COUNT; i++) {
    const segStartMs = i * SEGMENT_MS;
    const segEndMs = segStartMs + SEGMENT_MS;
    const isTailMissedByCrash = i >= SEGMENT_COUNT - 4; // Last 4 segments (2 mins) missed live transcription before crash

    const segRecord: AudioSegmentRecord = {
      segId: createListenDeterministicId('segment', `${sessionId}:${i}`),
      sessionId,
      index: i,
      startMs: segStartMs,
      endMs: segEndMs,
      mimeType: 'audio/wav',
      byteLength: tinyWav.byteLength,
      checksum: tinyChecksum,
      storageKey: `idb://audio_segments/${sessionId}/${i}`,
      transcriptionStatus:
        i === SEGMENT_COUNT - 4 || i === SEGMENT_COUNT - 3
          ? 'failed'
          : isTailMissedByCrash
            ? 'pending'
            : 'completed',
      retryCount: i === SEGMENT_COUNT - 4 ? 1 : 0,
    };
    await audioStore.putSegmentAudio(segRecord, tinyWav, userId);

    // Simulate WS rollover check every 10 minutes (20 segments)
    wallMs += SEGMENT_MS;
    rollover.noteAudioProgress(segEndMs);
    if (rollover.needsProactiveRollover(wallMs)) {
      const state = rollover.beginGeneration(segEndMs, wallMs);
      assert.ok(state.generation >= 2);
      assert.ok(state.sessionOffsetMs >= prevEndMs);
    }

    if (!isTailMissedByCrash) {
      const topicIdx = Math.floor(i / 21) % LONG_SESSION_TOPICS.length;
      const isTopicShiftBoundary = i > 0 && i % 21 === 0;
      const speaker = `Speaker ${(i % 3) + 1}`;
      const isUncertainRegion = i === 120; // One noisy passage at ~60 minutes
      const isKeySearchSegment = i === 190; // Around 01:35:00 -> specific memorable milestone

      let rawText: string;
      if (isUncertainRegion) {
        rawText = `${speaker}: [inaudible] maybe bump timeout threshold?`;
      } else if (isKeySearchSegment) {
        rawText = `${speaker}: Moving on to our canary gate: we approved Helios Edge Cache with a 15ms p99 SLA.`;
      } else if (isTopicShiftBoundary) {
        rawText = `${speaker}: Next topic — ${LONG_SESSION_TOPICS[topicIdx]}. Let's align on milestones and owners.`;
      } else {
        rawText = `${speaker}: Segment ${i + 1} covering ${LONG_SESSION_TOPICS[topicIdx]}. Execution remains on schedule.`;
      }

      const relTiming = rollover.allocatePassageTiming({
        relativeStartMs: (segStartMs + 600) - rollover.getState().sessionOffsetMs,
        relativeEndMs: (segEndMs - 1_200) - rollover.getState().sessionOffsetMs,
        spokenText: rawText,
      });

      assert.ok(
        relTiming.startMs >= prevEndMs,
        `Monotonic timestamp violated at segment ${i}: ${relTiming.startMs} < ${prevEndMs}`,
      );
      prevEndMs = relTiming.endMs;

      const passage = buildTranscriptPassage({
        sessionId,
        segmentId: segRecord.segId,
        sequenceKey: `live_${i}`,
        startMs: relTiming.startMs,
        endMs: relTiming.endMs,
        rawText,
        createdAt: new Date(wallMs).toISOString(),
      });
      assert.ok(passage);
      if (isUncertainRegion) {
        assert.equal(passage.confidence, 'uncertain');
      }
      livePassages.push(passage);
    }
  }

  assert.ok(rollover.getState().generation >= 12, 'Expected >=12 WS rollovers over 2h 03m session');
  await sessionStore.upsertPassages(livePassages);

  // 2. Verify 20K TPM Sliding Pacer prioritizes live capture over backfill
  const pacer = new ListenTranscriptionTpmPacer({
    limitTpm: LISTEN_TRANSCRIPTION_TPM_LIMIT,
    liveReserveTpm: 4_000,
  });
  const t0 = Date.parse('2026-11-24T11:05:00.000Z');
  pacer.recordUsage('live', 14_500, t0);
  // Backfill headroom with 4K reserve is 20,000 - 4,000 - 14,500 = 1,500 tokens
  const bigBackfillDecision = pacer.canDispatchBackfill(2_000, t0 + 500);
  assert.equal(bigBackfillDecision.allowed, false);
  assert.ok(bigBackfillDecision.waitMs > 0);
  // Live stream can still dispatch within remaining 20K ceiling
  const liveDecision = pacer.canDispatchLive(3_500, t0 + 600);
  assert.equal(liveDecision.allowed, true);
  // After sliding window expires (+61s), full headroom recovers
  const recoveredBackfill = pacer.canDispatchBackfill(2_000, t0 + 61_000);
  assert.equal(recoveredBackfill.allowed, true);

  // 3. Simulate mid-session crash recovery (`recording` -> `partial`) without losing or duplicating segments
  const recoveredSessions = await recoverInterruptedSessions(
    userId,
    sessionStore,
    audioStore,
    '2026-11-24T11:05:00.000Z',
  );
  assert.equal(recoveredSessions.length, 1);
  assert.equal(recoveredSessions[0].status, 'partial');
  assert.equal(recoveredSessions[0].activeDurationMs, TOTAL_ACTIVE_MS);
  assert.equal(recoveredSessions[0].pendingTasksCount + recoveredSessions[0].failedTasksCount, 4);
  assert.equal((await audioStore.listSessionSegments(sessionId)).length, SEGMENT_COUNT);

  // Re-running crash recovery must be idempotent
  const secondRecovery = await recoverInterruptedSessions(
    userId,
    sessionStore,
    audioStore,
    '2026-11-24T11:05:10.000Z',
  );
  assert.equal(secondRecovery.length, 0);

  // 4. Incremental semantic chunking on the recovered transcript + simulate 1 failed chunk on initial Stop
  const segmenter = new IncrementalContextSegmenter({
    userId,
    sessionId,
    sessionStore,
    audioStore,
    transport: async () => {
      // Force heuristic semantic boundary path so long multi-topic transcript segments cleanly
      throw new Error('Offline during segmentation');
    },
  });
  const segResult = await segmenter.segmentIncremental({ flushFinal: true });
  assert.ok(segResult.createdChunks.length >= 10, 'Expected multi-chunk breakdown across 2-hour session');

  // Verify every passage from the 242 live segments is covered once with zero duplicates
  const initialChunks = await sessionStore.listChunks(sessionId);
  const coveredPassages = initialChunks.flatMap((c) => c.passageIds);
  assert.equal(new Set(coveredPassages).size, coveredPassages.length, 'No duplicate passage assignments across chunks');
  assert.equal(coveredPassages.length, livePassages.length, 'Every live passage covered by contextual chunks');

  // Structure chunks, intentionally failing chunk index 2 once to test partial finalization
  const failedOnceChunkIds = new Set<string>();
  const targetFailingChunkId = initialChunks[2].chunkId;

  const structureTransport = async (input: {
    chunk: { chunkId: string; index: number; title: string; startMs: number; endMs: number; passageIds: string[] };
    passages: TranscriptPassage[];
  }): Promise<{ structured: StructuredChunkMemory; model: string }> => {
    if (input.chunk.chunkId === targetFailingChunkId && !failedOnceChunkIds.has(targetFailingChunkId)) {
      failedOnceChunkIds.add(targetFailingChunkId);
      throw new Error('Transient chunk summarizer timeout');
    }
    const containsHelios = input.passages.some((p) => p.text.includes('Helios Edge Cache'));
    const containsUncertain = input.passages.some((p) => p.confidence === 'uncertain');
    const firstPassage = input.passages[0];
    const refs = firstPassage
      ? [
          {
            passageId: firstPassage.passageId,
            segmentId: firstPassage.segmentId,
            startMs: firstPassage.startMs,
            endMs: firstPassage.endMs,
          },
        ]
      : [];
    return {
      model: 'gemini-3.5-flash-lite',
      structured: {
        chunkId: input.chunk.chunkId,
        title: containsHelios ? 'Helios Edge Cache Canary SLA' : input.chunk.title,
        summary: containsHelios
          ? 'Approved Helios Edge Cache with a strict 15ms p99 latency SLA during canary rollout.'
          : `Structured summary for ${input.chunk.title} (${input.passages.length} passages).`,
        keyPoints: containsHelios
          ? ['Approved Helios Edge Cache', 'Target latency set to 15ms p99 SLA']
          : [`Reviewed ${input.chunk.title}`],
        topics: containsHelios ? ['Helios Edge Cache', 'Canary Gate', 'Latency SLA'] : ['Engineering Sync'],
        entities: containsHelios ? ['Helios Edge Cache'] : [],
        facts: containsHelios
          ? [{ text: 'Helios Edge Cache p99 SLA is 15ms', attribution: 'explicit', confidence: 'high', references: refs }]
          : [],
        decisions: containsHelios
          ? [{ text: 'Approved Helios Edge Cache for canary rollout', attribution: 'explicit', confidence: 'high', references: refs }]
          : [],
        actionItems: containsHelios
          ? [{ description: 'Monitor Helios Edge Cache p99 telemetry', ownerLabel: 'Speaker 2', attribution: 'explicit', confidence: 'high', references: refs }]
          : [],
        questions: containsUncertain ? ['Clarify timeout threshold from noisy audio'] : [],
        highlights: containsHelios
          ? [{ label: 'Canary SLA', quote: 'we approved Helios Edge Cache with a 15ms p99 SLA', attribution: 'explicit', confidence: 'high', references: refs }]
          : [],
        explicitVsInferred: [
          {
            text: firstPassage?.text ?? input.chunk.title,
            attribution: containsUncertain ? 'unresolved' : 'explicit',
            confidence: containsUncertain ? 'uncertain' : 'high',
            references: refs,
          },
        ],
        references: refs,
      },
    };
  };

  const chunkQueue = new ListenChunkStructuringQueue({
    userId,
    sessionId,
    sessionStore,
    audioStore,
    transport: structureTransport,
    baseBackoffMs: 60_000,
  });
  await chunkQueue.drainAvailable(60);

  // Finalize on Stop immediately despite failed segment transcriptions & 1 failed chunk -> 'partial'
  const partialFinalize = await finalizeListenSession({
    userId,
    sessionId,
    sessionStore,
    audioStore,
    drainPendingChunks: false,
    segmentationTransport: async () => {
      throw new Error('Offline during initial finalization');
    },
    synthesisTransport: async (input) => ({
      model: 'gemini-3.5-flash-lite',
      synthesis: {
        suggestedTitle: 'Architecture, Incident & Helios Edge Sync (Nov 24)',
        overview: `Covered ${input.completedChunks.length} engineering topics over 2 hours.`,
        summary: 'Two-hour engineering sync covering architecture migration, incident postmortem, and Helios Edge Cache.',
        mainTopics: ['Architecture migration', 'Helios Edge Cache', 'Security Audit'],
        importantDiscussions: ['Helios Edge Cache canary gate approved'],
        findings: ['15ms p99 SLA verified for canary'],
        decisions: [{ text: 'Approved Helios Edge Cache for canary rollout', attribution: 'explicit', confidence: 'high', references: [] }],
        actionItems: [{ description: 'Monitor Helios Edge Cache p99 telemetry', ownerLabel: 'Speaker 2', attribution: 'explicit', confidence: 'high', references: [] }],
        questions: ['Clarify timeout threshold from noisy audio'],
        referencedChunkIds: input.completedChunks.map((c) => c.chunkId),
      },
    }),
  });

  assert.ok(partialFinalize.session);
  assert.equal(partialFinalize.session.status, 'partial');
  assert.ok(partialFinalize.incompleteTasksCount >= 5, 'Should count 4 incomplete segments + 1 failed chunk');

  // 5. Retry Incomplete Tasks (`partial` -> `ready`) cleanly without duplicating chunks or passages
  const seenModels: string[] = [];
  const backfillPacer = new ListenTranscriptionTpmPacer({ limitTpm: LISTEN_TRANSCRIPTION_TPM_LIMIT });
  const backfillQueue = new ListenTranscriptionPipelineQueue({
    userId,
    sessionId,
    audioStore,
    sessionStore,
    tpmPacer: backfillPacer,
    baseBackoffMs: 100,
    transport: async (input) => {
      seenModels.push(LISTEN_TRANSCRIPTION_MODEL);
      return {
        model: LISTEN_TRANSCRIPTION_MODEL,
        passages: [
          buildTranscriptPassage({
            sessionId,
            segmentId: input.segment.segId,
            sequenceKey: `backfill_${input.segment.index}`,
            startMs: input.segment.startMs + 500,
            endMs: input.segment.endMs - 500,
            rawText:
              input.segment.index === SEGMENT_COUNT - 1
                ? 'Speaker 1: Final wrap-up and deployment freeze confirmed for Friday morning.'
                : `Speaker 2: Backfilled segment ${input.segment.index + 1} completing action items.`,
          })!,
        ],
      };
    },
  });

  const retryResult = await retryIncompleteListenTasks({
    userId,
    sessionId,
    sessionStore,
    audioStore,
    transcriptionQueue: backfillQueue,
    segmentationTransport: async () => {
      throw new Error('Use heuristic tail segmentation');
    },
    chunkTransport: structureTransport,
    synthesisTransport: async (input) => ({
      model: 'gemini-3.5-flash-lite',
      synthesis: {
        suggestedTitle: 'Architecture, Incident & Helios Edge Sync (Nov 24)',
        overview: `Fully reconciled ${input.completedChunks.length} topics over 2h 03m.`,
        summary: 'Complete synthesis of the 2-hour engineering session including Helios Edge Cache and deployment freeze.',
        mainTopics: ['Architecture migration', 'Helios Edge Cache', 'Deployment Freeze'],
        importantDiscussions: ['Helios Edge Cache canary gate approved with 15ms p99 SLA'],
        findings: ['Zero packet loss during canary'],
        decisions: [
          { text: 'Approved Helios Edge Cache', attribution: 'explicit', confidence: 'high', references: [] },
          { text: 'Deployment freeze confirmed for Friday morning', attribution: 'explicit', confidence: 'high', references: [] },
        ],
        actionItems: [{ description: 'Monitor Helios Edge Cache p99 telemetry', ownerLabel: 'Speaker 2', attribution: 'explicit', confidence: 'high', references: [] }],
        questions: [],
        referencedChunkIds: input.completedChunks.map((c) => c.chunkId),
      },
    }),
  });

  assert.ok(retryResult.session);
  assert.equal(retryResult.session.status, 'ready');
  assert.equal(retryResult.session.pendingTasksCount, 0);
  assert.equal(retryResult.session.failedTasksCount, 0);
  assert.equal(seenModels.length, 4, 'Only the 4 incomplete tail segments should be backfilled');
  assert.ok(seenModels.every((m) => m === 'gemini-3.5-transcribe-live'));

  const finalPassages = await sessionStore.listPassages(sessionId);
  const finalChunks = await sessionStore.listChunks(sessionId);
  assert.equal(finalPassages.length, SEGMENT_COUNT, 'All 246 segments produce exactly 246 unique passages');
  assert.ok(finalChunks.every((c) => c.status === 'completed' && Boolean(c.structured)));

  // Running retry again must be a no-op (zero duplicate chunks or duplicate passages)
  const chunkCountBeforeNoop = finalChunks.length;
  const noopRetry = await retryIncompleteListenTasks({
    userId,
    sessionId,
    sessionStore,
    audioStore,
    transcriptionQueue: backfillQueue,
    chunkTransport: structureTransport,
    synthesisTransport: async (input) => ({
      model: 'gemini-3.5-flash-lite',
      synthesis: {
        suggestedTitle: retryResult.session!.title,
        overview: retryResult.session!.overview,
        summary: retryResult.session!.summary,
        mainTopics: retryResult.session!.mainTopics,
        importantDiscussions: retryResult.session!.importantDiscussions,
        findings: retryResult.session!.findings,
        decisions: retryResult.session!.decisions,
        actionItems: retryResult.session!.actionItems,
        questions: retryResult.session!.questions,
        referencedChunkIds: input.completedChunks.map((c) => c.chunkId),
      },
    }),
  });
  assert.equal(noopRetry.session?.status, 'ready');
  assert.equal((await sessionStore.listChunks(sessionId)).length, chunkCountBeforeNoop);
  assert.equal((await sessionStore.listPassages(sessionId)).length, SEGMENT_COUNT);

  // 6. Search, 185K Progressive Context Packing & Traceable Source Citations
  const snapshot = createEmptyListenTransportSnapshot(userId, '2026-11-24T11:10:00.000Z');
  snapshot.sessions = [noopRetry.session!];
  snapshot.chunks = await sessionStore.listChunks(sessionId);
  snapshot.passages = await sessionStore.listPassages(sessionId);

  const retrieval = buildListenRetrievalContext(snapshot, {
    queryText: 'What latency SLA did we approve for Helios Edge Cache?',
    pinnedSessionId: sessionId,
    userId,
    maxTokens: 3_200,
    channelMode: 'chat',
    nowIso: '2026-11-24T12:00:00.000Z',
  });

  assert.equal(retrieval.scopeUsed, 'session');
  assert.ok(retrieval.tokenEstimate > 50 && retrieval.tokenEstimate <= 3_200, 'Progressive context stays well within budget');
  assert.match(retrieval.contextBlock, /Helios Edge Cache/);
  assert.ok(retrieval.citations.length >= 1);
  const heliosCitation = retrieval.citations.find((c) => c.excerpt.includes('Helios Edge Cache'));
  assert.ok(heliosCitation, 'Citation should pinpoint the Helios Edge Cache excerpt');
  assert.ok(heliosCitation.startMs >= 190 * SEGMENT_MS && heliosCitation.startMs < 191 * SEGMENT_MS);

  // 7. Inline Passage Correction (rawText immutable, search index refreshed, binary audio intact)
  const noisyPassage = finalPassages.find((p) => p.confidence === 'uncertain');
  assert.ok(noisyPassage);
  const editResult = await correctTranscriptPassage(
    sessionStore,
    sessionId,
    noisyPassage.passageId,
    'Speaker 1: Let us raise the Quantum Circuit Timeout threshold to 900ms.',
    userId,
  );
  assert.ok(editResult);
  assert.equal(editResult.passage.userEdited, true);
  assert.match(editResult.passage.rawText, /\[inaudible\]/);
  assert.equal(editResult.passage.confidence, 'high');

  const editedSearch = searchListenMemory(
    {
      sessions: [editResult.session],
      chunks: await sessionStore.listChunks(sessionId),
      passages: await sessionStore.listPassages(sessionId),
    },
    'Quantum Circuit Timeout',
  );
  assert.equal(editedSearch.hits.length, 1);

  const firstAudioStats = await audioStore.getSessionAudioStats(sessionId);
  assert.equal(firstAudioStats.segmentCount, SEGMENT_COUNT);

  // 8. Complete Deletion (session, chunks, passages, jobs, and all 246 audio segments)
  const deleted = await deleteListenSessionCompletely(sessionStore, audioStore, sessionId, userId);
  assert.equal(deleted, true);

  assert.equal((await sessionStore.listSessions(userId)).length, 0);
  assert.equal((await sessionStore.listChunks(sessionId)).length, 0);
  assert.equal((await sessionStore.listPassages(sessionId)).length, 0);
  assert.equal((await sessionStore.listPendingJobs(sessionId)).length, 0);
  assert.equal((await audioStore.listSessionSegments(sessionId)).length, 0);
  assert.equal(await audioStore.getSegmentBinary(createListenDeterministicId('segment', `${sessionId}:0`)), null);
});
