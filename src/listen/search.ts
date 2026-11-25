/**
 * MIRUO Listen — Phase 5 (L5) Hybrid Search & Indexing Engine
 * Browser-safe module (zero Node fs/path imports) supporting:
 *   - Full indexing across session titles, overviews, summaries, chunk memories,
 *     key points, topics, entities, facts, decisions, action items, questions,
 *     bookmarks/annotations, and chronological transcript passages
 *   - Hybrid scoring: BM25-style weighted keyword/phrase matching, temporal
 *     date-range parsing ("today", "yesterday", "last week", months, dates),
 *     recency decay, and semantic concept expansion
 *   - Three retrieval scopes: global, session-specific, and contextual
 */

import { formatTimestampMmSs } from './chunker.js';
import {
  type ListenConfidenceLevel,
  type ListenSession,
  type ListenSessionType,
  type TranscriptPassage,
} from './contracts.js';
import { type StoredContextualChunkRecord } from './sessionStore.js';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type ListenRetrievalScope =
  | { mode: 'global'; userId?: string }
  | { mode: 'session'; sessionId: string; userId?: string }
  | { mode: 'contextual'; userId?: string; pinnedSessionId?: string | null };

export interface ListenSourceCitation {
  citationId: string;
  sessionId: string;
  sessionTitle: string;
  sessionType: ListenSessionType;
  chunkId: string;
  chunkTitle: string;
  passageId: string;
  segmentId?: string;
  startMs: number;
  endMs: number;
  timestampLabel: string;
  excerpt: string;
  confidence: ListenConfidenceLevel;
  speakerLabel?: string;
  score: number;
}

export interface ListenPassageMatch {
  passage: TranscriptPassage;
  score: number;
  matchedTerms: string[];
}

export interface ListenChunkMatch {
  chunk: StoredContextualChunkRecord;
  score: number;
  matchedFields: string[];
  matchedTerms: string[];
  matchedPassages: ListenPassageMatch[];
}

export interface ListenScoreBreakdown {
  keywordScore: number;
  phraseScore: number;
  semanticScore: number;
  temporalScore: number;
  recencyScore: number;
}

export interface ListenSearchHit {
  session: ListenSession;
  score: number;
  scoreBreakdown: ListenScoreBreakdown;
  matchedFields: string[];
  topChunks: ListenChunkMatch[];
  citations: ListenSourceCitation[];
}

export interface ListenTemporalWindow {
  startMs: number;
  endMs: number;
  label: string;
}

export interface ListenSearchQueryAnalysis {
  rawQuery: string;
  normalizedQuery: string;
  tokens: string[];
  phrases: string[];
  expandedConcepts: string[];
  temporalWindow?: ListenTemporalWindow;
  sessionTypes: ListenSessionType[];
  intentTags: Array<'decisions' | 'action_items' | 'questions' | 'facts' | 'highlights'>;
  isExplicitSessionRecall: boolean;
}

export interface ListenSearchOptions {
  scope?: ListenRetrievalScope;
  maxSessions?: number;
  maxChunksPerSession?: number;
  maxPassagesPerChunk?: number;
  nowIso?: string;
  timeZone?: string;
  minContextualScore?: number;
}

export interface ListenSearchResponse {
  analysis: ListenSearchQueryAnalysis;
  hits: ListenSearchHit[];
  citations: ListenSourceCitation[];
}

// ---------------------------------------------------------------------------
// Tokenization, Concept Expansion & Temporal Parsing
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'they', 'their', 'it', 'its',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'about', 'from', 'into',
  'and', 'or', 'but', 'if', 'so', 'that', 'this', 'these', 'those', 'what',
  'when', 'where', 'why', 'how', 'who', 'which', 'did', 'do', 'does', 'have',
  'has', 'had', 'can', 'could', 'would', 'should', 'will', 'just', 'like',
  'very', 'any', 'some', 'all', 'also', 'there', 'here', 'then', 'than',
  'please', 'tell', 'give', 'show',
]);

const CONCEPT_CLUSTERS: readonly (readonly string[])[] = [
  ['commitment', 'commitments', 'promise', 'promised', 'action', 'actions', 'task', 'tasks', 'todo', 'deadline', 'follow', 'next', 'owner', 'assigned', 'deliverable'],
  ['decision', 'decisions', 'decide', 'decided', 'agree', 'agreed', 'approve', 'approved', 'chose', 'chosen', 'aligned', 'conclusion', 'resolution'],
  ['budget', 'cost', 'costs', 'spend', 'spending', 'price', 'pricing', 'expense', 'expenses', 'invoice', 'quote', 'revenue', 'financial', 'money'],
  ['lecture', 'class', 'professor', 'lecturer', 'instructor', 'course', 'lesson', 'explained', 'taught', 'syllabus', 'exam', 'study'],
  ['meeting', 'sync', 'standup', 'discussion', 'call', 'agenda', 'minutes', 'team'],
  ['question', 'questions', 'unresolved', 'open', 'unclear', 'pending', 'clarify', 'doubt'],
  ['privacy', 'consent', 'retention', 'delete', 'deletion', 'security', 'permission', 'private'],
  ['architecture', 'design', 'schema', 'pipeline', 'system', 'infrastructure', 'backend', 'storage', 'retrieval', 'indexing'],
  ['hiring', 'recruit', 'recruiting', 'interview', 'candidate', 'engineer', 'headcount', 'role'],
  ['launch', 'release', 'rollout', 'timeline', 'schedule', 'milestone', 'roadmap', 'ship'],
];

const CONCEPT_LOOKUP = new Map<string, string[]>();
for (const cluster of CONCEPT_CLUSTERS) {
  for (const term of cluster) {
    const siblings = cluster.filter((other) => other !== term);
    CONCEPT_LOOKUP.set(term, siblings);
  }
}

export function tokenizeListenText(text: string): string[] {
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, '').trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return Array.from(new Set(rawTokens));
}

function tokenizeListWithCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const parts = text
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, '').trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  for (const token of parts) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function extractQueryPhrases(rawQuery: string, tokens: readonly string[]): string[] {
  const phrases: string[] = [];
  const quotedMatches = rawQuery.match(/"([^"]{3,80})"/g);
  if (quotedMatches) {
    for (const q of quotedMatches) {
      const clean = q.slice(1, -1).trim().toLowerCase();
      if (clean) phrases.push(clean);
    }
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    phrases.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return Array.from(new Set(phrases)).slice(0, 12);
}

function resolveSafeTimeZone(rawTimeZone?: string): string {
  const trimmed = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (!trimmed) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return 'UTC';
  }
}

function getDatePartsInTimeZone(timestampMs: number, timeZone: string): {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  weekday: number; // 0=Sun..6=Sat
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(timestampMs));
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? 1970);
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? 1);
  const day = Number(parts.find((p) => p.type === 'day')?.value ?? 1);
  const wd = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return { year, month, day, weekday: weekdayMap[wd] ?? 0 };
}

function getTzDayBoundsMs(year: number, month: number, day: number, timeZone: string): {
  startMs: number;
  endMs: number;
} {
  // Estimate UTC midnight, then adjust by timezone offset at that instant
  const approxUtc = Date.UTC(year, month - 1, day, 12, 0, 0);
  const actual = getDatePartsInTimeZone(approxUtc, timeZone);
  const actualMid = Date.UTC(actual.year, actual.month - 1, actual.day, 12, 0, 0);
  const shiftMs = approxUtc - actualMid;
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) + shiftMs;
  const endMs = Date.UTC(year, month - 1, day, 23, 59, 59, 999) + shiftMs;
  return { startMs, endMs };
}

export function parseListenTemporalWindow(
  rawQuery: string,
  nowIso: string = new Date().toISOString(),
  timeZone: string = 'UTC',
): ListenTemporalWindow | undefined {
  const lower = rawQuery.toLowerCase();
  const tz = resolveSafeTimeZone(timeZone);
  const parsedNow = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const todayParts = getDatePartsInTimeZone(nowMs, tz);

  // Explicit YYYY-MM-DD
  const isoDateMatch = lower.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (isoDateMatch) {
    const bounds = getTzDayBoundsMs(
      Number(isoDateMatch[1]),
      Number(isoDateMatch[2]),
      Number(isoDateMatch[3]),
      tz,
    );
    return { ...bounds, label: isoDateMatch[0] };
  }

  // Explicit YYYY-MM
  const isoMonthMatch = lower.match(/\b(20\d{2})-(0[1-9]|1[0-2])\b/);
  if (isoMonthMatch) {
    const year = Number(isoMonthMatch[1]);
    const month = Number(isoMonthMatch[2]);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const start = getTzDayBoundsMs(year, month, 1, tz).startMs;
    const end = getTzDayBoundsMs(year, month, lastDay, tz).endMs;
    return { startMs: start, endMs: end, label: isoMonthMatch[0] };
  }

  if (/\btoday\b/.test(lower)) {
    const bounds = getTzDayBoundsMs(todayParts.year, todayParts.month, todayParts.day, tz);
    return { ...bounds, label: 'today' };
  }

  if (/\byesterday\b/.test(lower)) {
    const yDate = new Date(Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day - 1));
    const bounds = getTzDayBoundsMs(
      yDate.getUTCFullYear(),
      yDate.getUTCMonth() + 1,
      yDate.getUTCDate(),
      tz,
    );
    return { ...bounds, label: 'yesterday' };
  }

  const daysAgoMatch = lower.match(/\b(\d{1,2})\s+days?\s+ago\b/);
  if (daysAgoMatch) {
    const delta = Math.max(1, Math.min(90, Number(daysAgoMatch[1])));
    const targetDate = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day - delta),
    );
    const bounds = getTzDayBoundsMs(
      targetDate.getUTCFullYear(),
      targetDate.getUTCMonth() + 1,
      targetDate.getUTCDate(),
      tz,
    );
    return { ...bounds, label: `${delta} days ago` };
  }

  if (/\blast week\b/.test(lower)) {
    // Cover rolling 4..14 days ago as well as previous Mon-Sun week for intuitive matching
    const startDate = new Date(Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day - 14));
    const endDate = new Date(Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day - 3));
    return {
      startMs: getTzDayBoundsMs(
        startDate.getUTCFullYear(),
        startDate.getUTCMonth() + 1,
        startDate.getUTCDate(),
        tz,
      ).startMs,
      endMs: getTzDayBoundsMs(
        endDate.getUTCFullYear(),
        endDate.getUTCMonth() + 1,
        endDate.getUTCDate(),
        tz,
      ).endMs,
      label: 'last week',
    };
  }

  if (/\bthis week\b/.test(lower)) {
    const startDate = new Date(
      Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day - todayParts.weekday),
    );
    const boundsEnd = getTzDayBoundsMs(todayParts.year, todayParts.month, todayParts.day, tz);
    return {
      startMs: getTzDayBoundsMs(
        startDate.getUTCFullYear(),
        startDate.getUTCMonth() + 1,
        startDate.getUTCDate(),
        tz,
      ).startMs,
      endMs: boundsEnd.endMs,
      label: 'this week',
    };
  }

  if (/\blast month\b/.test(lower)) {
    const prevMonth = todayParts.month === 1 ? 12 : todayParts.month - 1;
    const prevYear = todayParts.month === 1 ? todayParts.year - 1 : todayParts.year;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    return {
      startMs: getTzDayBoundsMs(prevYear, prevMonth, 1, tz).startMs,
      endMs: getTzDayBoundsMs(prevYear, prevMonth, lastDay, tz).endMs,
      label: 'last month',
    };
  }

  const monthNames = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ];
  for (let i = 0; i < monthNames.length; i++) {
    if (new RegExp(`\\b${monthNames[i]}\\b`).test(lower)) {
      const yearMatch = lower.match(/\b(20\d{2})\b/);
      const year = yearMatch ? Number(yearMatch[1]) : todayParts.year;
      const month = i + 1;
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return {
        startMs: getTzDayBoundsMs(year, month, 1, tz).startMs,
        endMs: getTzDayBoundsMs(year, month, lastDay, tz).endMs,
        label: monthNames[i],
      };
    }
  }

  return undefined;
}

export function analyzeListenQuery(
  rawQuery: string,
  options: { nowIso?: string; timeZone?: string } = {},
): ListenSearchQueryAnalysis {
  const trimmed = rawQuery.trim();
  const normalizedQuery = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const tokens = tokenizeListenText(trimmed);
  const phrases = extractQueryPhrases(trimmed, tokens);

  const expandedSet = new Set<string>();
  for (const token of tokens) {
    const synonyms = CONCEPT_LOOKUP.get(token);
    if (synonyms) {
      for (const s of synonyms) {
        if (!tokens.includes(s)) expandedSet.add(s);
      }
    }
  }

  const sessionTypes: ListenSessionType[] = [];
  if (/\b(meeting|sync|standup|call)\b/i.test(normalizedQuery)) sessionTypes.push('meeting');
  if (/\b(lecture|class|course|lecturer|professor|lesson)\b/i.test(normalizedQuery)) {
    sessionTypes.push('lecture');
  }
  if (/\b(conversation|chat|talk|interview)\b/i.test(normalizedQuery)) {
    sessionTypes.push('conversation');
  }

  const intentTags: ListenSearchQueryAnalysis['intentTags'] = [];
  if (/\b(decid|decision|agreed|conclusion|aligned)\b/i.test(normalizedQuery)) {
    intentTags.push('decisions');
  }
  if (/\b(commit|action|todo|task|next step|follow up|deliverable|assigned)\b/i.test(normalizedQuery)) {
    intentTags.push('action_items');
  }
  if (/\b(question|unresolved|open|unclear)\b/i.test(normalizedQuery)) {
    intentTags.push('questions');
  }
  if (/\b(fact|number|date|metric|figure|cost|budget)\b/i.test(normalizedQuery)) {
    intentTags.push('facts');
  }
  if (/\b(highlight|important|notable|key moment)\b/i.test(normalizedQuery)) {
    intentTags.push('highlights');
  }

  const temporalWindow = parseListenTemporalWindow(
    trimmed,
    options.nowIso,
    options.timeZone,
  );

  const isExplicitSessionRecall =
    Boolean(temporalWindow) ||
    sessionTypes.length > 0 ||
    intentTags.length > 0 ||
    /\b(recorded|recording|session|transcript|listen|mentioned|discussed|explained|said in|from the|notes from)\b/i.test(
      normalizedQuery,
    );

  return {
    rawQuery: trimmed,
    normalizedQuery,
    tokens,
    phrases,
    expandedConcepts: Array.from(expandedSet).slice(0, 24),
    ...(temporalWindow ? { temporalWindow } : {}),
    sessionTypes,
    intentTags,
    isExplicitSessionRecall,
  };
}

// ---------------------------------------------------------------------------
// Index Builder (5-Level Representation)
// ---------------------------------------------------------------------------

interface IndexedFieldText {
  field: string;
  weight: number;
  text: string;
  lower: string;
  termCounts: Map<string, number>;
  length: number;
}

interface IndexedChunkDoc {
  chunk: StoredContextualChunkRecord;
  passages: TranscriptPassage[];
  fields: IndexedFieldText[];
  passageTermCounts: Map<string, Map<string, number>>;
  allTerms: Set<string>;
}

interface IndexedSessionDoc {
  session: ListenSession;
  startedAtMs: number;
  fields: IndexedFieldText[];
  chunks: IndexedChunkDoc[];
  orphanPassages: TranscriptPassage[];
  allTerms: Set<string>;
}

export interface ListenSearchIndex {
  sessions: IndexedSessionDoc[];
  idfByTerm: Map<string, number>;
  avgSessionDocLength: number;
}

function buildFieldText(field: string, weight: number, raw: string): IndexedFieldText | null {
  const clean = raw.trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  const termCounts = tokenizeListWithCounts(clean);
  let length = 0;
  for (const c of termCounts.values()) length += c;
  return {
    field,
    weight,
    text: clean,
    lower: clean.toLowerCase(),
    termCounts,
    length: Math.max(1, length),
  };
}

export function createListenSearchIndex(params: {
  sessions: readonly ListenSession[];
  chunks: readonly StoredContextualChunkRecord[];
  passages: readonly TranscriptPassage[];
}): ListenSearchIndex {
  const chunksBySession = new Map<string, StoredContextualChunkRecord[]>();
  for (const chunk of params.chunks) {
    const arr = chunksBySession.get(chunk.sessionId) ?? [];
    arr.push(chunk);
    chunksBySession.set(chunk.sessionId, arr);
  }

  const passagesBySession = new Map<string, TranscriptPassage[]>();
  for (const passage of params.passages) {
    const arr = passagesBySession.get(passage.sessionId) ?? [];
    arr.push(passage);
    passagesBySession.set(passage.sessionId, arr);
  }

  const sessionDocs: IndexedSessionDoc[] = [];
  const docFreq = new Map<string, number>();
  let totalDocLength = 0;

  for (const session of params.sessions) {
    const sessionPassages = [...(passagesBySession.get(session.sessionId) ?? [])].sort(
      (a, b) => a.startMs - b.startMs || a.createdAt.localeCompare(b.createdAt),
    );
    const passageById = new Map(sessionPassages.map((p) => [p.passageId, p]));
    const claimedPassageIds = new Set<string>();

    const sessionFields = [
      buildFieldText('session.title', 3.4, session.title),
      buildFieldText('session.topics', 2.6, session.mainTopics.join(' ')),
      buildFieldText('session.overview', 2.2, session.overview),
      buildFieldText('session.summary', 2.0, session.summary),
      buildFieldText('session.discussions', 1.8, session.importantDiscussions.join(' ')),
      buildFieldText('session.findings', 1.8, session.findings.join(' ')),
      buildFieldText(
        'session.decisions',
        2.4,
        session.decisions.map((d) => d.text).join(' '),
      ),
      buildFieldText(
        'session.actionItems',
        2.4,
        session.actionItems
          .map((a) => [a.description, a.ownerLabel, a.dueHint].filter(Boolean).join(' '))
          .join(' '),
      ),
      buildFieldText('session.questions', 1.7, session.questions.join(' ')),
      buildFieldText(
        'session.bookmarks',
        2.0,
        session.bookmarks.map((b) => b.label).join(' '),
      ),
      buildFieldText(
        'session.annotations',
        2.1,
        session.annotations.map((a) => a.text).join(' '),
      ),
    ].filter((f): f is IndexedFieldText => Boolean(f));

    const rawChunks = [...(chunksBySession.get(session.sessionId) ?? [])].sort(
      (a, b) => a.index - b.index || a.startMs - b.startMs,
    );

    const indexedChunks: IndexedChunkDoc[] = rawChunks.map((chunk) => {
      const chunkPassages = chunk.passageIds
        .map((pid) => passageById.get(pid))
        .filter((p): p is TranscriptPassage => Boolean(p));
      for (const p of chunkPassages) claimedPassageIds.add(p.passageId);

      const s = chunk.structured;
      const chunkFields = [
        buildFieldText('chunk.title', 2.8, s?.title || chunk.title),
        buildFieldText('chunk.summary', 2.2, s?.summary ?? ''),
        buildFieldText('chunk.topics', 2.4, s?.topics.join(' ') ?? ''),
        buildFieldText('chunk.entities', 2.3, s?.entities.join(' ') ?? ''),
        buildFieldText('chunk.keyPoints', 2.0, s?.keyPoints.join(' ') ?? ''),
        buildFieldText(
          'chunk.facts',
          2.0,
          s?.facts.map((f) => f.text).join(' ') ?? '',
        ),
        buildFieldText(
          'chunk.decisions',
          2.3,
          s?.decisions.map((d) => d.text).join(' ') ?? '',
        ),
        buildFieldText(
          'chunk.actionItems',
          2.3,
          s?.actionItems
            .map((a) => [a.description, a.ownerLabel, a.dueHint].filter(Boolean).join(' '))
            .join(' ') ?? '',
        ),
        buildFieldText('chunk.questions', 1.7, s?.questions.join(' ') ?? ''),
        buildFieldText(
          'chunk.highlights',
          1.9,
          s?.highlights.map((h) => `${h.label} ${h.quote}`).join(' ') ?? '',
        ),
        buildFieldText(
          'chunk.transcript',
          1.35,
          chunkPassages.length > 0
            ? chunkPassages.map((p) => p.text).join(' ')
            : chunk.transcript,
        ),
      ].filter((f): f is IndexedFieldText => Boolean(f));

      const passageTermCounts = new Map<string, Map<string, number>>();
      const chunkTerms = new Set<string>();
      for (const f of chunkFields) {
        for (const t of f.termCounts.keys()) chunkTerms.add(t);
      }
      for (const p of chunkPassages) {
        const counts = tokenizeListWithCounts(p.text);
        passageTermCounts.set(p.passageId, counts);
        for (const t of counts.keys()) chunkTerms.add(t);
      }

      return {
        chunk,
        passages: chunkPassages,
        fields: chunkFields,
        passageTermCounts,
        allTerms: chunkTerms,
      };
    });

    const orphanPassages = sessionPassages.filter((p) => !claimedPassageIds.has(p.passageId));
    if (orphanPassages.length > 0) {
      const orphanField = buildFieldText(
        'session.transcript',
        1.25,
        orphanPassages.map((p) => p.text).join(' '),
      );
      if (orphanField) sessionFields.push(orphanField);
    }

    const sessionTerms = new Set<string>();
    let docLen = 0;
    for (const f of sessionFields) {
      docLen += f.length;
      for (const t of f.termCounts.keys()) sessionTerms.add(t);
    }
    for (const c of indexedChunks) {
      for (const f of c.fields) docLen += f.length;
      for (const t of c.allTerms) sessionTerms.add(t);
    }
    for (const term of sessionTerms) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
    totalDocLength += Math.max(1, docLen);

    const parsedStart = Date.parse(session.startedAt);
    sessionDocs.push({
      session,
      startedAtMs: Number.isFinite(parsedStart) ? parsedStart : 0,
      fields: sessionFields,
      chunks: indexedChunks,
      orphanPassages,
      allTerms: sessionTerms,
    });
  }

  const N = Math.max(1, sessionDocs.length);
  const idfByTerm = new Map<string, number>();
  for (const [term, df] of docFreq.entries()) {
    // Standard BM25 IDF smoothed >= 0.25
    const idf = Math.max(0.25, Math.log((N - df + 0.5) / (df + 0.5) + 1));
    idfByTerm.set(term, idf);
  }

  return {
    sessions: sessionDocs,
    idfByTerm,
    avgSessionDocLength: Math.max(1, totalDocLength / N),
  };
}

// ---------------------------------------------------------------------------
// BM25 & Hybrid Scoring Helpers
// ---------------------------------------------------------------------------

function scoreTermInField(
  term: string,
  field: IndexedFieldText,
  idf: number,
  avgLen = 40,
): { exactScore: number; stemMatch: boolean } {
  const exactTf = field.termCounts.get(term) ?? 0;
  if (exactTf > 0) {
    const k1 = 1.4;
    const b = 0.6;
    const normLen = field.length / Math.max(1, avgLen);
    const bm25 = (exactTf * (k1 + 1)) / (exactTf + k1 * (1 - b + b * normLen));
    return { exactScore: bm25 * idf * field.weight, stemMatch: false };
  }

  if (term.length >= 4) {
    const prefix = term.slice(0, Math.min(5, term.length - 1));
    for (const [cand, tf] of field.termCounts.entries()) {
      if (cand.startsWith(prefix) || term.startsWith(cand.slice(0, Math.min(5, cand.length)))) {
        const bm25 = (tf * 1.8) / (tf + 1.2);
        return { exactScore: bm25 * idf * field.weight * 0.55, stemMatch: true };
      }
    }
  }

  return { exactScore: 0, stemMatch: false };
}

function scorePassagesForQuery(
  passages: readonly TranscriptPassage[],
  analysis: ListenSearchQueryAnalysis,
  idfByTerm: ReadonlyMap<string, number>,
): ListenPassageMatch[] {
  const matches: ListenPassageMatch[] = [];

  for (const passage of passages) {
    const lower = passage.text.toLowerCase();
    const counts = tokenizeListWithCounts(passage.text);
    let score = 0;
    const matchedTerms: string[] = [];

    for (const token of analysis.tokens) {
      const idf = idfByTerm.get(token) ?? 1;
      const tf = counts.get(token) ?? 0;
      if (tf > 0) {
        score += (1 + Math.log(1 + tf)) * idf * 1.4;
        matchedTerms.push(token);
      } else if (token.length >= 4) {
        const prefix = token.slice(0, Math.min(5, token.length - 1));
        for (const cand of counts.keys()) {
          if (cand.startsWith(prefix)) {
            score += 0.65 * idf;
            matchedTerms.push(token);
            break;
          }
        }
      }
    }

    for (const phrase of analysis.phrases) {
      if (lower.includes(phrase)) {
        score += 2.8;
      }
    }

    for (const concept of analysis.expandedConcepts) {
      if (counts.has(concept)) {
        score += 0.55;
      }
    }

    if (matchedTerms.length > 0 || score > 0) {
      matches.push({ passage, score, matchedTerms });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.passage.startMs - b.passage.startMs);
  return matches;
}

function scoreChunkDoc(
  chunkDoc: IndexedChunkDoc,
  analysis: ListenSearchQueryAnalysis,
  idfByTerm: ReadonlyMap<string, number>,
  maxPassagesPerChunk: number,
): ListenChunkMatch {
  let score = 0;
  const matchedFields = new Set<string>();
  const matchedTerms = new Set<string>();

  for (const field of chunkDoc.fields) {
    for (const token of analysis.tokens) {
      const idf = idfByTerm.get(token) ?? 1;
      const res = scoreTermInField(token, field, idf, 36);
      if (res.exactScore > 0) {
        score += res.exactScore;
        matchedFields.add(field.field);
        matchedTerms.add(token);
      }
    }

    for (const phrase of analysis.phrases) {
      if (field.lower.includes(phrase)) {
        score += 2.2 * field.weight;
        matchedFields.add(field.field);
      }
    }

    for (const concept of analysis.expandedConcepts) {
      if (field.termCounts.has(concept)) {
        score += 0.45 * field.weight;
        matchedFields.add(field.field);
      }
    }
  }

  // Intent boosts on structured chunk components
  const s = chunkDoc.chunk.structured;
  if (s) {
    if (analysis.intentTags.includes('decisions') && s.decisions.length > 0) score += 2.0;
    if (analysis.intentTags.includes('action_items') && s.actionItems.length > 0) score += 2.0;
    if (analysis.intentTags.includes('questions') && s.questions.length > 0) score += 1.6;
    if (analysis.intentTags.includes('facts') && s.facts.length > 0) score += 1.4;
    if (analysis.intentTags.includes('highlights') && s.highlights.length > 0) score += 1.6;
  }

  const matchedPassages = scorePassagesForQuery(chunkDoc.passages, analysis, idfByTerm).slice(
    0,
    maxPassagesPerChunk,
  );

  // Fallback to first representative passage when chunk matches via summary/title/intent
  if (matchedPassages.length === 0 && chunkDoc.passages.length > 0) {
    matchedPassages.push({
      passage: chunkDoc.passages[0],
      score: Math.max(0.1, score * 0.2),
      matchedTerms: [],
    });
  }

  return {
    chunk: chunkDoc.chunk,
    score: Math.round(score * 1000) / 1000,
    matchedFields: Array.from(matchedFields),
    matchedTerms: Array.from(matchedTerms),
    matchedPassages,
  };
}

function makeCitationFromPassage(
  session: ListenSession,
  chunkId: string,
  chunkTitle: string,
  passage: TranscriptPassage,
  score: number,
): ListenSourceCitation {
  const cleanExcerpt = passage.text.trim().replace(/\s+/g, ' ');
  const excerpt = cleanExcerpt.length > 260 ? `${cleanExcerpt.slice(0, 257).trimEnd()}...` : cleanExcerpt;
  return {
    citationId: `${session.sessionId}:${chunkId}:${passage.passageId}`,
    sessionId: session.sessionId,
    sessionTitle: session.title,
    sessionType: session.type,
    chunkId,
    chunkTitle,
    passageId: passage.passageId,
    segmentId: passage.segmentId || undefined,
    startMs: passage.startMs,
    endMs: passage.endMs,
    timestampLabel: formatTimestampMmSs(passage.startMs),
    excerpt,
    confidence: passage.confidence,
    ...(passage.speakerLabel ? { speakerLabel: passage.speakerLabel } : {}),
    score,
  };
}

// ---------------------------------------------------------------------------
// Hybrid Search Execution Across All 3 Retrieval Scopes
// ---------------------------------------------------------------------------

export function searchListenIndex(
  index: ListenSearchIndex,
  queryText: string,
  options: ListenSearchOptions = {},
): ListenSearchResponse {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const timeZone = options.timeZone ?? 'UTC';
  const parsedNow = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();

  const analysis = analyzeListenQuery(queryText, { nowIso, timeZone });
  const scope: ListenRetrievalScope = options.scope ?? { mode: 'global' };
  const maxSessions = Math.max(1, options.maxSessions ?? 5);
  const maxChunksPerSession = Math.max(1, options.maxChunksPerSession ?? 4);
  const maxPassagesPerChunk = Math.max(1, options.maxPassagesPerChunk ?? 3);

  const pinnedSessionId =
    scope.mode === 'contextual' ? scope.pinnedSessionId?.trim() || null : null;

  const hits: ListenSearchHit[] = [];

  for (const doc of index.sessions) {
    const { session } = doc;
    if (scope.userId && session.userId !== scope.userId) {
      continue;
    }
    if (scope.mode === 'session' && session.sessionId !== scope.sessionId) {
      continue;
    }

    let keywordScore = 0;
    let phraseScore = 0;
    let semanticScore = 0;
    const matchedFields = new Set<string>();
    const matchedQueryTokens = new Set<string>();

    for (const field of doc.fields) {
      for (const token of analysis.tokens) {
        const idf = index.idfByTerm.get(token) ?? 1;
        const res = scoreTermInField(token, field, idf, 32);
        if (res.exactScore > 0) {
          if (res.stemMatch) {
            semanticScore += res.exactScore;
          } else {
            keywordScore += res.exactScore;
          }
          matchedFields.add(field.field);
          matchedQueryTokens.add(token);
        }
      }
      for (const phrase of analysis.phrases) {
        if (field.lower.includes(phrase)) {
          phraseScore += 2.4 * field.weight;
          matchedFields.add(field.field);
        }
      }
      for (const concept of analysis.expandedConcepts) {
        if (field.termCounts.has(concept)) {
          semanticScore += 0.5 * field.weight;
          matchedFields.add(field.field);
        }
      }
    }

    const chunkMatches = doc.chunks.map((c) =>
      scoreChunkDoc(c, analysis, index.idfByTerm, maxPassagesPerChunk),
    );
    for (const cm of chunkMatches) {
      for (const f of cm.matchedFields) matchedFields.add(f);
      for (const t of cm.matchedTerms) matchedQueryTokens.add(t);
    }

    chunkMatches.sort((a, b) => b.score - a.score || a.chunk.index - b.chunk.index);
    const bestChunkScore = chunkMatches.slice(0, 2).reduce((sum, c) => sum + c.score, 0);
    keywordScore += bestChunkScore * 0.85;

    // Also score orphan passages (e.g. partial session still being chunked)
    const orphanMatches = scorePassagesForQuery(doc.orphanPassages, analysis, index.idfByTerm);
    if (orphanMatches.length > 0) {
      keywordScore += orphanMatches[0].score * 0.9;
      matchedFields.add('session.transcript');
      for (const t of orphanMatches[0].matchedTerms) matchedQueryTokens.add(t);
    }

    // Temporal scoring
    let temporalScore = 0;
    if (analysis.temporalWindow) {
      const { startMs, endMs } = analysis.temporalWindow;
      if (doc.startedAtMs >= startMs && doc.startedAtMs <= endMs) {
        temporalScore = 7.5;
        matchedFields.add('session.startedAt');
      } else {
        // Outside explicit date filter: penalize strongly unless session is pinned
        temporalScore = pinnedSessionId === session.sessionId ? 0 : -6.0;
      }
    }

    // Session type & intent bonus
    if (analysis.sessionTypes.includes(session.type)) {
      semanticScore += 2.4;
      matchedFields.add('session.type');
    }
    if (analysis.intentTags.includes('decisions') && session.decisions.length > 0) {
      semanticScore += 1.4;
    }
    if (analysis.intentTags.includes('action_items') && session.actionItems.length > 0) {
      semanticScore += 1.4;
    }

    // Smooth recency decay (0..1.5)
    const ageDays = Math.max(0, (nowMs - doc.startedAtMs) / 86_400_000);
    const recencyScore = Math.round((1.5 / (1 + ageDays * 0.15)) * 1000) / 1000;

    // Pin boost when discussing a selected session
    const pinBoost =
      scope.mode === 'session' || pinnedSessionId === session.sessionId ? 12 : 0;

    const totalScore =
      keywordScore + phraseScore + semanticScore + temporalScore + recencyScore + pinBoost;

    // Gate irrelevant sessions out in global/contextual modes
    if (scope.mode === 'global') {
      const hasQueryConstraints =
        analysis.tokens.length > 0 ||
        Boolean(analysis.temporalWindow) ||
        analysis.sessionTypes.length > 0;
      if (hasQueryConstraints) {
        const hasKeywordOrTemporal =
          matchedQueryTokens.size > 0 ||
          phraseScore > 0 ||
          semanticScore > 0 ||
          temporalScore > 0;
        if (!hasKeywordOrTemporal || totalScore <= 0) {
          continue;
        }
      }
    } else if (scope.mode === 'contextual') {
      const isPinned = pinnedSessionId === session.sessionId;
      if (!isPinned) {
        const threshold = options.minContextualScore ?? (analysis.isExplicitSessionRecall ? 2.8 : 4.6);
        const hasSignal =
          matchedQueryTokens.size > 0 || phraseScore > 0 || temporalScore > 0;
        if (!hasSignal || totalScore < threshold) {
          continue;
        }
      }
    }

    const selectedChunks = chunkMatches
      .filter((cm, idx) => cm.score > 0 || idx < (scope.mode === 'session' || pinnedSessionId === session.sessionId ? 2 : 0))
      .slice(0, maxChunksPerSession);

    const citations: ListenSourceCitation[] = [];
    const seenPassageIds = new Set<string>();
    for (const cm of selectedChunks) {
      for (const pm of cm.matchedPassages) {
        if (seenPassageIds.has(pm.passage.passageId)) continue;
        seenPassageIds.add(pm.passage.passageId);
        citations.push(
          makeCitationFromPassage(
            session,
            cm.chunk.chunkId,
            cm.chunk.structured?.title || cm.chunk.title,
            pm.passage,
            Math.round((cm.score + pm.score) * 1000) / 1000,
          ),
        );
      }
    }

    for (const om of orphanMatches.slice(0, 2)) {
      if (seenPassageIds.has(om.passage.passageId)) continue;
      seenPassageIds.add(om.passage.passageId);
      citations.push(
        makeCitationFromPassage(
          session,
          'session_transcript',
          session.title,
          om.passage,
          Math.round(om.score * 1000) / 1000,
        ),
      );
    }

    hits.push({
      session,
      score: Math.round(totalScore * 1000) / 1000,
      scoreBreakdown: {
        keywordScore: Math.round(keywordScore * 1000) / 1000,
        phraseScore: Math.round(phraseScore * 1000) / 1000,
        semanticScore: Math.round(semanticScore * 1000) / 1000,
        temporalScore: Math.round(temporalScore * 1000) / 1000,
        recencyScore,
      },
      matchedFields: Array.from(matchedFields),
      topChunks: selectedChunks,
      citations,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.session.startedAt.localeCompare(a.session.startedAt));
  const boundedHits = hits.slice(0, maxSessions);
  const allCitations = boundedHits.flatMap((h) => h.citations);

  return {
    analysis,
    hits: boundedHits,
    citations: allCitations,
  };
}

export function searchListenMemory(
  data: {
    sessions: readonly ListenSession[];
    chunks: readonly StoredContextualChunkRecord[];
    passages: readonly TranscriptPassage[];
  },
  queryText: string,
  options: ListenSearchOptions = {},
): ListenSearchResponse {
  const index = createListenSearchIndex(data);
  return searchListenIndex(index, queryText, options);
}
