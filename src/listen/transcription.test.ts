import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createListenDeterministicId,
  LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
  LISTEN_TRANSCRIPTION_MODEL,
  LISTEN_TRANSCRIPTION_TPM_LIMIT,
  type AudioSegmentRecord,
  type ListenSession,
  type TranscriptPassage,
} from './contracts';
import { InMemoryListenAudioStore } from './audioStore';
import { InMemoryListenSessionStore } from './sessionStore';
import {
  assertAllowedListenTranscriptionModel,
  buildTranscriptPassage,
  detectTranscriptConfidence,
  LISTEN_TRANSCRIPTION_TIER,
  ListenLiveRolloverManager,
  ListenTranscriptionTpmPacer,
  parseListenTranscriptTurn,
} from './transcriptionRouter';
import {
  ListenTranscriptionPipelineQueue,
  reconcileSegmentPassages,
  tryExtractPcm16FromWavBytes,
} from './pipelineQueue';
import {
  handleListenActionRequest,
  validateOptionalModelOverride,
} from '../server/listenApi';

function createSyntheticWav16kMono(durationSamples = 1600): Uint8Array {
  const dataSize = durationSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, 16_000, true); // 16kHz
  view.setUint32(28, 32_000, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // 16-bit
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < durationSamples; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.1) * 8000), true);
  }
  return new Uint8Array(buffer);
}

function makeTestSession(sessionId: string, userId = 'user_alpha'): ListenSession {
  const now = '2026-11-25T10:00:00.000Z';
  return {
    sessionId,
    userId,
    title: 'Architecture Review — Nov 25',
    type: 'meeting',
    status: 'partial',
    startedAt: now,
    endedAt: '2026-11-25T10:05:00.000Z',
    activeDurationMs: 40_000,
    audioRetentionPolicy: 'retain_indefinitely',
    consentConfirmedAt: now,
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
    pendingTasksCount: 1,
    failedTasksCount: 0,
    updatedAt: now,
  };
}

test('enforces exclusive gemini-3.5-transcribe-live model selection and blocks gemini-3.5-transcribe', () => {
  assert.equal(LISTEN_TRANSCRIPTION_MODEL, 'gemini-3.5-transcribe-live');
  assert.equal(LISTEN_TRANSCRIPTION_TPM_LIMIT, 20_000);
  assert.equal(LISTEN_TRANSCRIPTION_TIER.apiModel, 'gemini-3.5-transcribe-live');
  assert.equal(LISTEN_TRANSCRIPTION_TIER.tpmLimit, 20_000);
  assert.equal(LISTEN_TRANSCRIPTION_TIER.rpmLimit, null);
  assert.equal(LISTEN_TRANSCRIPTION_TIER.rpdLimit, null);

  assert.equal(
    assertAllowedListenTranscriptionModel('models/gemini-3.5-transcribe-live'),
    'gemini-3.5-transcribe-live',
  );

  for (const prohibited of LISTEN_PROHIBITED_TRANSCRIPTION_MODELS) {
    assert.throws(() => assertAllowedListenTranscriptionModel(prohibited), /Prohibited/i);
    assert.throws(() => validateOptionalModelOverride(prohibited), /Prohibited/i);
  }
  assert.throws(() => assertAllowedListenTranscriptionModel('gemini-3.5-flash'), /Unsupported/i);
});

test('20K TPM sliding window throttles backfill under live pressure and recovers after 60s window slides', () => {
  const pacer = new ListenTranscriptionTpmPacer({
    limitTpm: 20_000,
    liveReserveTpm: 4_000,
  });
  const t0 = 1_000_000;

  // Simulate active live stream consuming 12,000 TPM in the current minute
  pacer.recordUsage('live', 12_000, t0);
  const snap1 = pacer.getBudgetSnapshot(t0 + 1_000);
  assert.equal(snap1.usedTpm, 12_000);
  assert.equal(snap1.remainingTpm, 8_000);
  // Ceiling for backfill is 20,000 - 4,000 = 16,000 => only 4,000 headroom left
  assert.equal(snap1.backfillHeadroomTpm, 4_000);

  // Backfill segment needing 5,000 tokens is throttled cleanly to protect live stream
  const blockedBackfill = pacer.canDispatchBackfill(5_000, t0 + 1_000);
  assert.equal(blockedBackfill.allowed, false);
  assert.ok(blockedBackfill.waitMs > 50_000);

  // Live audio frame needing 5,000 tokens is STILL allowed because reserve belongs to live
  const allowedLive = pacer.canDispatchLive(5_000, t0 + 1_000);
  assert.equal(allowedLive.allowed, true);

  // Advance past the 60s window -> backfill capacity recovers cleanly
  const afterMinute = pacer.canDispatchBackfill(5_000, t0 + 60_500);
  assert.equal(afterMinute.allowed, true);
  assert.equal(afterMinute.snapshot.usedTpm, 0);
});

test('ListenLiveRolloverManager stitches monotonic timestamps seamlessly across WebSocket rollovers', () => {
  const rollover = new ListenLiveRolloverManager({
    sessionId: 'lsn_sess_rollover',
    initialOffsetMs: 0,
    maxConnectionMs: 600_000,
  });

  const gen1 = rollover.beginGeneration(0, 10_000);
  assert.equal(gen1.generation, 1);
  assert.equal(rollover.needsProactiveRollover(10_000 + 300_000), false);
  assert.equal(rollover.needsProactiveRollover(10_000 + 600_001), true);

  rollover.noteAudioProgress(42_000);
  const p1 = rollover.allocatePassageTiming({ spokenText: 'First topic before rollover happens cleanly' });
  rollover.noteAudioProgress(605_000);
  const p2 = rollover.allocatePassageTiming({ spokenText: 'Second turn right before rotating connection' });
  assert.ok(p2.startMs >= p1.endMs);

  // Rotate connection at 605s active elapsed time
  const gen2 = rollover.beginGeneration(605_000, 700_000);
  assert.equal(gen2.generation, 2);
  assert.ok(gen2.sessionOffsetMs >= p2.endMs);

  rollover.noteAudioProgress(612_000);
  const p3 = rollover.allocatePassageTiming({ spokenText: 'Continuation after rollover without losing timestamps' });
  assert.ok(p3.startMs >= p2.endMs);
  assert.ok(p3.endMs > p3.startMs);
});

test('marks uncertain audio explicitly and enforces anonymous Speaker N labels without real-name inference', () => {
  assert.equal(detectTranscriptConfidence('Wait [inaudible] next Thursday'), 'uncertain');
  assert.equal(detectTranscriptConfidence('Okay ??? check numbers'), 'uncertain');
  assert.equal(detectTranscriptConfidence('Clear sentence', 0.42), 'uncertain');
  assert.equal(detectTranscriptConfidence('Clear sentence', 0.94), 'high');

  const pAnon = buildTranscriptPassage({
    sessionId: 'lsn_sess_diar',
    segmentId: 'lsn_seg_01',
    sequenceKey: '1',
    startMs: 1_000,
    endMs: 4_000,
    rawText: 'Speaker 2: Let us lock the API contract today.',
  });
  assert.ok(pAnon);
  assert.equal(pAnon.speakerLabel, 'Speaker 2');
  assert.equal(pAnon.text, 'Let us lock the API contract today.');
  assert.equal(pAnon.confidence, 'high');

  // Named person labels from upstream guesses must never surface as unverified speaker identities
  const parsedNamed = parseListenTranscriptTurn('Alice Johnson: Can we ship tomorrow?');
  assert.equal(parsedNamed.speakerLabel, undefined);
  assert.equal(parsedNamed.text, 'Can we ship tomorrow?');

  const uncertainPassage = buildTranscriptPassage({
    sessionId: 'lsn_sess_diar',
    segmentId: 'lsn_seg_02',
    sequenceKey: '2',
    startMs: 4_000,
    endMs: 7_500,
    rawText: 'Speaker 1: Maybe around [unclear] million users.',
  });
  assert.ok(uncertainPassage);
  assert.equal(uncertainPassage.speakerLabel, 'Speaker 1');
  assert.equal(uncertainPassage.confidence, 'uncertain');
});

test('incremental segment pipeline retries failed WAV segments and reconciles without duplicates or drift', async () => {
  const audioStore = new InMemoryListenAudioStore();
  const sessionStore = new InMemoryListenSessionStore();
  const pacer = new ListenTranscriptionTpmPacer();

  const sessionId = createListenDeterministicId('session', 'retry_test');
  const segId = createListenDeterministicId('segment', 'retry_seg_0');
  const userId = 'user_retry';

  await sessionStore.saveSession(makeTestSession(sessionId, userId));
  const wavBytes = createSyntheticWav16kMono(1600);
  const parsedPcm = tryExtractPcm16FromWavBytes(wavBytes);
  assert.ok(parsedPcm);
  assert.equal(parsedPcm.byteLength, 3200);

  const segment: AudioSegmentRecord = {
    segId,
    sessionId,
    index: 0,
    startMs: 0,
    endMs: 20_000,
    mimeType: 'audio/wav',
    byteLength: wavBytes.byteLength,
    checksum: 'chk_wav_0',
    storageKey: `memory://${segId}`,
    transcriptionStatus: 'failed',
    retryCount: 1,
  };
  await audioStore.putSegmentAudio(segment, wavBytes, userId);

  // Pre-seed one uncertain live passage and one userEdited passage in this segment
  const editedPassage: TranscriptPassage = {
    passageId: createListenDeterministicId('passage', 'edited_1'),
    sessionId,
    segmentId: segId,
    startMs: 1_000,
    endMs: 5_000,
    text: 'User verified opening note.',
    rawText: 'User verified opening note.',
    userEdited: true,
    confidence: 'high',
    createdAt: '2026-11-25T10:00:05.000Z',
  };
  const uncertainLivePassage: TranscriptPassage = {
    passageId: createListenDeterministicId('passage', 'uncertain_2'),
    sessionId,
    segmentId: segId,
    startMs: 8_000,
    endMs: 14_000,
    text: 'Revenue [inaudible] target.',
    rawText: 'Revenue [inaudible] target.',
    userEdited: false,
    confidence: 'uncertain',
    createdAt: '2026-11-25T10:00:12.000Z',
  };
  await sessionStore.upsertPassages([editedPassage, uncertainLivePassage]);

  let transportCalls = 0;
  const queue = new ListenTranscriptionPipelineQueue({
    userId,
    sessionId,
    audioStore,
    sessionStore,
    tpmPacer: pacer,
    baseBackoffMs: 200,
    transport: async (input) => {
      transportCalls += 1;
      assert.equal(input.mimeType, 'audio/pcm;rate=16000');
      assert.ok(input.pcm16Base64.length > 0);
      return {
        model: LISTEN_TRANSCRIPTION_MODEL,
        passages: [
          {
            ...editedPassage,
            text: 'Overwrite attempt should be ignored because userEdited is true.',
            userEdited: false,
          },
          {
            passageId: createListenDeterministicId('passage', 'backfill_2'),
            sessionId,
            segmentId: segId,
            startMs: 8_200,
            endMs: 13_800,
            text: 'Revenue target is four million dollars.',
            rawText: 'Revenue target is four million dollars.',
            userEdited: false,
            confidence: 'high',
            createdAt: '2026-11-25T10:01:00.000Z',
          },
        ],
      };
    },
  });

  const firstRun = await queue.processNext(Date.now());
  assert.equal(firstRun.status, 'processed');
  assert.equal(transportCalls, 1);

  const updatedSegment = await audioStore.getSegmentRecord(segId);
  assert.equal(updatedSegment?.transcriptionStatus, 'completed');

  const finalPassages = await sessionStore.listPassages(sessionId);
  assert.equal(finalPassages.length, 2);
  // Preserves user edit untouched
  assert.equal(finalPassages[0].text, 'User verified opening note.');
  // Upgrades uncertain region cleanly preserving timeline anchor
  assert.equal(finalPassages[1].text, 'Revenue target is four million dollars.');
  assert.equal(finalPassages[1].startMs, 8_000);
  assert.equal(finalPassages[1].confidence, 'high');

  // Re-running queue is idempotent (idle, no duplicate transport call)
  const secondRun = await queue.processNext(Date.now());
  assert.equal(secondRun.status, 'idle');
  assert.equal(transportCalls, 1);

  // Direct reconciliation check also skips duplicate text on overlap
  const dupCheck = reconcileSegmentPassages(
    finalPassages,
    [
      {
        ...finalPassages[1],
        passageId: createListenDeterministicId('passage', 'dup_other_id'),
      },
    ],
    updatedSegment!,
  );
  assert.equal(dupCheck.merged.length, 2);
  assert.equal(dupCheck.skippedDuplicates, 1);
});

test('server Listen action router validates inputs, status, and rejects prohibited models', async () => {
  const statusRes = await handleListenActionRequest({ action: 'status' });
  assert.equal(statusRes.model, 'gemini-3.5-transcribe-live');

  await assert.rejects(
    () =>
      handleListenActionRequest({
        action: 'live_token',
        userId: 'user_1',
        sessionId: 'lsn_sess_abc',
        model: 'gemini-3.5-transcribe',
      }),
    /Prohibited Listen transcription model/i,
  );

  await assert.rejects(
    () =>
      handleListenActionRequest({
        action: 'transcribe_segment',
        userId: 'user_1',
        sessionId: 'lsn_sess_abc',
        model: 'gemini-3.5-transcribe',
        segment: { segId: 'lsn_seg_1', sessionId: 'lsn_sess_abc' },
        pcm16Base64: 'AAAA',
      }),
    /Prohibited Listen transcription model/i,
  );

  await assert.rejects(
    () => handleListenActionRequest({ action: 'unknown_action' }),
    /Unsupported Listen action/i,
  );
});

test('Phase 3 client Listen modules avoid Node-only imports', () => {
  const files = ['transcriptionRouter.ts', 'pipelineQueue.ts'];
  const forbidden = [/from\s+['"]fs['"]/, /from\s+['"]path['"]/, /from\s+['"]ws['"]/, /@google\/genai/];
  for (const file of files) {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/listen', file), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(src), false, `${file} contains Node-only import ${pattern}`);
    }
  }
});
