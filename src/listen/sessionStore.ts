/**
 * MIRUO Listen — Phase 2 (L2) IndexedDB Session, Passage, Chunk & Recovery Store
 * Manages structured session metadata, chronological transcript passages, contextual chunks,
 * idempotent pending jobs, user-scoped access, retention enforcement, and crash recovery.
 */

import {
  LISTEN_OBJECT_STORES,
  openListenDatabase,
  type ListenAudioStoreAdapter,
} from './audioStore.js';
import {
  createListenDeterministicId,
  deriveListenSessionStatus,
  type ContextualChunk,
  type ListenAudioRetentionPolicy,
  type ListenProcessingStatus,
  type ListenSession,
  type ListenTaskStatus,
  type StructuredChunkMemory,
  type TranscriptPassage,
} from './contracts.js';

export type ListenPendingJobKind =
  | 'transcribe_segment'
  | 'segment_context'
  | 'structure_chunk'
  | 'synthesize_session';

export interface ListenPendingJob {
  jobId: string;
  sessionId: string;
  userId: string;
  kind: ListenPendingJobKind;
  targetId: string;
  status: ListenTaskStatus;
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredContextualChunkRecord extends ContextualChunk {
  structured?: StructuredChunkMemory;
}

export interface ListenSessionStoreAdapter {
  saveSession(session: ListenSession): Promise<void>;
  getSession(sessionId: string, userId?: string): Promise<ListenSession | null>;
  listSessions(userId: string): Promise<ListenSession[]>;
  upsertPassages(passages: readonly TranscriptPassage[]): Promise<void>;
  listPassages(sessionId: string): Promise<TranscriptPassage[]>;
  upsertChunks(chunks: readonly StoredContextualChunkRecord[]): Promise<void>;
  listChunks(sessionId: string): Promise<StoredContextualChunkRecord[]>;
  upsertPendingJob(job: ListenPendingJob): Promise<void>;
  listPendingJobs(sessionId: string): Promise<ListenPendingJob[]>;
  deleteDerivedData(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
}

const DAY_MS = 86_400_000;

export const RETENTION_WINDOW_MS: Record<ListenAudioRetentionPolicy, number | null> = {
  retain_indefinitely: null,
  retain_90_days: 90 * DAY_MS,
  retain_30_days: 30 * DAY_MS,
  transcript_only_after_processing: 0,
};

export function isAudioRetentionExpired(
  session: Pick<ListenSession, 'audioRetentionPolicy' | 'endedAt' | 'startedAt' | 'status'>,
  nowMs: number = Date.now(),
): boolean {
  const windowMs = RETENTION_WINDOW_MS[session.audioRetentionPolicy];
  if (windowMs === null) {
    return false;
  }
  if (session.audioRetentionPolicy === 'transcript_only_after_processing') {
    return session.status === 'ready';
  }
  const anchorIso = session.endedAt ?? session.startedAt;
  const anchorMs = Date.parse(anchorIso);
  if (!Number.isFinite(anchorMs)) {
    return false;
  }
  return nowMs - anchorMs >= windowMs;
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function waitTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// IndexedDB Session Store Implementation
// ---------------------------------------------------------------------------

export class IndexedDBListenSessionStore implements ListenSessionStoreAdapter {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openListenDatabase();
    }
    return this.dbPromise;
  }

  public async saveSession(session: ListenSession): Promise<void> {
    if (!session.userId.trim()) {
      throw new Error('ListenSession must specify a non-empty userId.');
    }
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.sessions, 'readwrite');
    tx.objectStore(LISTEN_OBJECT_STORES.sessions).put(cloneJson(session));
    await waitTx(tx);
  }

  public async getSession(sessionId: string, userId?: string): Promise<ListenSession | null> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.sessions, 'readonly');
    const record = await idbReq<ListenSession | undefined>(
      tx.objectStore(LISTEN_OBJECT_STORES.sessions).get(sessionId),
    );
    if (!record) return null;
    if (userId && record.userId !== userId) return null;
    return cloneJson(record);
  }

  public async listSessions(userId: string): Promise<ListenSession[]> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.sessions, 'readonly');
    const idx = tx.objectStore(LISTEN_OBJECT_STORES.sessions).index('userId');
    const items = await idbReq<ListenSession[]>(idx.getAll(cleanUserId));
    return items
      .map((item) => cloneJson(item))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  public async upsertPassages(passages: readonly TranscriptPassage[]): Promise<void> {
    if (passages.length === 0) return;
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.passages, 'readwrite');
    const store = tx.objectStore(LISTEN_OBJECT_STORES.passages);
    for (const passage of passages) {
      store.put(cloneJson(passage));
    }
    await waitTx(tx);
  }

  public async listPassages(sessionId: string): Promise<TranscriptPassage[]> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.passages, 'readonly');
    const idx = tx.objectStore(LISTEN_OBJECT_STORES.passages).index('sessionId');
    const items = await idbReq<TranscriptPassage[]>(idx.getAll(sessionId));
    return items
      .map((item) => cloneJson(item))
      .sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));
  }

  public async upsertChunks(chunks: readonly StoredContextualChunkRecord[]): Promise<void> {
    if (chunks.length === 0) return;
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.chunks, 'readwrite');
    const store = tx.objectStore(LISTEN_OBJECT_STORES.chunks);
    for (const chunk of chunks) {
      store.put(cloneJson(chunk));
    }
    await waitTx(tx);
  }

  public async listChunks(sessionId: string): Promise<StoredContextualChunkRecord[]> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.chunks, 'readonly');
    const idx = tx.objectStore(LISTEN_OBJECT_STORES.chunks).index('sessionId');
    const items = await idbReq<StoredContextualChunkRecord[]>(idx.getAll(sessionId));
    return items
      .map((item) => cloneJson(item))
      .sort((a, b) => a.index - b.index || a.startMs - b.startMs);
  }

  public async upsertPendingJob(job: ListenPendingJob): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.pendingJobs, 'readwrite');
    tx.objectStore(LISTEN_OBJECT_STORES.pendingJobs).put(cloneJson(job));
    await waitTx(tx);
  }

  public async listPendingJobs(sessionId: string): Promise<ListenPendingJob[]> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.pendingJobs, 'readonly');
    const idx = tx.objectStore(LISTEN_OBJECT_STORES.pendingJobs).index('sessionId');
    const items = await idbReq<ListenPendingJob[]>(idx.getAll(sessionId));
    return items
      .map((item) => cloneJson(item))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async deleteDerivedData(sessionId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(
      [LISTEN_OBJECT_STORES.chunks, LISTEN_OBJECT_STORES.pendingJobs],
      'readwrite',
    );
    for (const storeName of [LISTEN_OBJECT_STORES.chunks, LISTEN_OBJECT_STORES.pendingJobs]) {
      const store = tx.objectStore(storeName);
      const keys = await idbReq<IDBValidKey[]>(store.index('sessionId').getAllKeys(sessionId));
      for (const key of keys) {
        store.delete(key);
      }
    }
    await waitTx(tx);
  }

  public async deleteSession(sessionId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(
      [
        LISTEN_OBJECT_STORES.sessions,
        LISTEN_OBJECT_STORES.passages,
        LISTEN_OBJECT_STORES.chunks,
        LISTEN_OBJECT_STORES.pendingJobs,
      ],
      'readwrite',
    );
    tx.objectStore(LISTEN_OBJECT_STORES.sessions).delete(sessionId);
    for (const storeName of [
      LISTEN_OBJECT_STORES.passages,
      LISTEN_OBJECT_STORES.chunks,
      LISTEN_OBJECT_STORES.pendingJobs,
    ]) {
      const store = tx.objectStore(storeName);
      const keys = await idbReq<IDBValidKey[]>(store.index('sessionId').getAllKeys(sessionId));
      for (const key of keys) {
        store.delete(key);
      }
    }
    await waitTx(tx);
  }
}

// ---------------------------------------------------------------------------
// In-Memory Session Store Implementation (Unit Tests & Headless Fallback)
// ---------------------------------------------------------------------------

export class InMemoryListenSessionStore implements ListenSessionStoreAdapter {
  private readonly sessions = new Map<string, ListenSession>();
  private readonly passages = new Map<string, TranscriptPassage>();
  private readonly chunks = new Map<string, StoredContextualChunkRecord>();
  private readonly jobs = new Map<string, ListenPendingJob>();

  public async saveSession(session: ListenSession): Promise<void> {
    if (!session.userId.trim()) {
      throw new Error('ListenSession must specify a non-empty userId.');
    }
    this.sessions.set(session.sessionId, cloneJson(session));
  }

  public async getSession(sessionId: string, userId?: string): Promise<ListenSession | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (userId && session.userId !== userId) return null;
    return cloneJson(session);
  }

  public async listSessions(userId: string): Promise<ListenSession[]> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    return Array.from(this.sessions.values())
      .filter((s) => s.userId === cleanUserId)
      .map((s) => cloneJson(s))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  public async upsertPassages(passages: readonly TranscriptPassage[]): Promise<void> {
    for (const passage of passages) {
      this.passages.set(passage.passageId, cloneJson(passage));
    }
  }

  public async listPassages(sessionId: string): Promise<TranscriptPassage[]> {
    return Array.from(this.passages.values())
      .filter((p) => p.sessionId === sessionId)
      .map((p) => cloneJson(p))
      .sort((a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt));
  }

  public async upsertChunks(chunks: readonly StoredContextualChunkRecord[]): Promise<void> {
    for (const chunk of chunks) {
      this.chunks.set(chunk.chunkId, cloneJson(chunk));
    }
  }

  public async listChunks(sessionId: string): Promise<StoredContextualChunkRecord[]> {
    return Array.from(this.chunks.values())
      .filter((c) => c.sessionId === sessionId)
      .map((c) => cloneJson(c))
      .sort((a, b) => a.index - b.index || a.startMs - b.startMs);
  }

  public async upsertPendingJob(job: ListenPendingJob): Promise<void> {
    this.jobs.set(job.jobId, cloneJson(job));
  }

  public async listPendingJobs(sessionId: string): Promise<ListenPendingJob[]> {
    return Array.from(this.jobs.values())
      .filter((j) => j.sessionId === sessionId)
      .map((j) => cloneJson(j))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async deleteDerivedData(sessionId: string): Promise<void> {
    for (const [id, chunk] of this.chunks.entries()) {
      if (chunk.sessionId === sessionId) this.chunks.delete(id);
    }
    for (const [id, job] of this.jobs.entries()) {
      if (job.sessionId === sessionId) this.jobs.delete(id);
    }
  }

  public async deleteSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    for (const [id, passage] of this.passages.entries()) {
      if (passage.sessionId === sessionId) this.passages.delete(id);
    }
    await this.deleteDerivedData(sessionId);
  }
}

// ---------------------------------------------------------------------------
// Cascading Deletion, Retention Enforcement & Crash Recovery Orchestration
// ---------------------------------------------------------------------------

/**
 * Cascading deletion removing session metadata, passages, chunks, pending jobs,
 * and every binary audio segment belonging to `sessionId`.
 */
export async function deleteSessionAndAudio(
  sessionId: string,
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
): Promise<boolean> {
  const existing = await sessionStore.getSession(sessionId, userId);
  if (!existing) {
    return false;
  }
  await audioStore.deleteSessionAudio(sessionId);
  await sessionStore.deleteSession(sessionId);
  return true;
}

/**
 * Deletes only derived structuring artifacts (chunks + jobs) while preserving
 * original audio segments and transcript passages untouched.
 */
export async function resetDerivedChunksPreservingAudio(
  sessionId: string,
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
): Promise<ListenSession | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;

  await sessionStore.deleteDerivedData(sessionId);
  const segments = await audioStore.listSessionSegments(sessionId);
  const pendingTranscription = segments.filter(
    (s) => s.transcriptionStatus === 'pending' || s.transcriptionStatus === 'running',
  ).length;
  const failedTranscription = segments.filter((s) => s.transcriptionStatus === 'failed').length;

  const nextStatus: ListenProcessingStatus = deriveListenSessionStatus({
    isRecording: false,
    pendingTranscriptionCount: pendingTranscription,
    failedTranscriptionCount: failedTranscription,
    pendingChunkCount: 0,
    failedChunkCount: 0,
    hasCompletedSynthesis: false,
  });

  const updated: ListenSession = {
    ...session,
    chunkIds: [],
    overview: '',
    summary: '',
    mainTopics: [],
    importantDiscussions: [],
    findings: [],
    decisions: [],
    actionItems: [],
    questions: [],
    status: nextStatus,
    pendingTasksCount: pendingTranscription,
    failedTasksCount: failedTranscription,
    updatedAt: new Date().toISOString(),
  };

  await sessionStore.saveSession(updated);
  return updated;
}

/**
 * Recovers sessions left in `'recording'` state after an unexpected crash or tab close.
 * Reconciles persisted audio segments cleanly without duplicating segments or jobs,
 * marks the session `'partial'` (never `'ready'`), and queues transcription backfill jobs
 * for any segment not yet transcribed.
 */
export async function recoverInterruptedSessions(
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
  nowIso: string = new Date().toISOString(),
): Promise<ListenSession[]> {
  const sessions = await sessionStore.listSessions(userId);
  const recovered: ListenSession[] = [];

  for (const session of sessions) {
    if (session.status !== 'recording') {
      continue;
    }

    const segments = await audioStore.listSessionSegments(session.sessionId);
    const existingJobs = await sessionStore.listPendingJobs(session.sessionId);
    const chunks = await sessionStore.listChunks(session.sessionId);
    const jobsByKey = new Map<string, ListenPendingJob>(
      existingJobs.map((job) => [`${job.kind}:${job.targetId}`, job]),
    );

    let pendingTasksCount = 0;
    let failedTasksCount = 0;
    let reconciledDurationMs = session.activeDurationMs;

    if (segments.length > 0) {
      const maxSegmentEndMs = segments.reduce((max, seg) => Math.max(max, seg.endMs), 0);
      if (maxSegmentEndMs > reconciledDurationMs) {
        reconciledDurationMs = maxSegmentEndMs;
      }
    }

    for (const seg of segments) {
      if (seg.transcriptionStatus === 'completed') continue;
      if (seg.transcriptionStatus === 'failed') {
        failedTasksCount += 1;
      } else {
        pendingTasksCount += 1;
      }

      const jobKey = `transcribe_segment:${seg.segId}`;
      if (!jobsByKey.has(jobKey)) {
        const jobId = createListenDeterministicId(
          'segment',
          `job:${session.sessionId}:${seg.segId}`,
        );
        const newJob: ListenPendingJob = {
          jobId,
          sessionId: session.sessionId,
          userId: session.userId,
          kind: 'transcribe_segment',
          targetId: seg.segId,
          status: seg.transcriptionStatus === 'failed' ? 'failed' : 'pending',
          attempts: seg.retryCount,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await sessionStore.upsertPendingJob(newJob);
        jobsByKey.set(jobKey, newJob);
      }
    }

    for (const chunk of chunks) {
      if (chunk.status === 'pending' || chunk.status === 'running') {
        pendingTasksCount += 1;
      } else if (chunk.status === 'failed') {
        failedTasksCount += 1;
      }
    }

    const updatedSession: ListenSession = {
      ...session,
      status: 'partial',
      endedAt: session.endedAt ?? nowIso,
      activeDurationMs: reconciledDurationMs,
      pendingTasksCount,
      failedTasksCount,
      updatedAt: nowIso,
    };

    await sessionStore.saveSession(updatedSession);
    recovered.push(updatedSession);
  }

  return recovered;
}

export async function enforceAudioRetentionPolicies(
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
  nowMs: number = Date.now(),
): Promise<{ prunedSessionIds: string[]; freedBytes: number }> {
  const sessions = await sessionStore.listSessions(userId);
  const prunedSessionIds: string[] = [];
  let freedBytes = 0;

  for (const session of sessions) {
    if (!isAudioRetentionExpired(session, nowMs)) {
      continue;
    }
    const stats = await audioStore.getSessionAudioStats(session.sessionId);
    if (stats.segmentCount === 0) {
      continue;
    }
    await audioStore.deleteSessionAudio(session.sessionId);
    prunedSessionIds.push(session.sessionId);
    freedBytes += stats.totalBytes;
  }

  return { prunedSessionIds, freedBytes };
}
