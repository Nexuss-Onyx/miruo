/**
 * MIRUO v2 Hierarchical Memory — Foundational Contracts & Runtime Validators
 * Phase 1: Pure TypeScript contracts, deterministic IDs, envelope sanitization,
 * Working Memory Workspace schemas, and 185K Context Budget policies.
 */

export const MEMORY_CATEGORIES = [
  'identity',
  'preferences',
  'goals',
  'projects',
  'relationships',
  'knowledge',
  'events_decisions',
  'insights',
  'open_loops',
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_RECORD_TYPES = [
  'episodic',
  'semantic',
  'profile',
  'preference',
  'insight',
  'open_loop',
] as const;

export type MemoryRecordType = (typeof MEMORY_RECORD_TYPES)[number];

export const MEMORY_STATUSES = [
  'active',
  'resolved',
  'superseded',
  'archived',
  'contested',
] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SENSITIVITIES = ['normal', 'private', 'restricted'] as const;

export type MemorySensitivity = (typeof MEMORY_SENSITIVITIES)[number];

export const RETENTION_POLICIES = ['ephemeral', 'session', 'standard', 'lifelong'] as const;

export type RetentionPolicy = (typeof RETENTION_POLICIES)[number];

export const PROVENANCE_TYPES = [
  'explicit_statement',
  'observed_event',
  'ai_inference',
] as const;

export type ProvenanceType = (typeof PROVENANCE_TYPES)[number];

export const RELATION_TYPES = [
  'belongs_to',
  'relates_to',
  'caused_by',
  'supersedes',
  'contradicts',
  'supports',
] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

export const TEMPORAL_GRANULARITIES = ['day', 'week', 'month', 'year'] as const;

export type TemporalGranularity = (typeof TEMPORAL_GRANULARITIES)[number];

export const CONSOLIDATION_STATUSES = ['pending', 'draft', 'reconciled'] as const;

export type ConsolidationStatus = (typeof CONSOLIDATION_STATUSES)[number];

export const ID_PREFIXES = {
  message: 'msg',
  episode: 'ep',
  memory: 'mem',
  entity: 'ent',
  temporal: 'temp',
  trace: 'trace',
} as const;

export type MemoryIdKind = keyof typeof ID_PREFIXES;

function fnv1aHash36(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(6, '0');
}

export function normalizeSlug(raw: string, fallback = 'item'): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 48) || fallback;
}

/**
 * Generates deterministic IDs when a deterministic seed is supplied,
 * enabling idempotent replays and traceable L0 -> L2 provenance.
 */
export function createDeterministicId(kind: MemoryIdKind, seed: string): string {
  const prefix = ID_PREFIXES[kind];
  const normalized = seed.trim();
  if (!normalized) {
    throw new Error(`Cannot create ${prefix}_* ID from empty seed.`);
  }
  if (kind === 'entity') {
    return `${prefix}_${normalizeSlug(normalized)}`;
  }
  return `${prefix}_${fnv1aHash36(`${kind}:${normalized}`)}`;
}

export function createPrefixedId(kind: MemoryIdKind, uniqueHint?: string): string {
  const prefix = ID_PREFIXES[kind];
  if (uniqueHint && uniqueHint.trim()) {
    return createDeterministicId(kind, uniqueHint);
  }
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${timePart}_${randPart}`;
}

export function isValidPrefixedId(id: string, kind?: MemoryIdKind): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed) return false;
  if (kind) {
    const prefix = `${ID_PREFIXES[kind]}_`;
    return trimmed.startsWith(prefix) && trimmed.length > prefix.length;
  }
  return Object.values(ID_PREFIXES).some(
    (prefix) => trimmed.startsWith(`${prefix}_`) && trimmed.length > prefix.length + 1,
  );
}

// ---------------------------------------------------------------------------
// L0 — Experience Archive
// ---------------------------------------------------------------------------

export type ExperienceChannel = 'chat' | 'live' | 'system';

export interface ExperienceRecord {
  id: string; // msg_* or ep_*
  sessionId: string;
  channel: ExperienceChannel;
  role: 'user' | 'assistant' | 'event';
  content: string;
  occurredAt: string; // ISO-8601 timestamp
  attachmentMeta?: {
    name: string;
    mimeType: string;
  };
  tags?: string[];
}

// ---------------------------------------------------------------------------
// L1 — Metadata Envelope & L2 — Knowledge Hierarchy Records
// ---------------------------------------------------------------------------

export interface TemporalSpan {
  occurred_at: string;
  recorded_at: string;
  valid_until: string | null;
}

export interface MemoryRelation {
  type: RelationType;
  target: string;
}

export interface MetadataEnvelope {
  id: string; // mem_*
  type: MemoryRecordType;
  category: MemoryCategory;
  subcategory: string;
  entities: string[];
  topics: string[];
  temporal: TemporalSpan;
  /** How impactful this record is in the user's life/context (0..1) — independent of confidence */
  importance: number;
  /** How strongly verified this detail is from evidence (0..1) — independent of importance */
  confidence: number;
  sensitivity: MemorySensitivity;
  status: MemoryStatus;
  /** Compact index description used for navigation (not full content replacement) */
  summary: string;
  parent_id: string | null;
  source_refs: string[]; // Authoritative L0 IDs (msg_* / ep_*)
  relations: MemoryRelation[];
  access_count: number;
  last_accessed_at: string | null;
  last_verified_at: string | null;
  supersedes: string | null;
  summary_ref: string | null;
  embedding_ref: string | null;
  retention_policy: RetentionPolicy;
  provenance_type: ProvenanceType;
}

export interface MemoryRecord {
  metadata: MetadataEnvelope;
  content: string;
  version: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Temporal Hierarchy Tree (Day -> Week -> Month -> Year)
// ---------------------------------------------------------------------------

export interface TemporalCoverage {
  message_count: number;
  episode_count: number;
  completeness_score: number; // 0..1
}

export interface TemporalNode {
  id: string; // temp_*
  granularity: TemporalGranularity;
  start_at: string;
  end_at: string;
  summary: string;
  topics: string[];
  entities: string[];
  key_decisions: string[];
  open_loop_refs: string[];
  child_refs: string[];
  evidence_refs: string[]; // Direct L0/episode refs to prevent summary-of-summary drift
  coverage: TemporalCoverage;
  consolidation_status: ConsolidationStatus;
  version: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// L3 — Working Memory Workspace (Components A, B, C, D)
// ---------------------------------------------------------------------------

export interface CoreMemoryComponent {
  profileSummary: string;
  communicationPreferences: string[];
  activeGoals: string[];
  activeProjects: string[];
  keyRelationships: string[];
  priorityOpenLoops: string[];
  recordRefs: string[];
  tokenEstimate: number;
}

export interface ManifestCategorySummary {
  category: MemoryCategory;
  totalCount: number;
  activeCount: number;
  recentlyChangedCount: number;
  topEntities: string[];
}

export interface ManifestTemporalInventory {
  day: number;
  week: number;
  month: number;
  year: number;
  latestDayAt: string | null;
}

export interface NavigationManifestComponent {
  categories: ManifestCategorySummary[];
  temporalInventory: ManifestTemporalInventory;
  activeEntityCount: number;
  unresolvedOpenLoops: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  tokenEstimate: number;
}

export interface SessionWorkingMemoryComponent {
  sessionId: string;
  topic: string;
  userIntent: string;
  activeEntities: string[];
  currentState: string;
  sessionDecisions: string[];
  unresolvedQuestions: string[];
  shortTermRefs: string[];
  updatedAt: string;
  tokenEstimate: number;
}

export interface RetrievedMemoryPayloadComponent {
  memories: MemoryRecord[];
  temporalNodes: TemporalNode[];
  evidenceRecords: ExperienceRecord[];
  tokenEstimate: number;
}

export interface WorkingMemoryWorkspace {
  sessionId: string;
  coreMemory: CoreMemoryComponent; // Component A
  navigationManifest: NavigationManifestComponent; // Component B
  sessionMemory: SessionWorkingMemoryComponent; // Component C
  retrievedPayload: RetrievedMemoryPayloadComponent; // Component D
}

// ---------------------------------------------------------------------------
// L4 — Context Budget Policy & Provider-Normalized Accounting
// ---------------------------------------------------------------------------

export interface ContextBudgetSlots {
  systemInstructions: number;
  coreMemory: number;
  navigationManifest: number;
  sessionMemory: number;
  recentConversation: number;
  retrievedMemories: number;
  outputReservation: number;
}

export interface ContextBudgetPolicy {
  hardCeilingTokens: number;
  normalOperatingTargetMin: number;
  normalOperatingTargetMax: number;
  deepRecallMaxRetrievedTokens: number;
  slots: ContextBudgetSlots;
}

export const DEFAULT_CONTEXT_BUDGET_POLICY: ContextBudgetPolicy = {
  hardCeilingTokens: 185_000,
  normalOperatingTargetMin: 25_000,
  normalOperatingTargetMax: 40_000,
  deepRecallMaxRetrievedTokens: 48_000,
  slots: {
    systemInstructions: 3_000,
    coreMemory: 3_000,
    navigationManifest: 2_000,
    sessionMemory: 2_000,
    recentConversation: 8_000,
    retrievedMemories: 10_000,
    outputReservation: 8_000,
  },
} as const;

export function getNominalAllocatedTokens(policy: ContextBudgetPolicy): number {
  const s = policy.slots;
  return (
    s.systemInstructions +
    s.coreMemory +
    s.navigationManifest +
    s.sessionMemory +
    s.recentConversation +
    s.retrievedMemories +
    s.outputReservation
  );
}

export interface ContextAllocationReport {
  policyCeiling: number;
  usedBreakdown: ContextBudgetSlots;
  totalEstimatedTokens: number;
  remainingHeadroom: number;
  deepRecallExpanded: boolean;
  droppedRecordIds: string[];
}

// ---------------------------------------------------------------------------
// Retrieval API & Observability Trace
// ---------------------------------------------------------------------------

export type QueryProfileType =
  | 'historical'
  | 'preference'
  | 'project_decision'
  | 'open_loop_check'
  | 'casual_banter'
  | 'general';

export interface RetrievalWeights {
  relevance: number; // w_r
  temporal: number; // w_t
  importance: number; // w_i
  confidence: number; // w_c
  freshness: number; // w_f
}

export interface RetrievalQuery {
  queryId: string;
  rawText: string;
  sessionId: string;
  profile: QueryProfileType;
  targetCategories?: MemoryCategory[];
  targetEntities?: string[];
  targetTopics?: string[];
  timeWindow?: {
    startAt?: string;
    endAt?: string;
  };
  includeSensitivities?: MemorySensitivity[];
  needsEvidence?: boolean;
  maxRecords?: number;
  now?: string;
}

export interface RetrievalScoreBreakdown {
  relevance: number;
  temporal: number;
  importance: number;
  confidence: number;
  freshness: number;
  total: number;
}

export interface RetrievalTraceEntry {
  memoryId: string;
  included: boolean;
  exclusionReason?: string;
  escalatedToEvidence: boolean;
  scores: RetrievalScoreBreakdown;
}

export interface RetrievalTrace {
  traceId: string;
  queryId: string;
  profile: QueryProfileType;
  weights: RetrievalWeights;
  scannedCount: number;
  filteredOutCount: number;
  selectedIds: string[];
  evidenceIdsLoaded: string[];
  entries: RetrievalTraceEntry[];
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Background Worker Proposal Contracts (Consumed by Phase 2 Controller & Phase 5)
// ---------------------------------------------------------------------------

export interface MemoryCommitProposal {
  id?: string;
  type: MemoryRecordType;
  category: MemoryCategory;
  subcategory: string;
  entities: string[];
  topics: string[];
  occurredAt: string;
  importance: number;
  confidence: number;
  sensitivity?: MemorySensitivity;
  status?: MemoryStatus;
  summary: string;
  content: string;
  parentId?: string | null;
  sourceRefs: string[];
  relations?: MemoryRelation[];
  supersedes?: string | null;
  retentionPolicy?: RetentionPolicy;
  provenanceType?: ProvenanceType;
}

export interface ExperienceExtractionProposal {
  sessionId: string;
  memories: MemoryCommitProposal[];
  resolvedLoopIds: string[];
  sessionUpdate?: Partial<
    Pick<
      SessionWorkingMemoryComponent,
      'topic' | 'userIntent' | 'activeEntities' | 'currentState' | 'sessionDecisions' | 'unresolvedQuestions'
    >
  >;
}

export interface TemporalConsolidationProposal {
  granularity: TemporalGranularity;
  start_at: string;
  end_at: string;
  summary: string;
  topics: string[];
  entities: string[];
  key_decisions: string[];
  open_loop_refs: string[];
  child_refs: string[];
  evidence_refs: string[];
}

export interface AuditFinding {
  kind: 'contradiction' | 'duplicate' | 'stale_open_loop' | 'broken_reference';
  severity: 'low' | 'medium' | 'high';
  affectedIds: string[];
  description: string;
  suggestedAction: 'supersede' | 'mark_contested' | 'resolve' | 'archive' | 'repair_ref';
  replacementId?: string;
}

// ---------------------------------------------------------------------------
// Runtime Schema Validation & Sanitization
// ---------------------------------------------------------------------------

export interface ValidationResult<T> {
  valid: boolean;
  errors: string[];
  sanitized?: T;
}

function clampUnitInterval(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
}

function normalizeStringList(items: unknown, slugify = false): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const val = slugify ? normalizeSlug(raw, '') : raw.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function isOneOf<T extends readonly string[]>(value: unknown, allowed: T): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function isIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  return !Number.isNaN(Date.parse(value));
}

export function validateMetadataEnvelope(raw: unknown): ValidationResult<MetadataEnvelope> {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Envelope must be an object.'] };
  }

  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!isValidPrefixedId(id, 'memory')) {
    errors.push('Invalid or missing mem_* envelope id.');
  }

  if (!isOneOf(obj.type, MEMORY_RECORD_TYPES)) {
    errors.push(`Invalid memory type: ${String(obj.type)}`);
  }

  if (!isOneOf(obj.category, MEMORY_CATEGORIES)) {
    errors.push(`Category must be one of the 9 controlled buckets; received ${String(obj.category)}`);
  }

  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  if (!summary) {
    errors.push('Metadata summary is required for index navigation.');
  }

  const sourceRefs = normalizeStringList(obj.source_refs, false);
  if (sourceRefs.length === 0) {
    errors.push('Metadata envelope must cite at least one authoritative L0 source_ref.');
  }

  const temporalRaw = (obj.temporal && typeof obj.temporal === 'object'
    ? obj.temporal
    : {}) as Record<string, unknown>;
  const nowIso = new Date().toISOString();
  const occurredAt = isIsoDateString(temporalRaw.occurred_at) ? temporalRaw.occurred_at : nowIso;
  const recordedAt = isIsoDateString(temporalRaw.recorded_at) ? temporalRaw.recorded_at : nowIso;
  const validUntil =
    temporalRaw.valid_until === null || temporalRaw.valid_until === undefined
      ? null
      : isIsoDateString(temporalRaw.valid_until)
        ? temporalRaw.valid_until
        : null;

  if (typeof obj.importance !== 'number' || Number.isNaN(obj.importance)) {
    errors.push('importance must be a numeric score between 0 and 1.');
  }
  if (typeof obj.confidence !== 'number' || Number.isNaN(obj.confidence)) {
    errors.push('confidence must be a numeric score between 0 and 1.');
  }

  const relationsRaw = Array.isArray(obj.relations) ? obj.relations : [];
  const relations: MemoryRelation[] = [];
  for (const rel of relationsRaw) {
    if (!rel || typeof rel !== 'object') continue;
    const r = rel as Record<string, unknown>;
    if (isOneOf(r.type, RELATION_TYPES) && typeof r.target === 'string' && r.target.trim()) {
      relations.push({ type: r.type, target: r.target.trim() });
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const sanitized: MetadataEnvelope = {
    id,
    type: obj.type as MemoryRecordType,
    category: obj.category as MemoryCategory,
    subcategory:
      typeof obj.subcategory === 'string' && obj.subcategory.trim()
        ? normalizeSlug(obj.subcategory)
        : 'general',
    entities: normalizeStringList(obj.entities, true),
    topics: normalizeStringList(obj.topics, true),
    temporal: {
      occurred_at: occurredAt,
      recorded_at: recordedAt,
      valid_until: validUntil,
    },
    importance: clampUnitInterval(obj.importance, 0.5),
    confidence: clampUnitInterval(obj.confidence, 0.5),
    sensitivity: isOneOf(obj.sensitivity, MEMORY_SENSITIVITIES) ? obj.sensitivity : 'normal',
    status: isOneOf(obj.status, MEMORY_STATUSES) ? obj.status : 'active',
    summary: summary.slice(0, 320),
    parent_id: typeof obj.parent_id === 'string' && obj.parent_id.trim() ? obj.parent_id.trim() : null,
    source_refs: sourceRefs,
    relations,
    access_count:
      typeof obj.access_count === 'number' && Number.isFinite(obj.access_count)
        ? Math.max(0, Math.trunc(obj.access_count))
        : 0,
    last_accessed_at: isIsoDateString(obj.last_accessed_at) ? obj.last_accessed_at : null,
    last_verified_at: isIsoDateString(obj.last_verified_at) ? obj.last_verified_at : null,
    supersedes:
      typeof obj.supersedes === 'string' && obj.supersedes.trim() ? obj.supersedes.trim() : null,
    summary_ref:
      typeof obj.summary_ref === 'string' && obj.summary_ref.trim() ? obj.summary_ref.trim() : null,
    embedding_ref:
      typeof obj.embedding_ref === 'string' && obj.embedding_ref.trim() ? obj.embedding_ref.trim() : null,
    retention_policy: isOneOf(obj.retention_policy, RETENTION_POLICIES)
      ? obj.retention_policy
      : 'standard',
    provenance_type: isOneOf(obj.provenance_type, PROVENANCE_TYPES)
      ? obj.provenance_type
      : 'observed_event',
  };

  return { valid: true, errors: [], sanitized };
}

export function sanitizeMemoryProposal(
  proposal: unknown,
  nowIso: string = new Date().toISOString(),
): ValidationResult<MemoryRecord> {
  const errors: string[] = [];
  if (!proposal || typeof proposal !== 'object') {
    return { valid: false, errors: ['Proposal must be an object.'] };
  }

  const p = proposal as Record<string, unknown>;
  const content = typeof p.content === 'string' ? p.content.trim() : '';
  const summary = typeof p.summary === 'string' ? p.summary.trim() : '';

  if (!content) {
    errors.push('Proposal content cannot be empty.');
  }
  if (!summary) {
    errors.push('Proposal summary cannot be empty.');
  }
  if (!isOneOf(p.category, MEMORY_CATEGORIES)) {
    errors.push(`Unsupported category: ${String(p.category)}`);
  }
  if (!isOneOf(p.type, MEMORY_RECORD_TYPES)) {
    errors.push(`Unsupported memory type: ${String(p.type)}`);
  }

  const sourceRefs = normalizeStringList(p.sourceRefs, false);
  if (sourceRefs.length === 0) {
    errors.push('Proposal must include at least one L0 sourceRef.');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const occurredAt = isIsoDateString(p.occurredAt) ? p.occurredAt : nowIso;
  const candidateId =
    typeof p.id === 'string' && isValidPrefixedId(p.id, 'memory')
      ? p.id.trim()
      : createDeterministicId(
          'memory',
          `${String(p.category)}:${summary}:${sourceRefs.join(',')}:${occurredAt}`,
        );

  const envelopeValidation = validateMetadataEnvelope({
    id: candidateId,
    type: p.type,
    category: p.category,
    subcategory: typeof p.subcategory === 'string' ? p.subcategory : 'general',
    entities: p.entities,
    topics: p.topics,
    temporal: {
      occurred_at: occurredAt,
      recorded_at: nowIso,
      valid_until: null,
    },
    importance: typeof p.importance === 'number' ? p.importance : 0.5,
    confidence: typeof p.confidence === 'number' ? p.confidence : 0.6,
    sensitivity: p.sensitivity,
    status: p.status ?? 'active',
    summary,
    parent_id: p.parentId ?? null,
    source_refs: sourceRefs,
    relations: p.relations ?? [],
    access_count: 0,
    last_accessed_at: null,
    last_verified_at: p.provenanceType === 'explicit_statement' ? nowIso : null,
    supersedes: p.supersedes ?? null,
    summary_ref: null,
    embedding_ref: null,
    retention_policy: p.retentionPolicy ?? 'standard',
    provenance_type: p.provenanceType ?? 'observed_event',
  });

  if (!envelopeValidation.valid || !envelopeValidation.sanitized) {
    return { valid: false, errors: envelopeValidation.errors };
  }

  return {
    valid: true,
    errors: [],
    sanitized: {
      metadata: envelopeValidation.sanitized,
      content,
      version: 1,
      updatedAt: nowIso,
    },
  };
}
