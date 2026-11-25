/**
 * MIRUO Listen — Phase 5 (L5) Progressive Context Adapter & Attribution Snapshot
 * Browser-safe module (zero Node fs/path imports) connecting Listen search
 * to MIRUO's 185K Layer L4 context packing pipeline:
 *   - Stage 1: Compact matching session summaries & top chunk summaries first
 *   - Stage 2: Selective TranscriptPassage excerpts & [startMs, endMs] timestamps
 *              only for top-ranked chunks (never dumping full multi-hour transcripts)
 *   - Session pinning & traceable ListenSourceCitation payloads for UI jump-links
 */

import { estimateCalibratedTokens } from '../memory/workspace.js';
import { formatTimestampMmSs } from './chunker.js';
import {
  type ListenSession,
  type TranscriptPassage,
} from './contracts.js';
import {
  searchListenMemory,
  type ListenChunkMatch,
  type ListenSearchHit,
  type ListenSourceCitation,
} from './search.js';
import { type StoredContextualChunkRecord } from './sessionStore.js';

export interface ListenMemoryTransportSnapshot {
  schemaVersion: 1;
  userId?: string;
  updatedAt: string;
  pinnedSessionId?: string | null;
  sessions: ListenSession[];
  chunks: StoredContextualChunkRecord[];
  passages: TranscriptPassage[];
}

export interface BuildListenRetrievalContextOptions {
  queryText: string;
  pinnedSessionId?: string | null;
  userId?: string;
  maxTokens: number;
  channelMode?: 'chat' | 'live';
  nowIso?: string;
  timeZone?: string;
}

export interface BuiltListenRetrievalContext {
  contextBlock: string;
  tokenEstimate: number;
  citations: ListenSourceCitation[];
  stage1SessionIds: string[];
  stage2ChunkIds: string[];
  stage2PassageIds: string[];
  pinnedSessionId: string | null;
  scopeUsed: 'session' | 'contextual' | 'none';
}

export function createEmptyListenTransportSnapshot(
  userId?: string,
  nowIso: string = new Date().toISOString(),
): ListenMemoryTransportSnapshot {
  return {
    schemaVersion: 1,
    ...(userId ? { userId } : {}),
    updatedAt: nowIso,
    pinnedSessionId: null,
    sessions: [],
    chunks: [],
    passages: [],
  };
}

export function isValidListenTransportSnapshot(
  value: unknown,
): value is ListenMemoryTransportSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return false;
  if (!Array.isArray(obj.sessions) || !Array.isArray(obj.chunks) || !Array.isArray(obj.passages)) {
    return false;
  }
  return true;
}

export function mergeListenTransportSnapshots(
  base: ListenMemoryTransportSnapshot | null | undefined,
  incoming: ListenMemoryTransportSnapshot | null | undefined,
): ListenMemoryTransportSnapshot {
  if (!isValidListenTransportSnapshot(base)) {
    return isValidListenTransportSnapshot(incoming)
      ? { ...incoming }
      : createEmptyListenTransportSnapshot();
  }
  if (!isValidListenTransportSnapshot(incoming)) {
    return { ...base };
  }

  const sessionMap = new Map<string, ListenSession>();
  for (const s of base.sessions) sessionMap.set(s.sessionId, s);
  for (const s of incoming.sessions) {
    const prev = sessionMap.get(s.sessionId);
    if (!prev || s.updatedAt >= prev.updatedAt) {
      sessionMap.set(s.sessionId, s);
    }
  }

  const chunkMap = new Map<string, StoredContextualChunkRecord>();
  for (const c of base.chunks) chunkMap.set(c.chunkId, c);
  for (const c of incoming.chunks) {
    const prev = chunkMap.get(c.chunkId);
    if (!prev || Boolean(c.structured && !prev.structured) || c.status === 'completed') {
      chunkMap.set(c.chunkId, c);
    }
  }

  const passageMap = new Map<string, TranscriptPassage>();
  for (const p of base.passages) passageMap.set(p.passageId, p);
  for (const p of incoming.passages) {
    const prev = passageMap.get(p.passageId);
    if (!prev || p.userEdited || (!prev.userEdited && p.text.length >= prev.text.length)) {
      passageMap.set(p.passageId, p);
    }
  }

  return {
    schemaVersion: 1,
    ...(incoming.userId || base.userId ? { userId: incoming.userId ?? base.userId } : {}),
    updatedAt:
      incoming.updatedAt >= base.updatedAt ? incoming.updatedAt : base.updatedAt,
    pinnedSessionId:
      incoming.pinnedSessionId !== undefined
        ? incoming.pinnedSessionId
        : (base.pinnedSessionId ?? null),
    sessions: Array.from(sessionMap.values()).sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt),
    ),
    chunks: Array.from(chunkMap.values()).sort(
      (a, b) => a.sessionId.localeCompare(b.sessionId) || a.index - b.index,
    ),
    passages: Array.from(passageMap.values()).sort(
      (a, b) => a.sessionId.localeCompare(b.sessionId) || a.startMs - b.startMs,
    ),
  };
}

/**
 * Compacts a Listen transport snapshot below `maxBytes`, keeping pinned and
 * newest sessions plus their structured chunks, and trimming oldest transcript
 * passages first if total serialized size exceeds budget.
 */
export function buildCompactListenTransportSnapshot(
  snapshot: ListenMemoryTransportSnapshot,
  maxBytes = 450_000,
): ListenMemoryTransportSnapshot {
  const pinnedId = snapshot.pinnedSessionId ?? null;
  const sortedSessions = [...snapshot.sessions].sort((a, b) => {
    if (pinnedId && a.sessionId === pinnedId && b.sessionId !== pinnedId) return -1;
    if (pinnedId && b.sessionId === pinnedId && a.sessionId !== pinnedId) return 1;
    return b.startedAt.localeCompare(a.startedAt);
  });

  const sessionPriority = new Map<string, number>();
  sortedSessions.forEach((s, idx) => sessionPriority.set(s.sessionId, idx));

  let sessions = sortedSessions;
  let chunks = [...snapshot.chunks].sort((a, b) => {
    const pa = sessionPriority.get(a.sessionId) ?? 9999;
    const pb = sessionPriority.get(b.sessionId) ?? 9999;
    return pa - pb || a.index - b.index;
  });
  let passages = [...snapshot.passages].sort((a, b) => {
    const pa = sessionPriority.get(a.sessionId) ?? 9999;
    const pb = sessionPriority.get(b.sessionId) ?? 9999;
    return pa - pb || a.startMs - b.startMs;
  });

  const makePayload = (): ListenMemoryTransportSnapshot => ({
    schemaVersion: 1,
    ...(snapshot.userId ? { userId: snapshot.userId } : {}),
    updatedAt: snapshot.updatedAt,
    pinnedSessionId: pinnedId,
    sessions,
    chunks,
    passages,
  });

  let serialized = JSON.stringify(makePayload());
  while (serialized.length > maxBytes && passages.length > 0) {
    passages = passages.slice(0, Math.max(0, Math.floor(passages.length * 0.72)));
    serialized = JSON.stringify(makePayload());
  }

  while (serialized.length > maxBytes && chunks.length > 0) {
    chunks = chunks.slice(0, Math.max(0, Math.floor(chunks.length * 0.75)));
    serialized = JSON.stringify(makePayload());
  }

  while (serialized.length > maxBytes && sessions.length > 1) {
    sessions = sessions.slice(0, Math.max(1, sessions.length - 1));
    const keepIds = new Set(sessions.map((s) => s.sessionId));
    chunks = chunks.filter((c) => keepIds.has(c.sessionId));
    passages = passages.filter((p) => keepIds.has(p.sessionId));
    serialized = JSON.stringify(makePayload());
  }

  return makePayload();
}

function clipText(text: string, maxChars: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function formatStage1SessionBlock(
  hit: ListenSearchHit,
  isPinned: boolean,
): { headerText: string; chunkLines: Array<{ chunkId: string; text: string }> } {
  const { session } = hit;
  const dateLabel = session.startedAt.slice(0, 10);
  const mins = Math.max(1, Math.round(session.activeDurationMs / 60_000));
  const lines: string[] = [
    `[Session${isPinned ? ' (Pinned by User)' : ''}: "${session.title}" | Type: ${session.type} | Date: ${dateLabel} | Duration: ~${mins} min | Status: ${session.status}]`,
  ];

  const overviewOrSummary = session.summary || session.overview;
  if (overviewOrSummary) {
    lines.push(`  Overview: ${clipText(overviewOrSummary, 340)}`);
  }
  if (session.mainTopics.length > 0) {
    lines.push(`  Topics: ${session.mainTopics.slice(0, 6).join(', ')}`);
  }
  if (session.decisions.length > 0) {
    lines.push(
      `  Decisions: ${session.decisions
        .slice(0, 4)
        .map((d) => `${clipText(d.text, 120)}${d.confidence === 'uncertain' ? ' [uncertain]' : ''}`)
        .join(' | ')}`,
    );
  }
  if (session.actionItems.length > 0) {
    lines.push(
      `  Action items: ${session.actionItems
        .slice(0, 4)
        .map((a) => {
          const owner = a.ownerLabel ? ` (${a.ownerLabel})` : '';
          const due = a.dueHint ? ` [${a.dueHint}]` : '';
          return `${clipText(a.description, 110)}${owner}${due}`;
        })
        .join(' | ')}`,
    );
  }
  if (session.questions.length > 0) {
    lines.push(
      `  Open questions: ${session.questions
        .slice(0, 3)
        .map((q) => clipText(q, 100))
        .join(' | ')}`,
    );
  }

  const chunkLines: Array<{ chunkId: string; text: string }> = [];
  for (const cm of hit.topChunks) {
    const s = cm.chunk.structured;
    const title = s?.title || cm.chunk.title;
    const range = `${formatTimestampMmSs(cm.chunk.startMs)}-${formatTimestampMmSs(cm.chunk.endMs)}`;
    const summary = s?.summary
      ? clipText(s.summary, 220)
      : clipText(cm.chunk.transcript, 180);
    const kp =
      s && s.keyPoints.length > 0
        ? ` | Key points: ${s.keyPoints.slice(0, 3).map((k) => clipText(k, 85)).join('; ')}`
        : '';
    chunkLines.push({
      chunkId: cm.chunk.chunkId,
      text: `  - Chunk [${range}] "${title}": ${summary}${kp}`,
    });
  }

  return { headerText: lines.join('\n'), chunkLines };
}

function formatStage2PassageLine(
  session: ListenSession,
  chunkMatch: ListenChunkMatch,
  passage: TranscriptPassage,
): string {
  const chunkTitle = chunkMatch.chunk.structured?.title || chunkMatch.chunk.title;
  const startLabel = formatTimestampMmSs(passage.startMs);
  const endLabel = formatTimestampMmSs(passage.endMs);
  const speaker = passage.speakerLabel ? `${passage.speakerLabel}: ` : '';
  const confidenceFlag =
    passage.confidence === 'uncertain' || passage.confidence === 'low' ? ' [uncertain]' : '';
  return `- (${session.title} > "${chunkTitle}" [${startLabel}-${endLabel}]) ${speaker}"${clipText(passage.text, 320)}"${confidenceFlag}`;
}

/**
 * Progressive 2-stage context assembly for MIRUO Chat & Live Voice:
 *   - Stage 1 loads matching session summaries + top chunk summaries first.
 *   - Stage 2 selectively expands exact matching TranscriptPassage excerpts
 *     with [startMs, endMs] timestamps only while remaining token budget permits.
 */
export function buildListenRetrievalContext(
  snapshot: ListenMemoryTransportSnapshot | null | undefined,
  options: BuildListenRetrievalContextOptions,
): BuiltListenRetrievalContext {
  const effectivePin =
    options.pinnedSessionId !== undefined
      ? options.pinnedSessionId?.trim() || null
      : (snapshot?.pinnedSessionId?.trim() || null);

  const empty: BuiltListenRetrievalContext = {
    contextBlock: '',
    tokenEstimate: 0,
    citations: [],
    stage1SessionIds: [],
    stage2ChunkIds: [],
    stage2PassageIds: [],
    pinnedSessionId: effectivePin,
    scopeUsed: 'none',
  };

  if (!isValidListenTransportSnapshot(snapshot) || snapshot.sessions.length === 0) {
    return empty;
  }

  const maxTokens = Math.max(0, Math.trunc(options.maxTokens));
  if (maxTokens < 40) {
    return empty;
  }

  const pinnedExists = Boolean(
    effectivePin && snapshot.sessions.some((s) => s.sessionId === effectivePin),
  );
  const resolvedPin = pinnedExists ? effectivePin : null;
  const channelMode = options.channelMode ?? 'chat';

  const searchResult = searchListenMemory(
    {
      sessions: snapshot.sessions,
      chunks: snapshot.chunks,
      passages: snapshot.passages,
    },
    options.queryText,
    {
      scope: resolvedPin
        ? {
            mode: 'session',
            sessionId: resolvedPin,
            ...(options.userId ? { userId: options.userId } : {}),
          }
        : {
            mode: 'contextual',
            ...(options.userId ? { userId: options.userId } : {}),
          },
      maxSessions: resolvedPin ? 1 : 3,
      maxChunksPerSession: resolvedPin ? 4 : 3,
      maxPassagesPerChunk: resolvedPin ? 3 : 2,
      nowIso: options.nowIso,
      timeZone: options.timeZone,
    },
  );

  if (searchResult.hits.length === 0) {
    return {
      ...empty,
      pinnedSessionId: resolvedPin,
    };
  }

  const headerIntro =
    channelMode === 'live'
      ? 'Recorded Listen session knowledge (Stage 1 summaries followed by selective timestamped transcript excerpts; speak naturally and mention dates/timestamps or note uncertainty if flagged without reading internal IDs):'
      : 'Recorded Listen session knowledge (Stage 1 summaries followed by selective timestamped transcript excerpts; cite session title and [MM:SS] timestamps naturally without exposing internal IDs, and note uncertainty when segments are flagged uncertain):';

  let usedTokens = estimateCalibratedTokens(headerIntro) + 12;
  if (usedTokens >= maxTokens) {
    return { ...empty, pinnedSessionId: resolvedPin };
  }

  // Reserve a portion of budget for Stage 2 passage excerpts when budget is roomy
  const stage2Reserve = maxTokens >= 360 ? Math.min(Math.floor(maxTokens * 0.42), 1_600) : 0;
  const stage1Cap = Math.max(usedTokens + 48, maxTokens - stage2Reserve);

  const stage1Lines: string[] = [];
  const stage1SessionIds: string[] = [];
  const includedChunkMap = new Map<string, { session: ListenSession; match: ListenChunkMatch }>();

  for (const hit of searchResult.hits) {
    const isPinned = resolvedPin === hit.session.sessionId;
    const { headerText, chunkLines } = formatStage1SessionBlock(hit, isPinned);
    const headerCost = estimateCalibratedTokens(headerText) + 4;

    if (usedTokens + headerCost > stage1Cap && stage1SessionIds.length > 0) {
      break;
    }
    if (usedTokens + headerCost > maxTokens) {
      continue;
    }

    stage1Lines.push(headerText);
    stage1SessionIds.push(hit.session.sessionId);
    usedTokens += headerCost;

    for (let i = 0; i < chunkLines.length; i++) {
      const cLine = chunkLines[i];
      const chunkMatch = hit.topChunks[i];
      const cCost = estimateCalibratedTokens(cLine.text) + 2;
      if (usedTokens + cCost > stage1Cap) {
        break;
      }
      stage1Lines.push(cLine.text);
      usedTokens += cCost;
      if (chunkMatch) {
        includedChunkMap.set(cLine.chunkId, { session: hit.session, match: chunkMatch });
      }
    }
  }

  // Stage 2: Selectively expand exact matching TranscriptPassage excerpts only for top chunks
  const stage2Lines: string[] = [];
  const stage2ChunkIds = new Set<string>();
  const stage2PassageIds: string[] = [];
  const stage2Citations: ListenSourceCitation[] = [];
  const citationById = new Map(searchResult.citations.map((c) => [c.citationId, c]));

  const candidateExcerpts: Array<{
    session: ListenSession;
    chunkMatch: ListenChunkMatch;
    passage: TranscriptPassage;
    score: number;
  }> = [];

  for (const hit of searchResult.hits) {
    if (!stage1SessionIds.includes(hit.session.sessionId)) continue;
    for (const cm of hit.topChunks) {
      if (includedChunkMap.size > 0 && !includedChunkMap.has(cm.chunk.chunkId)) continue;
      for (const pm of cm.matchedPassages) {
        candidateExcerpts.push({
          session: hit.session,
          chunkMatch: cm,
          passage: pm.passage,
          score: cm.score + pm.score,
        });
      }
    }
  }

  candidateExcerpts.sort((a, b) => b.score - a.score || a.passage.startMs - b.passage.startMs);

  const stage2Header = 'Selective matching transcript excerpts:';
  const stage2HeaderTokens = estimateCalibratedTokens(stage2Header) + 4;

  for (const item of candidateExcerpts) {
    if (stage2PassageIds.includes(item.passage.passageId)) continue;
    const line = formatStage2PassageLine(item.session, item.chunkMatch, item.passage);
    const lineCost =
      estimateCalibratedTokens(line) + (stage2Lines.length === 0 ? stage2HeaderTokens : 2);

    if (usedTokens + lineCost > maxTokens) {
      continue;
    }

    stage2Lines.push(line);
    usedTokens += lineCost;
    stage2ChunkIds.add(item.chunkMatch.chunk.chunkId);
    stage2PassageIds.push(item.passage.passageId);

    const cid = `${item.session.sessionId}:${item.chunkMatch.chunk.chunkId}:${item.passage.passageId}`;
    const existingCitation = citationById.get(cid);
    if (existingCitation) {
      stage2Citations.push(existingCitation);
    }
  }

  // If tight budget allowed Stage 1 chunks without Stage 2 excerpts, keep top chunk citations
  const finalCitations: ListenSourceCitation[] =
    stage2Citations.length > 0
      ? stage2Citations
      : searchResult.citations
          .filter((c) => stage1SessionIds.includes(c.sessionId))
          .slice(0, 3);

  const sections = [headerIntro, stage1Lines.join('\n')];
  if (stage2Lines.length > 0) {
    sections.push(`${stage2Header}\n${stage2Lines.join('\n')}`);
  }

  const contextBlock = sections.filter(Boolean).join('\n\n');
  return {
    contextBlock,
    tokenEstimate: estimateCalibratedTokens(contextBlock),
    citations: finalCitations,
    stage1SessionIds,
    stage2ChunkIds: Array.from(stage2ChunkIds),
    stage2PassageIds,
    pinnedSessionId: resolvedPin,
    scopeUsed: resolvedPin ? 'session' : 'contextual',
  };
}
