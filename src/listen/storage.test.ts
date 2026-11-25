import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActiveDurationTracker,
  PcmFrameBatcher,
} from './audioCapture';
import {
  InMemoryListenAudioStore,
  computeAudioChecksum,
} from './audioStore';
import {
  InMemoryListenSessionStore,
  deleteSessionAndAudio,
  enforceAudioRetentionPolicies,
  recoverInterruptedSessions,
  resetDerivedChunksPreservingAudio,
} from './sessionStore';
import {
  createListenDeterministicId,
  type AudioSegmentRecord,
  type ListenSession,
  type TranscriptPassage,
} from './contracts';

function makeSession(overrides: Partial<ListenSession> = {}): ListenSession {
  const sessionId = overrides.sessionId ?? createListenDeterministicId('session', 'u1:sess-1');
  const now = overrides.startedAt ?? '2026-11-25T10:00:00.000Z';
  return {
    sessionId,
    userId: 'user_alpha',
    title: 'Architecture Sync',
    type: 'meeting',
    status: 'recording',
    startedAt: now,
    endedAt: null,
    activeDurationMs: 0,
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
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: now,
    ...overrides,
  };
}

function makeSegment(
  sessionId: string,
  index: number,
  startMs: number,
  endMs: number,
  status: AudioSegmentRecord['transcriptionStatus'] = 'pending',
): { record: AudioSegmentRecord; bytes: Uint8Array } {
  const bytes = new Uint8Array([index + 1, 0xaa, 0xbb, 0xcc, 0xdd]);
  const record: AudioSegmentRecord = {
    segId: createListenDeterministicId('segment', `${sessionId}:${index}:${startMs}`),
    sessionId,
    index,
    startMs,
    endMs,
    mimeType: 'audio/webm;codecs=opus',
    byteLength: bytes.byteLength,
    checksum: computeAudioChecksum(bytes),
    storageKey: `memory://audio_segments/${sessionId}/${index}`,
    transcriptionStatus: status,
    retryCount: 0,
    createdAt: '2026-11-25T10:00:20.000Z',
  };
  return { record, bytes };
}

test('ActiveDurationTracker accumulates active recording time accurately across pause/resume without clock drift', () => {
  const tracker = new ActiveDurationTracker();
  tracker.start(1_000);

  // Segment 0 runs 1_000 -> 21_000 (20s)
  const seg0 = tracker.commitSegmentWindow(21_000);
  assert.deepEqual(seg0, { startMs: 0, endMs: 20_000 });

  // Pause at 26_000 for 5 minutes (300_000ms wall gap)
  const pausedAt = tracker.pause(26_000);
  assert.equal(pausedAt, 25_000);
  assert.equal(tracker.isPaused(), true);
  assert.equal(tracker.getActiveDurationMs(326_000), 25_000);

  // Double-pause is idempotent
  assert.equal(tracker.pause(326_000), 25_000);

  // Resume at 326_000 and run 15s more -> total 40_000 active ms
  tracker.resume(326_000);
  assert.equal(tracker.isPaused(), false);
  const seg1 = tracker.commitSegmentWindow(341_000);
  assert.deepEqual(seg1, { startMs: 20_000, endMs: 40_000 });

  const total = tracker.stop(346_000);
  assert.equal(total, 45_000);
});

test('PcmFrameBatcher emits fixed-size base64 PCM frames and flushes remainder cleanly', () => {
  const batcher = new PcmFrameBatcher(512);
  const samples = new Float32Array(1100);
  samples.fill(0.25);

  const emitted = batcher.push(samples);
  assert.equal(emitted.length, 2); // 1024 samples emitted in 2 frames of 512

  const remainder = batcher.flush(); // remaining 76 samples
  assert.ok(typeof remainder === 'string' && remainder.length > 0);
  assert.equal(batcher.flush(), null);
});

test('segmented audio persistence enforces user isolation, playback URL lifecycle, and audio-vs-derived independence', async () => {
  const audioStore = new InMemoryListenAudioStore();
  const sessionStore = new InMemoryListenSessionStore();
  const session = makeSession({ userId: 'user_alpha' });
  await sessionStore.saveSession(session);

  const s0 = makeSegment(session.sessionId, 0, 0, 20_000, 'completed');
  const s1 = makeSegment(session.sessionId, 1, 20_000, 40_000, 'failed');
  await audioStore.putSegmentAudio(s0.record, s0.bytes, 'user_alpha');
  await audioStore.putSegmentAudio(s1.record, s1.bytes, 'user_alpha');

  // Strict userId isolation
  assert.equal(await sessionStore.getSession(session.sessionId, 'user_beta'), null);
  assert.equal((await sessionStore.listSessions('user_beta')).length, 0);
  assert.equal((await sessionStore.listSessions('user_alpha')).length, 1);

  // Playback handle tracking & cleanup
  const handle = await audioStore.createSegmentPlaybackUrl(s0.record.segId);
  assert.ok(handle !== null && handle.url.startsWith('blob:'));
  assert.equal(audioStore.getActiveUrlCount(), 1);
  handle.revoke();
  assert.equal(audioStore.getActiveUrlCount(), 0);

  // Store a transcript passage & a derived chunk
  const passage: TranscriptPassage = {
    passageId: createListenDeterministicId('passage', `${s0.record.segId}:0`),
    sessionId: session.sessionId,
    segmentId: s0.record.segId,
    startMs: 0,
    endMs: 12_000,
    speakerLabel: 'Speaker 1',
    text: 'Original spoken sentence.',
    rawText: 'Original spoken sentence.',
    userEdited: false,
    confidence: 'high',
    createdAt: '2026-11-25T10:00:15.000Z',
  };
  await sessionStore.upsertPassages([passage]);
  await sessionStore.upsertChunks([
    {
      chunkId: createListenDeterministicId('chunk', `${session.sessionId}:0`),
      sessionId: session.sessionId,
      index: 0,
      title: 'Intro',
      startMs: 0,
      endMs: 20_000,
      passageIds: [passage.passageId],
      segmentIds: [s0.record.segId],
      transcript: passage.text,
      status: 'completed',
      retryCount: 0,
    },
  ]);

  // Resetting derived chunks must NOT delete or corrupt original audio segments or passages
  const resetSession = await resetDerivedChunksPreservingAudio(
    session.sessionId,
    'user_alpha',
    sessionStore,
    audioStore,
  );
  assert.ok(resetSession !== null);
  assert.equal(resetSession.status, 'partial');
  assert.equal((await sessionStore.listChunks(session.sessionId)).length, 0);
  assert.equal((await sessionStore.listPassages(session.sessionId)).length, 1);
  assert.equal((await audioStore.listSessionSegments(session.sessionId)).length, 2);

  // Cascading deletion removes session, passages, chunks, jobs, AND all binary segments
  const deleted = await deleteSessionAndAudio(
    session.sessionId,
    'user_alpha',
    sessionStore,
    audioStore,
  );
  assert.equal(deleted, true);
  assert.equal(await sessionStore.getSession(session.sessionId, 'user_alpha'), null);
  assert.equal((await sessionStore.listPassages(session.sessionId)).length, 0);
  assert.equal((await audioStore.listSessionSegments(session.sessionId)).length, 0);
});

test('crash recovery transitions interrupted recording sessions to partial without duplicating segments or jobs', async () => {
  const audioStore = new InMemoryListenAudioStore();
  const sessionStore = new InMemoryListenSessionStore();

  const crashed = makeSession({
    sessionId: createListenDeterministicId('session', 'u1:crashed'),
    userId: 'user_alpha',
    status: 'recording',
    activeDurationMs: 20_000,
  });
  await sessionStore.saveSession(crashed);

  const seg0 = makeSegment(crashed.sessionId, 0, 0, 20_000, 'completed');
  const seg1 = makeSegment(crashed.sessionId, 1, 20_000, 45_000, 'pending');
  const seg2 = makeSegment(crashed.sessionId, 2, 45_000, 62_000, 'failed');
  await audioStore.putSegmentAudio(seg0.record, seg0.bytes, 'user_alpha');
  await audioStore.putSegmentAudio(seg1.record, seg1.bytes, 'user_alpha');
  await audioStore.putSegmentAudio(seg2.record, seg2.bytes, 'user_alpha');

  const firstRun = await recoverInterruptedSessions(
    'user_alpha',
    sessionStore,
    audioStore,
    '2026-11-25T10:05:00.000Z',
  );
  assert.equal(firstRun.length, 1);
  assert.equal(firstRun[0].status, 'partial');
  assert.equal(firstRun[0].activeDurationMs, 62_000);
  assert.equal(firstRun[0].pendingTasksCount, 1);
  assert.equal(firstRun[0].failedTasksCount, 1);

  const jobsAfterFirst = await sessionStore.listPendingJobs(crashed.sessionId);
  assert.equal(jobsAfterFirst.length, 2); // seg1 (pending) + seg2 (failed), never seg0 (completed)

  // Re-running recovery is idempotent and does not duplicate segments or jobs
  const secondRun = await recoverInterruptedSessions(
    'user_alpha',
    sessionStore,
    audioStore,
    '2026-11-25T10:06:00.000Z',
  );
  assert.equal(secondRun.length, 0);
  assert.equal((await audioStore.listSessionSegments(crashed.sessionId)).length, 3);
  assert.equal((await sessionStore.listPendingJobs(crashed.sessionId)).length, 2);
});

test('retention policy enforcement deletes expired audio while preserving transcript & session metadata', async () => {
  const audioStore = new InMemoryListenAudioStore();
  const sessionStore = new InMemoryListenSessionStore();

  const expiredReady = makeSession({
    sessionId: createListenDeterministicId('session', 'u1:retention-1'),
    userId: 'user_alpha',
    status: 'ready',
    audioRetentionPolicy: 'transcript_only_after_processing',
    endedAt: '2026-11-25T10:05:00.000Z',
  });
  const keepForever = makeSession({
    sessionId: createListenDeterministicId('session', 'u1:retention-2'),
    userId: 'user_alpha',
    status: 'ready',
    audioRetentionPolicy: 'retain_indefinitely',
    endedAt: '2026-01-01T00:00:00.000Z',
  });

  await sessionStore.saveSession(expiredReady);
  await sessionStore.saveSession(keepForever);

  const s1 = makeSegment(expiredReady.sessionId, 0, 0, 20_000, 'completed');
  const s2 = makeSegment(keepForever.sessionId, 0, 0, 20_000, 'completed');
  await audioStore.putSegmentAudio(s1.record, s1.bytes, 'user_alpha');
  await audioStore.putSegmentAudio(s2.record, s2.bytes, 'user_alpha');

  const result = await enforceAudioRetentionPolicies('user_alpha', sessionStore, audioStore);
  assert.deepEqual(result.prunedSessionIds, [expiredReady.sessionId]);
  assert.equal(result.freedBytes, s1.bytes.byteLength);

  // Expired session's metadata remains, audio is pruned; indefinite session keeps its audio
  assert.ok((await sessionStore.getSession(expiredReady.sessionId, 'user_alpha')) !== null);
  assert.equal((await audioStore.listSessionSegments(expiredReady.sessionId)).length, 0);
  assert.equal((await audioStore.listSessionSegments(keepForever.sessionId)).length, 1);
});

test('Phase 2 storage and capture modules contain zero Node-only imports', () => {
  for (const relPath of [
    'src/listen/audioStore.ts',
    'src/listen/sessionStore.ts',
    'src/listen/audioCapture.ts',
  ]) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.doesNotMatch(content, /from ['"](node:)?(fs|path|url|http|https)['"]/);
  }
});
