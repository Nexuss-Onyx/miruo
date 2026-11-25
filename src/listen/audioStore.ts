/**
 * MIRUO Listen — Phase 2 (L2) Segmented Audio Persistence Store
 * Stores original technical audio segments as binary payloads in IndexedDB
 * (`miruo_listen_db_v1` / `audio_segments`), never in localStorage or held whole in memory.
 */

import {
  LISTEN_TASK_STATUSES,
  type AudioSegmentRecord,
  type ListenTaskStatus,
} from './contracts.js';

export const LISTEN_DB_NAME = 'miruo_listen_db_v1' as const;
export const LISTEN_DB_VERSION = 1 as const;

export const LISTEN_OBJECT_STORES = {
  audioSegments: 'audio_segments',
  sessions: 'sessions',
  passages: 'passages',
  chunks: 'chunks',
  pendingJobs: 'pending_jobs',
} as const;

export interface StoredAudioSegmentEntry extends AudioSegmentRecord {
  userId: string;
  data: Uint8Array;
}

export interface SessionAudioStats {
  segmentCount: number;
  totalBytes: number;
  totalDurationMs: number;
}

export interface SegmentPlaybackHandle {
  url: string;
  revoke: () => void;
}

export interface ListenAudioStoreAdapter {
  putSegmentAudio(
    segment: AudioSegmentRecord,
    payload: Blob | Uint8Array,
    userId: string,
  ): Promise<AudioSegmentRecord>;
  getSegmentRecord(segId: string): Promise<AudioSegmentRecord | null>;
  getSegmentBinary(
    segId: string,
  ): Promise<{ record: AudioSegmentRecord; bytes: Uint8Array; mimeType: string } | null>;
  listSessionSegments(sessionId: string): Promise<AudioSegmentRecord[]>;
  updateSegmentTranscriptionStatus(
    segId: string,
    status: ListenTaskStatus,
    retryCount?: number,
  ): Promise<AudioSegmentRecord | null>;
  deleteSegmentAudio(segId: string): Promise<void>;
  deleteSessionAudio(sessionId: string): Promise<number>;
  getSessionAudioStats(sessionId: string): Promise<SessionAudioStats>;
  createSegmentPlaybackUrl(segId: string): Promise<SegmentPlaybackHandle | null>;
  revokeAllPlaybackUrls(): void;
}

// ---------------------------------------------------------------------------
// Shared Checksum & Binary Helpers
// ---------------------------------------------------------------------------

export function computeAudioChecksum(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a_${(hash >>> 0).toString(16).padStart(8, '0')}_${bytes.byteLength}`;
}

export async function coercePayloadToBytes(
  payload: Blob | Uint8Array,
): Promise<Uint8Array> {
  if (payload instanceof Uint8Array) {
    return new Uint8Array(payload);
  }
  if (typeof Blob !== 'undefined' && payload instanceof Blob) {
    const buffer = await payload.arrayBuffer();
    return new Uint8Array(buffer);
  }
  throw new Error('Unsupported audio payload type for Listen segment storage.');
}

function stripBinaryFields(entry: StoredAudioSegmentEntry): AudioSegmentRecord {
  return {
    segId: entry.segId,
    sessionId: entry.sessionId,
    index: entry.index,
    startMs: entry.startMs,
    endMs: entry.endMs,
    mimeType: entry.mimeType,
    byteLength: entry.byteLength,
    checksum: entry.checksum,
    storageKey: entry.storageKey,
    transcriptionStatus: entry.transcriptionStatus,
    retryCount: entry.retryCount,
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shared IndexedDB Opener (`miruo_listen_db_v1`)
// ---------------------------------------------------------------------------

export function openListenDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }

    const request = indexedDB.open(LISTEN_DB_NAME, LISTEN_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(LISTEN_OBJECT_STORES.audioSegments)) {
        const audioStore = db.createObjectStore(LISTEN_OBJECT_STORES.audioSegments, {
          keyPath: 'segId',
        });
        audioStore.createIndex('sessionId', 'sessionId', { unique: false });
        audioStore.createIndex('sessionId_index', ['sessionId', 'index'], { unique: false });
      }

      if (!db.objectStoreNames.contains(LISTEN_OBJECT_STORES.sessions)) {
        const sessionsStore = db.createObjectStore(LISTEN_OBJECT_STORES.sessions, {
          keyPath: 'sessionId',
        });
        sessionsStore.createIndex('userId', 'userId', { unique: false });
        sessionsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }

      if (!db.objectStoreNames.contains(LISTEN_OBJECT_STORES.passages)) {
        const passagesStore = db.createObjectStore(LISTEN_OBJECT_STORES.passages, {
          keyPath: 'passageId',
        });
        passagesStore.createIndex('sessionId', 'sessionId', { unique: false });
        passagesStore.createIndex('segmentId', 'segmentId', { unique: false });
      }

      if (!db.objectStoreNames.contains(LISTEN_OBJECT_STORES.chunks)) {
        const chunksStore = db.createObjectStore(LISTEN_OBJECT_STORES.chunks, {
          keyPath: 'chunkId',
        });
        chunksStore.createIndex('sessionId', 'sessionId', { unique: false });
        chunksStore.createIndex('sessionId_index', ['sessionId', 'index'], { unique: false });
      }

      if (!db.objectStoreNames.contains(LISTEN_OBJECT_STORES.pendingJobs)) {
        const jobsStore = db.createObjectStore(LISTEN_OBJECT_STORES.pendingJobs, {
          keyPath: 'jobId',
        });
        jobsStore.createIndex('sessionId', 'sessionId', { unique: false });
        jobsStore.createIndex('status', 'status', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error(`Failed to open ${LISTEN_DB_NAME}.`));
  });
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

// ---------------------------------------------------------------------------
// IndexedDB Implementation
// ---------------------------------------------------------------------------

export class IndexedDBListenAudioStore implements ListenAudioStoreAdapter {
  private readonly activeUrls = new Map<string, string>();
  private dbPromise: Promise<IDBDatabase> | null = null;

  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openListenDatabase();
    }
    return this.dbPromise;
  }

  public async putSegmentAudio(
    segment: AudioSegmentRecord,
    payload: Blob | Uint8Array,
    userId: string,
  ): Promise<AudioSegmentRecord> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) {
      throw new Error('Cannot store audio segment without a valid userId.');
    }
    const bytes = await coercePayloadToBytes(payload);
    const checksum = segment.checksum || computeAudioChecksum(bytes);
    const stored: StoredAudioSegmentEntry = {
      ...segment,
      userId: cleanUserId,
      byteLength: bytes.byteLength,
      checksum,
      storageKey: segment.storageKey || `${LISTEN_DB_NAME}/${LISTEN_OBJECT_STORES.audioSegments}/${segment.segId}`,
      createdAt: segment.createdAt ?? new Date().toISOString(),
      data: bytes,
    };

    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readwrite');
    tx.objectStore(LISTEN_OBJECT_STORES.audioSegments).put(stored);
    await waitForTransaction(tx);
    return stripBinaryFields(stored);
  }

  public async getSegmentRecord(segId: string): Promise<AudioSegmentRecord | null> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readonly');
    const entry = await idbRequestToPromise<StoredAudioSegmentEntry | undefined>(
      tx.objectStore(LISTEN_OBJECT_STORES.audioSegments).get(segId),
    );
    return entry ? stripBinaryFields(entry) : null;
  }

  public async getSegmentBinary(
    segId: string,
  ): Promise<{ record: AudioSegmentRecord; bytes: Uint8Array; mimeType: string } | null> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readonly');
    const entry = await idbRequestToPromise<StoredAudioSegmentEntry | undefined>(
      tx.objectStore(LISTEN_OBJECT_STORES.audioSegments).get(segId),
    );
    if (!entry) return null;
    const rawData = entry.data as unknown;
    let bytes: Uint8Array;
    if (rawData instanceof Uint8Array) {
      bytes = new Uint8Array(rawData);
    } else if (rawData instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawData);
    } else if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
      bytes = new Uint8Array(await rawData.arrayBuffer());
    } else {
      bytes = new Uint8Array(0);
    }
    return {
      record: stripBinaryFields(entry),
      bytes,
      mimeType: entry.mimeType || 'audio/webm',
    };
  }

  public async listSessionSegments(sessionId: string): Promise<AudioSegmentRecord[]> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readonly');
    const index = tx.objectStore(LISTEN_OBJECT_STORES.audioSegments).index('sessionId');
    const entries = await idbRequestToPromise<StoredAudioSegmentEntry[]>(index.getAll(sessionId));
    return entries
      .map(stripBinaryFields)
      .sort((a, b) => a.index - b.index || a.startMs - b.startMs);
  }

  public async updateSegmentTranscriptionStatus(
    segId: string,
    status: ListenTaskStatus,
    retryCount?: number,
  ): Promise<AudioSegmentRecord | null> {
    if (!LISTEN_TASK_STATUSES.includes(status)) {
      throw new Error(`Invalid task status "${status}".`);
    }
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readwrite');
    const store = tx.objectStore(LISTEN_OBJECT_STORES.audioSegments);
    const entry = await idbRequestToPromise<StoredAudioSegmentEntry | undefined>(store.get(segId));
    if (!entry) {
      await waitForTransaction(tx);
      return null;
    }
    const updated: StoredAudioSegmentEntry = {
      ...entry,
      transcriptionStatus: status,
      retryCount: typeof retryCount === 'number' ? retryCount : entry.retryCount,
    };
    store.put(updated);
    await waitForTransaction(tx);
    return stripBinaryFields(updated);
  }

  public async deleteSegmentAudio(segId: string): Promise<void> {
    this.revokeUrlForSegment(segId);
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readwrite');
    tx.objectStore(LISTEN_OBJECT_STORES.audioSegments).delete(segId);
    await waitForTransaction(tx);
  }

  public async deleteSessionAudio(sessionId: string): Promise<number> {
    const db = await this.getDb();
    const tx = db.transaction(LISTEN_OBJECT_STORES.audioSegments, 'readwrite');
    const store = tx.objectStore(LISTEN_OBJECT_STORES.audioSegments);
    const index = store.index('sessionId');
    const keys = await idbRequestToPromise<IDBValidKey[]>(index.getAllKeys(sessionId));
    for (const key of keys) {
      if (typeof key === 'string') {
        this.revokeUrlForSegment(key);
      }
      store.delete(key);
    }
    await waitForTransaction(tx);
    return keys.length;
  }

  public async getSessionAudioStats(sessionId: string): Promise<SessionAudioStats> {
    const segments = await this.listSessionSegments(sessionId);
    let totalBytes = 0;
    let totalDurationMs = 0;
    for (const seg of segments) {
      totalBytes += Math.max(0, seg.byteLength);
      totalDurationMs += Math.max(0, seg.endMs - seg.startMs);
    }
    return {
      segmentCount: segments.length,
      totalBytes,
      totalDurationMs,
    };
  }

  public async createSegmentPlaybackUrl(segId: string): Promise<SegmentPlaybackHandle | null> {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    const binary = await this.getSegmentBinary(segId);
    if (!binary) return null;

    this.revokeUrlForSegment(segId);
    const copy = new Uint8Array(binary.bytes.byteLength);
    copy.set(binary.bytes);
    const blob = new Blob([copy.buffer], { type: binary.mimeType || 'audio/webm' });
    const url = URL.createObjectURL(blob);
    this.activeUrls.set(segId, url);

    return {
      url,
      revoke: () => {
        if (this.activeUrls.get(segId) === url) {
          this.activeUrls.delete(segId);
        }
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      },
    };
  }

  public revokeAllPlaybackUrls(): void {
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
      this.activeUrls.clear();
      return;
    }
    for (const url of this.activeUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
    this.activeUrls.clear();
  }

  private revokeUrlForSegment(segId: string): void {
    const existing = this.activeUrls.get(segId);
    if (!existing) return;
    this.activeUrls.delete(segId);
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(existing);
      } catch {
        // Ignore revoke errors
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic In-Memory Implementation (Node Unit Tests / Headless Safe)
// ---------------------------------------------------------------------------

export class InMemoryListenAudioStore implements ListenAudioStoreAdapter {
  private readonly entries = new Map<string, StoredAudioSegmentEntry>();
  private readonly activeUrls = new Map<string, string>();
  private urlCounter = 0;

  public async putSegmentAudio(
    segment: AudioSegmentRecord,
    payload: Blob | Uint8Array,
    userId: string,
  ): Promise<AudioSegmentRecord> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) {
      throw new Error('Cannot store audio segment without a valid userId.');
    }
    const bytes = await coercePayloadToBytes(payload);
    const checksum = segment.checksum || computeAudioChecksum(bytes);
    const entry: StoredAudioSegmentEntry = {
      ...segment,
      userId: cleanUserId,
      byteLength: bytes.byteLength,
      checksum,
      storageKey: segment.storageKey || `memory://${LISTEN_OBJECT_STORES.audioSegments}/${segment.segId}`,
      createdAt: segment.createdAt ?? new Date().toISOString(),
      data: bytes,
    };
    this.entries.set(segment.segId, entry);
    return stripBinaryFields(entry);
  }

  public async getSegmentRecord(segId: string): Promise<AudioSegmentRecord | null> {
    const entry = this.entries.get(segId);
    return entry ? stripBinaryFields(entry) : null;
  }

  public async getSegmentBinary(
    segId: string,
  ): Promise<{ record: AudioSegmentRecord; bytes: Uint8Array; mimeType: string } | null> {
    const entry = this.entries.get(segId);
    if (!entry) return null;
    return {
      record: stripBinaryFields(entry),
      bytes: new Uint8Array(entry.data),
      mimeType: entry.mimeType || 'audio/webm',
    };
  }

  public async listSessionSegments(sessionId: string): Promise<AudioSegmentRecord[]> {
    return Array.from(this.entries.values())
      .filter((entry) => entry.sessionId === sessionId)
      .map(stripBinaryFields)
      .sort((a, b) => a.index - b.index || a.startMs - b.startMs);
  }

  public async updateSegmentTranscriptionStatus(
    segId: string,
    status: ListenTaskStatus,
    retryCount?: number,
  ): Promise<AudioSegmentRecord | null> {
    const existing = this.entries.get(segId);
    if (!existing) return null;
    const updated: StoredAudioSegmentEntry = {
      ...existing,
      transcriptionStatus: status,
      retryCount: typeof retryCount === 'number' ? retryCount : existing.retryCount,
    };
    this.entries.set(segId, updated);
    return stripBinaryFields(updated);
  }

  public async deleteSegmentAudio(segId: string): Promise<void> {
    this.activeUrls.delete(segId);
    this.entries.delete(segId);
  }

  public async deleteSessionAudio(sessionId: string): Promise<number> {
    let deleted = 0;
    for (const [segId, entry] of this.entries.entries()) {
      if (entry.sessionId === sessionId) {
        this.entries.delete(segId);
        this.activeUrls.delete(segId);
        deleted++;
      }
    }
    return deleted;
  }

  public async getSessionAudioStats(sessionId: string): Promise<SessionAudioStats> {
    const segments = await this.listSessionSegments(sessionId);
    let totalBytes = 0;
    let totalDurationMs = 0;
    for (const seg of segments) {
      totalBytes += Math.max(0, seg.byteLength);
      totalDurationMs += Math.max(0, seg.endMs - seg.startMs);
    }
    return {
      segmentCount: segments.length,
      totalBytes,
      totalDurationMs,
    };
  }

  public async createSegmentPlaybackUrl(segId: string): Promise<SegmentPlaybackHandle | null> {
    const entry = this.entries.get(segId);
    if (!entry) return null;
    this.urlCounter += 1;
    const url = `blob:miruo-listen-memory/${segId}/${this.urlCounter}`;
    this.activeUrls.set(segId, url);
    return {
      url,
      revoke: () => {
        if (this.activeUrls.get(segId) === url) {
          this.activeUrls.delete(segId);
        }
      },
    };
  }

  public revokeAllPlaybackUrls(): void {
    this.activeUrls.clear();
  }

  public getActiveUrlCount(): number {
    return this.activeUrls.size;
  }
}
