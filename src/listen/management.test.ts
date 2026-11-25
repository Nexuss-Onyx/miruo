import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryListenAudioStore } from './audioStore.js';
import {
  buildInitialListenSessionTitle,
  type ListenSession,
  type TranscriptPassage,
} from './contracts.js';
import {
  addListenAnnotation,
  addListenBookmark,
  correctTranscriptPassage,
  deleteListenAnnotation,
  deleteListenSessionCompletely,
  loadListenTransportSnapshot,
  removeListenBookmark,
  renameListenSession,
  updateListenAnnotation,
  updateListenRetentionPolicy,
} from './management.js';
import { searchListenMemory } from './search.js';
import {
  InMemoryListenSessionStore,
  type StoredContextualChunkRecord,
} from './sessionStore.js';

function createFixtureSession(overrides: Partial<ListenSession> = {}): ListenSession {
  const startedAt = '2026-11-24T10:00:00.000Z';
  return {
    sessionId: 'lsn_sess_mgmt_1',
    userId: 'user_mgmt',
    title: buildInitialListenSessionTitle('meeting', startedAt, 'Architecture Sync'),
    type: 'meeting',
    status: 'ready',
    startedAt,
    endedAt: '2026-11-24T10:15:00.000Z',
    activeDurationMs: 900_000,
    audioRetentionPolicy: 'retain_indefinitely',
    consentConfirmedAt: startedAt,
    chunkIds: ['lsn_chk_mgmt_1'],
    overview: 'Aligned on search latency and storage layout.',
    summary: 'Aligned on search latency and storage layout for Listen.',
    mainTopics: ['Search latency', 'Storage layout'],
    importantDiscussions: [],
    findings: [],
    decisions: [],
    actionItems: [],
    questions: [],
    bookmarks: [],
    annotations: [],
    pendingTasksCount: 0,
    failedTasksCount: 0,
    updatedAt: '2026-11-24T10:15:00.000Z',
    ...overrides,
  };
}

test('correctTranscriptPassage preserves rawText, sets userEdited, syncs chunk search index without touching audio', async () => {
  const sessionStore = new InMemoryListenSessionStore();
  const audioStore = new InMemoryListenAudioStore();

  const session = createFixtureSession();
  await sessionStore.saveSession(session);

  await audioStore.putSegmentAudio(
    {
      segId: 'lsn_seg_mgmt_1',
      sessionId: session.sessionId,
      index: 0,
      startMs: 0,
      endMs: 25_000,
      mimeType: 'audio/webm',
      byteLength: 4,
      checksum: 'chk1',
      storageKey: 'memory://seg1',
      transcriptionStatus: 'completed',
      retryCount: 0,
    },
    new Uint8Array([1, 2, 3, 4]),
    session.userId,
  );

  const passage: TranscriptPassage = {
    passageId: 'lsn_pas_mgmt_1',
    sessionId: session.sessionId,
    segmentId: 'lsn_seg_mgmt_1',
    startMs: 1_000,
    endMs: 8_000,
    speakerLabel: 'Speaker 1',
    text: 'We will deploy Zephyr search next Tuesday.',
    rawText: 'We will deploy Zephyr search next Tuesday.',
    userEdited: false,
    confidence: 'uncertain',
    createdAt: '2026-11-24T10:00:08.000Z',
  };
  await sessionStore.upsertPassages([passage]);

  const chunk: StoredContextualChunkRecord = {
    chunkId: 'lsn_chk_mgmt_1',
    sessionId: session.sessionId,
    index: 0,
    title: 'Search rollout discussion',
    startMs: 1_000,
    endMs: 8_000,
    passageIds: [passage.passageId],
    segmentIds: ['lsn_seg_mgmt_1'],
    transcript: '[00:01] Speaker 1: We will deploy Zephyr search next Tuesday. [uncertain]',
    status: 'completed',
    retryCount: 0,
  };
  await sessionStore.upsertChunks([chunk]);

  const corrected = await correctTranscriptPassage(
    sessionStore,
    session.sessionId,
    passage.passageId,
    'We will deploy Miruo Hybrid Search next Tuesday.',
    session.userId,
  );

  assert.ok(corrected);
  assert.equal(corrected.passage.userEdited, true);
  assert.equal(corrected.passage.text, 'We will deploy Miruo Hybrid Search next Tuesday.');
  assert.equal(corrected.passage.rawText, 'We will deploy Zephyr search next Tuesday.');
  assert.equal(corrected.passage.confidence, 'high');
  assert.equal(corrected.updatedChunks.length, 1);
  assert.match(corrected.updatedChunks[0].transcript, /Miruo Hybrid Search/);

  // Audio segment remains intact
  const storedBinary = await audioStore.getSegmentBinary('lsn_seg_mgmt_1');
  assert.ok(storedBinary);
  assert.deepEqual(Array.from(storedBinary.bytes), [1, 2, 3, 4]);

  // Search index now resolves against corrected terminology
  const searchAfter = searchListenMemory(
    {
      sessions: [corrected.session],
      chunks: await sessionStore.listChunks(session.sessionId),
      passages: await sessionStore.listPassages(session.sessionId),
    },
    'Hybrid Search',
  );
  assert.equal(searchAfter.hits.length, 1);
});

test('bookmarks, annotations, renaming, retention pruning, and complete deletion work end-to-end', async () => {
  const sessionStore = new InMemoryListenSessionStore();
  const audioStore = new InMemoryListenAudioStore();
  const session = createFixtureSession();
  await sessionStore.saveSession(session);

  await audioStore.putSegmentAudio(
    {
      segId: 'lsn_seg_mgmt_del',
      sessionId: session.sessionId,
      index: 0,
      startMs: 0,
      endMs: 15_000,
      mimeType: 'audio/webm',
      byteLength: 3,
      checksum: 'chk2',
      storageKey: 'memory://seg2',
      transcriptionStatus: 'completed',
      retryCount: 0,
    },
    new Uint8Array([7, 8, 9]),
    session.userId,
  );

  const renamed = await renameListenSession(
    sessionStore,
    session.sessionId,
    session.userId,
    'Q4 Architecture Alignment',
  );
  assert.equal(renamed?.title, 'Q4 Architecture Alignment');

  const bmRes = await addListenBookmark(sessionStore, session.sessionId, session.userId, {
    timestampMs: 42_000,
    label: 'Key indexing threshold',
  });
  assert.ok(bmRes);
  assert.equal(bmRes.session.bookmarks.length, 1);

  const annRes = await addListenAnnotation(sessionStore, session.sessionId, session.userId, {
    text: 'Follow up with infra team',
    timestampMs: 42_000,
  });
  assert.ok(annRes);
  assert.equal(annRes.session.annotations.length, 1);

  const editedAnn = await updateListenAnnotation(
    sessionStore,
    session.sessionId,
    session.userId,
    annRes.annotation.annotationId,
    'Follow up with infra team before Friday',
  );
  assert.equal(
    editedAnn?.annotations[0]?.text,
    'Follow up with infra team before Friday',
  );

  const removedBm = await removeListenBookmark(
    sessionStore,
    session.sessionId,
    session.userId,
    bmRes.bookmark.bookmarkId,
  );
  assert.equal(removedBm?.bookmarks.length, 0);

  const removedAnn = await deleteListenAnnotation(
    sessionStore,
    session.sessionId,
    session.userId,
    annRes.annotation.annotationId,
  );
  assert.equal(removedAnn?.annotations.length, 0);

  // Retention switch to transcript-only immediately deletes binary audio while preserving session
  const retentionUpdate = await updateListenRetentionPolicy(
    sessionStore,
    audioStore,
    session.sessionId,
    session.userId,
    'transcript_only_after_processing',
  );
  assert.ok(retentionUpdate);
  assert.equal(retentionUpdate.prunedAudioSegments, 1);
  assert.equal((await audioStore.listSessionSegments(session.sessionId)).length, 0);
  assert.ok(await sessionStore.getSession(session.sessionId, session.userId));

  // Snapshot contains session
  const snap = await loadListenTransportSnapshot(session.userId, sessionStore, session.sessionId);
  assert.equal(snap.sessions.length, 1);
  assert.equal(snap.pinnedSessionId, session.sessionId);

  // Complete deletion wipes everything
  const deleted = await deleteListenSessionCompletely(
    sessionStore,
    audioStore,
    session.sessionId,
    session.userId,
  );
  assert.equal(deleted, true);
  assert.equal(await sessionStore.getSession(session.sessionId, session.userId), null);
  assert.equal((await sessionStore.listPassages(session.sessionId)).length, 0);
  assert.equal((await sessionStore.listChunks(session.sessionId)).length, 0);
  assert.equal((await sessionStore.listPendingJobs(session.sessionId)).length, 0);
  assert.equal((await audioStore.listSessionSegments(session.sessionId)).length, 0);
});
