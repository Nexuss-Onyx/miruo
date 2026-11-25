/**
 * MIRUO Listen — Phase 6 (L6.4) User Editing, Bookmarks, Annotations, Retention & Deletion
 * Browser-safe module (zero Node fs/path imports) enforcing:
 *   - Auditable transcript correction preserving immutable `rawText` (`userEdited: true`)
 *   - Automatic derived chunk transcript sync for hybrid search without altering audio
 *   - Bookmarking moments & personal annotations attached to sessions/chunks/timestamps
 *   - Per-session retention policy governance & complete deletion across metadata and IndexedDB binary audio
 */

import { type ListenAudioStoreAdapter } from './audioStore.js';
import { formatChunkTranscript, formatTimestampMmSs } from './chunker.js';
import {
  buildCompactListenTransportSnapshot,
  createEmptyListenTransportSnapshot,
  type ListenMemoryTransportSnapshot,
} from './contextAdapter.js';
import {
  createListenId,
  type ListenAnnotation,
  type ListenAudioRetentionPolicy,
  type ListenBookmark,
  type ListenSession,
  type TranscriptPassage,
} from './contracts.js';
import {
  deleteSessionAndAudio,
  enforceAudioRetentionPolicies,
  type ListenSessionStoreAdapter,
  type StoredContextualChunkRecord,
} from './sessionStore.js';

export interface ListenUserLibraryData {
  sessions: ListenSession[];
  chunksBySession: Record<string, StoredContextualChunkRecord[]>;
  passagesBySession: Record<string, TranscriptPassage[]>;
}

/**
 * Loads all Listen sessions, contextual chunks, and transcript passages for a user.
 */
export async function loadListenUserLibrary(
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
): Promise<ListenUserLibraryData> {
  const cleanUserId = userId.trim();
  if (!cleanUserId) {
    return { sessions: [], chunksBySession: {}, passagesBySession: {} };
  }
  const sessions = await sessionStore.listSessions(cleanUserId);
  const chunksBySession: Record<string, StoredContextualChunkRecord[]> = {};
  const passagesBySession: Record<string, TranscriptPassage[]> = {};

  await Promise.all(
    sessions.map(async (session) => {
      const [chunks, passages] = await Promise.all([
        sessionStore.listChunks(session.sessionId),
        sessionStore.listPassages(session.sessionId),
      ]);
      chunksBySession[session.sessionId] = chunks;
      passagesBySession[session.sessionId] = passages;
    }),
  );

  return { sessions, chunksBySession, passagesBySession };
}

/**
 * Builds a compact ListenMemoryTransportSnapshot ready for `/api/chat` and `/live` WS requests.
 */
export async function loadListenTransportSnapshot(
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  pinnedSessionId: string | null = null,
  maxBytes = 420_000,
): Promise<ListenMemoryTransportSnapshot> {
  const cleanUserId = userId.trim();
  if (!cleanUserId) {
    return createEmptyListenTransportSnapshot();
  }
  const library = await loadListenUserLibrary(cleanUserId, sessionStore);
  const allChunks = Object.values(library.chunksBySession).flat();
  const allPassages = Object.values(library.passagesBySession).flat();

  return buildCompactListenTransportSnapshot(
    {
      schemaVersion: 1,
      userId: cleanUserId,
      updatedAt: new Date().toISOString(),
      pinnedSessionId,
      sessions: library.sessions,
      chunks: allChunks,
      passages: allPassages,
    },
    maxBytes,
  );
}

/**
 * Renames a Listen session title while preserving provenance and timestamps.
 */
export async function renameListenSession(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  newTitle: string,
): Promise<ListenSession | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;
  const cleaned = newTitle.trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    throw new Error('Session title cannot be empty.');
  }
  const updated: ListenSession = {
    ...session,
    title: cleaned.slice(0, 140),
    updatedAt: new Date().toISOString(),
  };
  await sessionStore.saveSession(updated);
  return updated;
}

/**
 * Adds a timestamped bookmark moment to a Listen session.
 */
export async function addListenBookmark(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  input: {
    timestampMs: number;
    label: string;
    passageId?: string;
  },
): Promise<{ session: ListenSession; bookmark: ListenBookmark } | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;

  const timestampMs = Math.max(0, Math.round(input.timestampMs));
  const cleanLabel = input.label.trim().replace(/\s+/g, ' ');
  const nowIso = new Date().toISOString();

  const bookmark: ListenBookmark = {
    bookmarkId: createListenId('bookmark'),
    sessionId,
    timestampMs,
    label: cleanLabel || `Moment at ${formatTimestampMmSs(timestampMs)}`,
    ...(input.passageId?.trim() ? { passageId: input.passageId.trim() } : {}),
    createdAt: nowIso,
  };

  const nextBookmarks = [...session.bookmarks, bookmark].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.createdAt.localeCompare(b.createdAt),
  );

  const updated: ListenSession = {
    ...session,
    bookmarks: nextBookmarks,
    updatedAt: nowIso,
  };
  await sessionStore.saveSession(updated);
  return { session: updated, bookmark };
}

/**
 * Removes an existing bookmark from a Listen session.
 */
export async function removeListenBookmark(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  bookmarkId: string,
): Promise<ListenSession | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;
  const nextBookmarks = session.bookmarks.filter((bm) => bm.bookmarkId !== bookmarkId);
  if (nextBookmarks.length === session.bookmarks.length) {
    return session;
  }
  const updated: ListenSession = {
    ...session,
    bookmarks: nextBookmarks,
    updatedAt: new Date().toISOString(),
  };
  await sessionStore.saveSession(updated);
  return updated;
}

/**
 * Attaches a personal user annotation to a Listen session, chunk, passage, or timestamp.
 */
export async function addListenAnnotation(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  input: {
    text: string;
    chunkId?: string;
    passageId?: string;
    timestampMs?: number;
  },
): Promise<{ session: ListenSession; annotation: ListenAnnotation } | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;

  const cleanText = input.text.trim();
  if (!cleanText) {
    throw new Error('Annotation note cannot be empty.');
  }
  const nowIso = new Date().toISOString();
  const annotation: ListenAnnotation = {
    annotationId: createListenId('annotation'),
    sessionId,
    ...(input.chunkId?.trim() ? { chunkId: input.chunkId.trim() } : {}),
    ...(input.passageId?.trim() ? { passageId: input.passageId.trim() } : {}),
    ...(typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
      ? { timestampMs: Math.max(0, Math.round(input.timestampMs)) }
      : {}),
    text: cleanText,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const updated: ListenSession = {
    ...session,
    annotations: [...session.annotations, annotation],
    updatedAt: nowIso,
  };
  await sessionStore.saveSession(updated);
  return { session: updated, annotation };
}

/**
 * Edits an existing annotation note.
 */
export async function updateListenAnnotation(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  annotationId: string,
  newText: string,
): Promise<ListenSession | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;
  const cleanText = newText.trim();
  if (!cleanText) {
    throw new Error('Annotation note cannot be empty.');
  }
  const nowIso = new Date().toISOString();
  let modified = false;
  const nextAnnotations = session.annotations.map((ann) => {
    if (ann.annotationId !== annotationId) return ann;
    modified = true;
    return {
      ...ann,
      text: cleanText,
      updatedAt: nowIso,
    };
  });
  if (!modified) return session;
  const updated: ListenSession = {
    ...session,
    annotations: nextAnnotations,
    updatedAt: nowIso,
  };
  await sessionStore.saveSession(updated);
  return updated;
}

/**
 * Deletes an annotation from a Listen session.
 */
export async function deleteListenAnnotation(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  userId: string,
  annotationId: string,
): Promise<ListenSession | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;
  const nextAnnotations = session.annotations.filter((ann) => ann.annotationId !== annotationId);
  if (nextAnnotations.length === session.annotations.length) {
    return session;
  }
  const updated: ListenSession = {
    ...session,
    annotations: nextAnnotations,
    updatedAt: new Date().toISOString(),
  };
  await sessionStore.saveSession(updated);
  return updated;
}

/**
 * Corrects a `TranscriptPassage`'s user-facing `text` while preserving immutable `rawText`,
 * marking `userEdited: true`, and updating linked `ContextualChunk.transcript` derived text
 * for hybrid search without altering original binary audio segments.
 */
export async function correctTranscriptPassage(
  sessionStore: ListenSessionStoreAdapter,
  sessionId: string,
  passageId: string,
  correctedText: string,
  userId: string,
): Promise<{
  session: ListenSession;
  passage: TranscriptPassage;
  updatedChunks: StoredContextualChunkRecord[];
} | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;

  const cleanCorrected = correctedText.trim();
  if (!cleanCorrected) {
    throw new Error('Corrected transcript passage text cannot be empty.');
  }

  const passages = await sessionStore.listPassages(sessionId);
  const targetIndex = passages.findIndex((p) => p.passageId === passageId);
  if (targetIndex === -1) return null;

  const original = passages[targetIndex];
  const updatedPassage: TranscriptPassage = {
    ...original,
    text: cleanCorrected,
    rawText: original.rawText || original.text,
    userEdited: true,
    confidence: original.confidence === 'uncertain' ? 'high' : original.confidence,
  };

  await sessionStore.upsertPassages([updatedPassage]);

  const nextPassages = passages.map((p) => (p.passageId === passageId ? updatedPassage : p));
  const passageMap = new Map(nextPassages.map((p) => [p.passageId, p]));

  const chunks = await sessionStore.listChunks(sessionId);
  const updatedChunks: StoredContextualChunkRecord[] = [];
  for (const chunk of chunks) {
    const referencesPassage =
      chunk.passageIds.includes(passageId) ||
      Boolean(chunk.overlapPassageIds?.includes(passageId));
    if (!referencesPassage) continue;

    const chunkPassages = chunk.passageIds
      .map((id) => passageMap.get(id))
      .filter((p): p is TranscriptPassage => Boolean(p));
    const overlapPassages = (chunk.overlapPassageIds ?? [])
      .map((id) => passageMap.get(id))
      .filter((p): p is TranscriptPassage => Boolean(p));

    const refreshedChunk: StoredContextualChunkRecord = {
      ...chunk,
      transcript: formatChunkTranscript(chunkPassages, overlapPassages),
    };
    updatedChunks.push(refreshedChunk);
  }

  if (updatedChunks.length > 0) {
    await sessionStore.upsertChunks(updatedChunks);
  }

  const updatedSession: ListenSession = {
    ...session,
    updatedAt: new Date().toISOString(),
  };
  await sessionStore.saveSession(updatedSession);

  return {
    session: updatedSession,
    passage: updatedPassage,
    updatedChunks,
  };
}

/**
 * Updates audio retention policy for a session and enforces immediate pruning if set
 * to `'transcript_only_after_processing'` on an ended session.
 */
export async function updateListenRetentionPolicy(
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
  sessionId: string,
  userId: string,
  policy: ListenAudioRetentionPolicy,
): Promise<{ session: ListenSession; prunedAudioSegments: number } | null> {
  const session = await sessionStore.getSession(sessionId, userId);
  if (!session) return null;

  const nowIso = new Date().toISOString();
  const updated: ListenSession = {
    ...session,
    audioRetentionPolicy: policy,
    updatedAt: nowIso,
  };
  await sessionStore.saveSession(updated);

  let prunedAudioSegments = 0;
  if (policy === 'transcript_only_after_processing' && updated.status !== 'recording') {
    prunedAudioSegments = await audioStore.deleteSessionAudio(sessionId);
  }

  return { session: updated, prunedAudioSegments };
}

/**
 * Runs retention expiry sweep for a user across all stored sessions.
 */
export async function enforceExpiredAudioRetention(
  userId: string,
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
  nowMs: number = Date.now(),
): Promise<{ prunedSessionIds: string[]; freedBytes: number }> {
  return enforceAudioRetentionPolicies(userId, sessionStore, audioStore, nowMs);
}

/**
 * Permanently deletes a Listen session, its transcript passages, contextual chunks,
 * pending jobs, and all IndexedDB binary audio segments.
 */
export async function deleteListenSessionCompletely(
  sessionStore: ListenSessionStoreAdapter,
  audioStore: ListenAudioStoreAdapter,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  return deleteSessionAndAudio(sessionId, userId, sessionStore, audioStore);
}
