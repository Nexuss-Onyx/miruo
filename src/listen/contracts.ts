/**
 * MIRUO Listen — Foundational Domain Contracts, Hierarchical Schemas & Validators
 * Phase 1 (L1): Pure TypeScript, browser-safe contracts across the 5-level Listen hierarchy:
 *   Level 1: Original Audio Segments (AudioSegmentRecord)
 *   Level 2: Complete Transcript Passages (TranscriptPassage)
 *   Level 3: Contextual Chunks (ContextualChunk)
 *   Level 4: Structured Chunk Memory (StructuredChunkMemory)
 *   Level 5: Session Memory (ListenSession)
 */

// ---------------------------------------------------------------------------
// Model Policy Constants
// ---------------------------------------------------------------------------

/** Exclusive model for all Listen live streaming transcription and segment backfill. */
export const LISTEN_TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe-live' as const;
export const LISTEN_TRANSCRIPTION_TPM_LIMIT = 20_000 as const;
export const LISTEN_PROHIBITED_TRANSCRIPTION_MODELS = ['gemini-3.5-transcribe'] as const;

// ---------------------------------------------------------------------------
// Frozen Enums & Union Types
// ---------------------------------------------------------------------------

export const LISTEN_SESSION_TYPES = ['meeting', 'lecture', 'conversation', 'other'] as const;
export type ListenSessionType = (typeof LISTEN_SESSION_TYPES)[number];

export const LISTEN_PROCESSING_STATUSES = [
  'recording',
  'transcribing',
  'structuring',
  'finalizing',
  'ready',
  'partial',
] as const;
export type ListenProcessingStatus = (typeof LISTEN_PROCESSING_STATUSES)[number];

export const LISTEN_TASK_STATUSES = ['pending', 'running', 'completed', 'failed'] as const;
export type ListenTaskStatus = (typeof LISTEN_TASK_STATUSES)[number];

export const LISTEN_CONFIDENCE_LEVELS = ['high', 'medium', 'low', 'uncertain'] as const;
export type ListenConfidenceLevel = (typeof LISTEN_CONFIDENCE_LEVELS)[number];

export const LISTEN_ATTRIBUTION_MODES = ['explicit', 'inferred', 'unresolved'] as const;
export type ListenAttributionMode = (typeof LISTEN_ATTRIBUTION_MODES)[number];

export const LISTEN_AUDIO_RETENTION_POLICIES = [
  'retain_indefinitely',
  'retain_90_days',
  'retain_30_days',
  'transcript_only_after_processing',
] as const;
export type ListenAudioRetentionPolicy = (typeof LISTEN_AUDIO_RETENTION_POLICIES)[number];

// ---------------------------------------------------------------------------
// Deterministic IDs
// ---------------------------------------------------------------------------

export const LISTEN_ID_PREFIXES = {
  session: 'lsn_sess',
  segment: 'lsn_seg',
  passage: 'lsn_pas',
  chunk: 'lsn_chk',
  bookmark: 'lsn_bm',
  annotation: 'lsn_ann',
} as const;

export type ListenIdKind = keyof typeof LISTEN_ID_PREFIXES;

function fnv1aHash36(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(6, '0');
}

export function createListenDeterministicId(kind: ListenIdKind, seed: string): string {
  const prefix = LISTEN_ID_PREFIXES[kind];
  const normalized = seed.trim();
  if (!normalized) {
    throw new Error(`Cannot create ${prefix}_* ID from empty seed.`);
  }
  return `${prefix}_${fnv1aHash36(`${kind}:${normalized}`)}`;
}

export function createListenId(kind: ListenIdKind, seed?: string): string {
  if (seed && seed.trim()) {
    return createListenDeterministicId(kind, seed);
  }
  const prefix = LISTEN_ID_PREFIXES[kind];
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${timePart}_${randPart}`;
}

export function isValidListenId(id: unknown, kind?: ListenIdKind): id is string {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed) return false;
  if (kind) {
    const prefix = `${LISTEN_ID_PREFIXES[kind]}_`;
    return trimmed.startsWith(prefix) && trimmed.length > prefix.length;
  }
  return Object.values(LISTEN_ID_PREFIXES).some(
    (prefix) => trimmed.startsWith(`${prefix}_`) && trimmed.length > prefix.length + 1,
  );
}

// ---------------------------------------------------------------------------
// State Machines & Transition Guards
// ---------------------------------------------------------------------------

export const LISTEN_PROCESSING_TRANSITIONS: Record<
  ListenProcessingStatus,
  readonly ListenProcessingStatus[]
> = {
  recording: ['recording', 'transcribing', 'structuring', 'finalizing', 'partial'],
  transcribing: ['transcribing', 'structuring', 'finalizing', 'ready', 'partial'],
  structuring: ['structuring', 'finalizing', 'ready', 'partial'],
  finalizing: ['finalizing', 'ready', 'partial'],
  ready: ['ready', 'structuring', 'finalizing', 'partial'],
  partial: ['partial', 'transcribing', 'structuring', 'finalizing', 'ready'],
};

export function canTransitionListenStatus(
  from: ListenProcessingStatus,
  to: ListenProcessingStatus,
): boolean {
  const allowed = LISTEN_PROCESSING_TRANSITIONS[from];
  return Array.isArray(allowed) ? allowed.includes(to) : false;
}

export function assertListenStatusTransition(
  from: ListenProcessingStatus,
  to: ListenProcessingStatus,
): ListenProcessingStatus {
  if (!canTransitionListenStatus(from, to)) {
    throw new Error(`Invalid Listen processing status transition: "${from}" -> "${to}".`);
  }
  return to;
}

export const LISTEN_TASK_TRANSITIONS: Record<ListenTaskStatus, readonly ListenTaskStatus[]> = {
  pending: ['pending', 'running', 'completed', 'failed'],
  running: ['running', 'completed', 'failed', 'pending'],
  completed: ['completed', 'pending'],
  failed: ['failed', 'pending', 'running'],
};

export function canTransitionListenTaskStatus(
  from: ListenTaskStatus,
  to: ListenTaskStatus,
): boolean {
  const allowed = LISTEN_TASK_TRANSITIONS[from];
  return Array.isArray(allowed) ? allowed.includes(to) : false;
}

export function deriveListenSessionStatus(params: {
  isRecording: boolean;
  pendingTranscriptionCount: number;
  failedTranscriptionCount: number;
  pendingChunkCount: number;
  failedChunkCount: number;
  isFinalizing?: boolean;
  hasCompletedSynthesis: boolean;
}): ListenProcessingStatus {
  if (params.isRecording) {
    return 'recording';
  }
  if (params.failedTranscriptionCount > 0 || params.failedChunkCount > 0) {
    return 'partial';
  }
  if (params.pendingTranscriptionCount > 0) {
    return 'transcribing';
  }
  if (params.pendingChunkCount > 0) {
    return 'structuring';
  }
  if (params.isFinalizing) {
    return 'finalizing';
  }
  return params.hasCompletedSynthesis ? 'ready' : 'partial';
}

// ---------------------------------------------------------------------------
// Privacy & Speaker Label Helpers
// ---------------------------------------------------------------------------

const ANONYMOUS_SPEAKER_PATTERN = /^Speaker\s+(\d{1,3}|[A-Z])$/i;

/**
 * Enforces Spec Section 9: diarization distinguishes speakers without
 * attempting voice-based real-world identity inference.
 */
export function sanitizeSpeakerLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(ANONYMOUS_SPEAKER_PATTERN);
  if (match) {
    return `Speaker ${match[1].toUpperCase()}`;
  }
  // Numeric shorthand such as "1" or "2"
  if (/^\d{1,3}$/.test(trimmed)) {
    return `Speaker ${trimmed}`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 5-Level Listen Hierarchy Interfaces
// ---------------------------------------------------------------------------

/** Level 1 — Original Audio Technical Segment */
export interface AudioSegmentRecord {
  segId: string;
  sessionId: string;
  index: number;
  startMs: number;
  endMs: number;
  mimeType: string;
  byteLength: number;
  checksum: string;
  storageKey: string;
  transcriptionStatus: ListenTaskStatus;
  retryCount: number;
  createdAt?: string;
}

/** Level 2 — Complete Chronological Transcript Passage */
export interface TranscriptPassage {
  passageId: string;
  sessionId: string;
  segmentId: string;
  startMs: number;
  endMs: number;
  speakerLabel?: string;
  text: string;
  rawText: string;
  userEdited: boolean;
  confidence: ListenConfidenceLevel;
  createdAt: string;
}

/** Level 3 — Semantically Coherent Contextual Chunk */
export interface ContextualChunk {
  chunkId: string;
  sessionId: string;
  index: number;
  title: string;
  startMs: number;
  endMs: number;
  passageIds: string[];
  segmentIds: string[];
  transcript: string;
  status: ListenTaskStatus;
  retryCount: number;
  overlapPassageIds?: string[];
}

export interface ListenTimestampReference {
  passageId: string;
  segmentId?: string;
  startMs: number;
  endMs: number;
  excerpt?: string;
}

export interface ListenAttributedEntry {
  text: string;
  attribution: ListenAttributionMode;
  confidence: ListenConfidenceLevel;
  references: ListenTimestampReference[];
}

export interface ListenActionItem {
  description: string;
  ownerLabel?: string;
  dueHint?: string;
  attribution: ListenAttributionMode;
  confidence: ListenConfidenceLevel;
  references: ListenTimestampReference[];
}

export interface ListenHighlight {
  label: string;
  quote: string;
  reason?: string;
  attribution: ListenAttributionMode;
  confidence: ListenConfidenceLevel;
  references: ListenTimestampReference[];
}

/** Level 4 — Structured Chunk Memory */
export interface StructuredChunkMemory {
  chunkId: string;
  sessionId?: string;
  title: string;
  summary: string;
  keyPoints: string[];
  topics: string[];
  entities: string[];
  facts: ListenAttributedEntry[];
  decisions: ListenAttributedEntry[];
  actionItems: ListenActionItem[];
  questions: string[];
  highlights: ListenHighlight[];
  explicitVsInferred: ListenAttributedEntry[];
  references: ListenTimestampReference[];
  uncertainNotes?: string[];
  generatedAt?: string;
}

export interface ListenBookmark {
  bookmarkId: string;
  sessionId: string;
  timestampMs: number;
  label: string;
  passageId?: string;
  createdAt: string;
}

export interface ListenAnnotation {
  annotationId: string;
  sessionId: string;
  chunkId?: string;
  passageId?: string;
  timestampMs?: number;
  text: string;
  createdAt: string;
  updatedAt: string;
}

/** Level 5 — Overall Session Memory & Governance Record */
export interface ListenSession {
  sessionId: string;
  userId: string;
  title: string;
  type: ListenSessionType;
  status: ListenProcessingStatus;
  startedAt: string;
  endedAt: string | null;
  activeDurationMs: number;
  audioRetentionPolicy: ListenAudioRetentionPolicy;
  consentConfirmedAt: string;
  chunkIds: string[];
  overview: string;
  summary: string;
  mainTopics: string[];
  importantDiscussions: string[];
  findings: string[];
  decisions: ListenAttributedEntry[];
  actionItems: ListenActionItem[];
  questions: string[];
  bookmarks: ListenBookmark[];
  annotations: ListenAnnotation[];
  pendingTasksCount: number;
  failedTasksCount: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Smart Initial Title Helper
// ---------------------------------------------------------------------------

const SESSION_TYPE_LABELS: Record<ListenSessionType, string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Session',
};

export function formatListenTimestampTitle(startedAtIso: string): string {
  const parsedDate = new Date(startedAtIso);
  if (Number.isNaN(parsedDate.getTime())) {
    return startedAtIso.slice(0, 19).replace('T', ' ') || 'Session';
  }
  const yyyy = parsedDate.getFullYear();
  const mm = String(parsedDate.getMonth() + 1).padStart(2, '0');
  const dd = String(parsedDate.getDate()).padStart(2, '0');
  const hh = String(parsedDate.getHours()).padStart(2, '0');
  const min = String(parsedDate.getMinutes()).padStart(2, '0');
  const sec = String(parsedDate.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function buildInitialListenSessionTitle(
  type: ListenSessionType,
  startedAtIso: string,
  topicHint?: string,
): string {
  const typeLabel = SESSION_TYPE_LABELS[type] ?? 'Session';
  const parsedDate = new Date(startedAtIso);
  const dateLabel = Number.isNaN(parsedDate.getTime())
    ? 'Today'
    : parsedDate.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      });
  const cleanHint = typeof topicHint === 'string' ? topicHint.trim().replace(/\s+/g, ' ') : '';
  if (cleanHint) {
    const truncated = cleanHint.length > 48 ? `${cleanHint.slice(0, 45).trim()}...` : cleanHint;
    return `${typeLabel}: ${truncated} (${dateLabel})`;
  }
  return formatListenTimestampTitle(startedAtIso);
}

// ---------------------------------------------------------------------------
// Runtime Sanitizers & Validators for Untrusted LLM JSON Outputs
// ---------------------------------------------------------------------------

export type ListenValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

export interface ProposedContextBoundary {
  title: string;
  passageIds: string[];
  overlapPassageIds: string[];
  boundaryReason: string;
  startMs: number;
  endMs: number;
}

export interface ContextSegmentationProposal {
  boundaries: ProposedContextBoundary[];
}

export interface SessionSynthesisProposal {
  suggestedTitle: string;
  overview: string;
  summary: string;
  mainTopics: string[];
  importantDiscussions: string[];
  findings: string[];
  decisions: ListenAttributedEntry[];
  actionItems: ListenActionItem[];
  questions: string[];
  referencedChunkIds: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen = 2000): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function cleanStringArray(value: unknown, maxItems = 32, maxLen = 400): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const cleaned = cleanString(item, maxLen);
    if (!cleaned) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function normalizeListenConfidence(
  raw: unknown,
  fallback: ListenConfidenceLevel = 'medium',
): ListenConfidenceLevel {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as ListenConfidenceLevel;
    if (LISTEN_CONFIDENCE_LEVELS.includes(lower)) {
      return lower;
    }
  }
  return fallback;
}

export function normalizeListenAttribution(
  raw: unknown,
  confidence: ListenConfidenceLevel,
): ListenAttributionMode {
  let mode: ListenAttributionMode = 'inferred';
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as ListenAttributionMode;
    if (LISTEN_ATTRIBUTION_MODES.includes(lower)) {
      mode = lower;
    }
  }
  // Guardrail (Spec 4.2 & 4.5): uncertain source material must never silently
  // become an explicitly asserted fact.
  if (confidence === 'uncertain' && mode === 'explicit') {
    return 'unresolved';
  }
  return mode;
}

function sanitizeTimestampReferences(
  raw: unknown,
  fallbackStartMs = 0,
  fallbackEndMs = 0,
  validPassageIds?: ReadonlySet<string>,
): ListenTimestampReference[] {
  if (!Array.isArray(raw)) return [];
  const refs: ListenTimestampReference[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const passageId = cleanString(item.passageId, 96);
    if (!passageId) continue;
    if (validPassageIds && validPassageIds.size > 0 && !validPassageIds.has(passageId)) {
      continue;
    }
    const rawStart = typeof item.startMs === 'number' && Number.isFinite(item.startMs) ? item.startMs : fallbackStartMs;
    const rawEnd = typeof item.endMs === 'number' && Number.isFinite(item.endMs) ? item.endMs : Math.max(rawStart, fallbackEndMs);
    const startMs = Math.max(0, Math.round(rawStart));
    const endMs = Math.max(startMs, Math.round(rawEnd));
    const segmentId = cleanString(item.segmentId, 96) || undefined;
    const excerpt = cleanString(item.excerpt, 320) || undefined;
    refs.push({
      passageId,
      ...(segmentId ? { segmentId } : {}),
      startMs,
      endMs,
      ...(excerpt ? { excerpt } : {}),
    });
    if (refs.length >= 24) break;
  }
  return refs;
}

function sanitizeAttributedEntries(
  raw: unknown,
  fallbackStartMs = 0,
  fallbackEndMs = 0,
  validPassageIds?: ReadonlySet<string>,
  hasUncertainPassages = false,
): ListenAttributedEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ListenAttributedEntry[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = cleanString(item, 600);
      if (!text) continue;
      const confidence: ListenConfidenceLevel = hasUncertainPassages ? 'uncertain' : 'medium';
      entries.push({
        text,
        attribution: hasUncertainPassages ? 'unresolved' : 'inferred',
        confidence,
        references: [],
      });
      continue;
    }
    if (!isPlainObject(item)) continue;
    const text = cleanString(item.text, 600);
    if (!text) continue;
    const rawConfidence = normalizeListenConfidence(
      item.confidence,
      hasUncertainPassages ? 'uncertain' : 'medium',
    );
    const confidence: ListenConfidenceLevel =
      hasUncertainPassages && rawConfidence === 'high' ? 'uncertain' : rawConfidence;
    const attribution = normalizeListenAttribution(item.attribution, confidence);
    const references = sanitizeTimestampReferences(
      item.references,
      fallbackStartMs,
      fallbackEndMs,
      validPassageIds,
    );
    entries.push({ text, attribution, confidence, references });
    if (entries.length >= 24) break;
  }
  return entries;
}

function sanitizeActionItems(
  raw: unknown,
  fallbackStartMs = 0,
  fallbackEndMs = 0,
  validPassageIds?: ReadonlySet<string>,
  hasUncertainPassages = false,
): ListenActionItem[] {
  if (!Array.isArray(raw)) return [];
  const items: ListenActionItem[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const description = cleanString(entry, 500);
      if (!description) continue;
      items.push({
        description,
        attribution: hasUncertainPassages ? 'unresolved' : 'inferred',
        confidence: hasUncertainPassages ? 'uncertain' : 'medium',
        references: [],
      });
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const description = cleanString(entry.description ?? entry.text, 500);
    if (!description) continue;
    const rawConfidence = normalizeListenConfidence(
      entry.confidence,
      hasUncertainPassages ? 'uncertain' : 'medium',
    );
    const confidence: ListenConfidenceLevel =
      hasUncertainPassages && rawConfidence === 'high' ? 'uncertain' : rawConfidence;
    const attribution = normalizeListenAttribution(entry.attribution, confidence);
    const ownerLabel = sanitizeSpeakerLabel(entry.ownerLabel) ?? (cleanString(entry.ownerLabel, 80) || undefined);
    const dueHint = cleanString(entry.dueHint, 120) || undefined;
    const references = sanitizeTimestampReferences(
      entry.references,
      fallbackStartMs,
      fallbackEndMs,
      validPassageIds,
    );
    items.push({
      description,
      ...(ownerLabel ? { ownerLabel } : {}),
      ...(dueHint ? { dueHint } : {}),
      attribution,
      confidence,
      references,
    });
    if (items.length >= 24) break;
  }
  return items;
}

function sanitizeHighlights(
  raw: unknown,
  fallbackStartMs = 0,
  fallbackEndMs = 0,
  validPassageIds?: ReadonlySet<string>,
  hasUncertainPassages = false,
): ListenHighlight[] {
  if (!Array.isArray(raw)) return [];
  const highlights: ListenHighlight[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const label = cleanString(item.label ?? item.title, 180);
    const quote = cleanString(item.quote ?? item.excerpt ?? item.text, 600);
    if (!label && !quote) continue;
    const rawConfidence = normalizeListenConfidence(
      item.confidence,
      hasUncertainPassages ? 'uncertain' : 'medium',
    );
    const confidence: ListenConfidenceLevel =
      hasUncertainPassages && rawConfidence === 'high' ? 'uncertain' : rawConfidence;
    const attribution = normalizeListenAttribution(item.attribution, confidence);
    const reason = cleanString(item.reason, 300) || undefined;
    const references = sanitizeTimestampReferences(
      item.references,
      fallbackStartMs,
      fallbackEndMs,
      validPassageIds,
    );
    highlights.push({
      label: label || 'Key moment',
      quote: quote || label,
      ...(reason ? { reason } : {}),
      attribution,
      confidence,
      references,
    });
    if (highlights.length >= 16) break;
  }
  return highlights;
}

export function validateContextSegmentationProposal(
  payload: unknown,
  validPassageIds?: ReadonlySet<string>,
): ListenValidationResult<ContextSegmentationProposal> {
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['Segmentation payload must be a JSON object.'] };
  }
  if (!Array.isArray(payload.boundaries) || payload.boundaries.length === 0) {
    return { ok: false, errors: ['Segmentation payload requires a non-empty boundaries array.'] };
  }

  const errors: string[] = [];
  const boundaries: ProposedContextBoundary[] = [];

  payload.boundaries.forEach((rawBoundary, idx) => {
    if (!isPlainObject(rawBoundary)) {
      errors.push(`Boundary at index ${idx} must be an object.`);
      return;
    }
    const title = cleanString(rawBoundary.title, 180);
    if (!title) {
      errors.push(`Boundary at index ${idx} is missing a non-empty title.`);
      return;
    }
    const passageIds = cleanStringArray(rawBoundary.passageIds, 500, 96).filter((id) =>
      validPassageIds ? validPassageIds.has(id) : true,
    );
    if (passageIds.length === 0) {
      errors.push(`Boundary "${title}" must reference at least one valid passageId.`);
      return;
    }
    const overlapPassageIds = cleanStringArray(rawBoundary.overlapPassageIds, 64, 96).filter((id) =>
      validPassageIds ? validPassageIds.has(id) : true,
    );
    const boundaryReason = cleanString(rawBoundary.boundaryReason, 300) || 'Topic continuity boundary';
    const rawStart =
      typeof rawBoundary.startMs === 'number' && Number.isFinite(rawBoundary.startMs)
        ? Math.max(0, Math.round(rawBoundary.startMs))
        : 0;
    const rawEnd =
      typeof rawBoundary.endMs === 'number' && Number.isFinite(rawBoundary.endMs)
        ? Math.max(rawStart, Math.round(rawBoundary.endMs))
        : rawStart;

    if (
      typeof rawBoundary.startMs === 'number' &&
      typeof rawBoundary.endMs === 'number' &&
      rawBoundary.endMs < rawBoundary.startMs
    ) {
      errors.push(`Boundary "${title}" has endMs < startMs.`);
      return;
    }

    boundaries.push({
      title,
      passageIds,
      overlapPassageIds,
      boundaryReason,
      startMs: rawStart,
      endMs: rawEnd,
    });
  });

  if (errors.length > 0 || boundaries.length === 0) {
    return {
      ok: false,
      errors: errors.length > 0 ? errors : ['No valid contextual boundaries were produced.'],
    };
  }

  return { ok: true, value: { boundaries } };
}

export function validateStructuredChunkProposal(
  payload: unknown,
  chunk: Pick<ContextualChunk, 'chunkId' | 'sessionId' | 'startMs' | 'endMs' | 'passageIds'>,
  options: { hasUncertainPassages?: boolean } = {},
): ListenValidationResult<StructuredChunkMemory> {
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['Structured chunk payload must be a JSON object.'] };
  }

  const errors: string[] = [];
  const title = cleanString(payload.title, 200);
  const summary = cleanString(payload.summary, 2400);

  if (!title) {
    errors.push('Structured chunk payload requires a non-empty title.');
  }
  if (!summary) {
    errors.push('Structured chunk payload requires a non-empty summary.');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const validPassageSet = new Set(chunk.passageIds);
  const hasUncertain = Boolean(options.hasUncertainPassages);

  const facts = sanitizeAttributedEntries(
    payload.facts,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
    hasUncertain,
  );
  const decisions = sanitizeAttributedEntries(
    payload.decisions,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
    hasUncertain,
  );
  const actionItems = sanitizeActionItems(
    payload.actionItems,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
    hasUncertain,
  );
  const highlights = sanitizeHighlights(
    payload.highlights,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
    hasUncertain,
  );
  const explicitVsInferred = sanitizeAttributedEntries(
    payload.explicitVsInferred,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
    hasUncertain,
  );

  // Merge facts/decisions into explicitVsInferred if explicitVsInferred was omitted
  const combinedAttribution =
    explicitVsInferred.length > 0 ? explicitVsInferred : [...facts, ...decisions];

  const references = sanitizeTimestampReferences(
    payload.references,
    chunk.startMs,
    chunk.endMs,
    validPassageSet,
  );
  const fallbackReferences: ListenTimestampReference[] =
    references.length > 0
      ? references
      : chunk.passageIds.length > 0
        ? [
            {
              passageId: chunk.passageIds[0],
              startMs: chunk.startMs,
              endMs: chunk.endMs,
            },
          ]
        : [];

  const uncertainNotes = cleanStringArray(payload.uncertainNotes, 16, 400);

  return {
    ok: true,
    value: {
      chunkId: chunk.chunkId,
      sessionId: chunk.sessionId,
      title,
      summary,
      keyPoints: cleanStringArray(payload.keyPoints, 20, 400),
      topics: cleanStringArray(payload.topics, 16, 120),
      entities: cleanStringArray(payload.entities, 24, 160),
      facts,
      decisions,
      actionItems,
      questions: cleanStringArray(payload.questions, 20, 400),
      highlights,
      explicitVsInferred: combinedAttribution,
      references: fallbackReferences,
      ...(uncertainNotes.length > 0 ? { uncertainNotes } : {}),
      generatedAt: new Date().toISOString(),
    },
  };
}

export function validateSessionSynthesisProposal(
  payload: unknown,
  _sessionId: string,
  validChunkIds?: ReadonlySet<string>,
): ListenValidationResult<SessionSynthesisProposal> {
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['Session synthesis payload must be a JSON object.'] };
  }

  const errors: string[] = [];
  const overview = cleanString(payload.overview, 2000);
  const summary = cleanString(payload.summary, 4000);

  if (!overview) {
    errors.push('Session synthesis payload requires a non-empty overview.');
  }
  if (!summary) {
    errors.push('Session synthesis payload requires a non-empty summary.');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const suggestedTitle = cleanString(payload.suggestedTitle ?? payload.title, 180);
  const referencedChunkIds = cleanStringArray(payload.referencedChunkIds, 200, 96).filter((id) =>
    validChunkIds ? validChunkIds.has(id) : true,
  );

  return {
    ok: true,
    value: {
      suggestedTitle: suggestedTitle || 'Recorded Session',
      overview,
      summary,
      mainTopics: cleanStringArray(payload.mainTopics, 24, 120),
      importantDiscussions: cleanStringArray(payload.importantDiscussions, 24, 500),
      findings: cleanStringArray(payload.findings, 24, 500),
      decisions: sanitizeAttributedEntries(payload.decisions),
      actionItems: sanitizeActionItems(payload.actionItems),
      questions: cleanStringArray(payload.questions, 24, 400),
      referencedChunkIds,
    },
  };
}
