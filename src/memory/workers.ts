import { ThinkingLevel } from '@google/genai';
import {
  MEMORY_CATEGORIES,
  MEMORY_RECORD_TYPES,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  PROVENANCE_TYPES,
  RELATION_TYPES,
  RETENTION_POLICIES,
  TEMPORAL_GRANULARITIES,
  createDeterministicId,
  normalizeSlug,
  sanitizeMemoryProposal,
  type AuditFinding,
  type CoreMemoryComponent,
  type ExperienceRecord,
  type MemoryCategory,
  type MemoryCommitProposal,
  type MemoryRecord,
  type MemoryRecordType,
  type MemoryRelation,
  type MemorySensitivity,
  type MemoryStatus,
  type ProvenanceType,
  type QueryProfileType,
  type RelationType,
  type RetentionPolicy,
  type RetrievalQuery,
  type SessionWorkingMemoryComponent,
  type TemporalConsolidationProposal,
  type TemporalGranularity,
  type TemporalNode,
} from './contracts.js';
import {
  buildBackgroundWorkerSystemPrompt,
  loadBackgroundAgentPrompt,
} from './prompts.js';
import { understandRetrievalQuery } from './retriever.js';
import type { MemoryStoreSnapshot } from './store.js';
import {
  CHAT_TIER_MODELS,
  buildOrderedChatModelCandidates,
  createServerGenAIClient,
  discoverGenerateContentModels,
  extractFriendlyGeminiError,
  globalChatRouter,
  requireMiruoApiKey,
} from '../server/miruoApi.js';
import {
  estimateTextTokens,
  type TierModelConfig,
  type TieredRateAwareRouter,
} from '../../lucy-ai/src/lib/rateRouter.js';

export type BackgroundWorkerName =
  | 'experience_extractor'
  | 'taxonomy_manager'
  | 'metadata_manager'
  | 'consolidation_manager'
  | 'knowledge_synthesizer'
  | 'memory_retriever_planner'
  | 'integrity_auditor'
  | 'pue_signal_extractor'
  | 'pue_evidence_evaluator'
  | 'pue_pattern_consolidator';

export interface BackgroundLlmRequest {
  worker: BackgroundWorkerName;
  systemInstruction: string;
  userPrompt: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export type BackgroundLlmCaller = (request: BackgroundLlmRequest) => Promise<string>;

export interface WorkerRuntimeOptions {
  llmCaller?: BackgroundLlmCaller;
  router?: TieredRateAwareRouter;
  tiers?: readonly TierModelConfig[];
  nowIso?: string;
}

export interface ExtractedCandidate {
  type: MemoryRecordType;
  category?: MemoryCategory;
  subcategory?: string;
  entities?: string[];
  topics?: string[];
  occurredAt?: string;
  importance?: number;
  confidence?: number;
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

export interface ExperienceExtractorOutput {
  candidates: ExtractedCandidate[];
  resolvedLoopIds: string[];
  sessionUpdate?: Partial<
    Pick<
      SessionWorkingMemoryComponent,
      | 'topic'
      | 'userIntent'
      | 'activeEntities'
      | 'currentState'
      | 'sessionDecisions'
      | 'unresolvedQuestions'
    >
  >;
}

export interface TaxonomyAssignment {
  category: MemoryCategory;
  subcategory: string;
  entities: string[];
  topics: string[];
}

export interface KnowledgeSynthesisOutput {
  insightProposals: MemoryCommitProposal[];
  coreMemoryProposal: Omit<CoreMemoryComponent, 'tokenEstimate'>;
}

// ---------------------------------------------------------------------------
// JSON Parsing & Sanitization Helpers
// ---------------------------------------------------------------------------

export function extractJsonFromModelText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Background worker returned empty output.');
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(unfenced);
  } catch {
    // Attempt to locate outermost JSON object or array
    const objStart = unfenced.indexOf('{');
    const objEnd = unfenced.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      return JSON.parse(unfenced.slice(objStart, objEnd + 1));
    }
    const arrStart = unfenced.indexOf('[');
    const arrEnd = unfenced.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      return JSON.parse(unfenced.slice(arrStart, arrEnd + 1));
    }
    throw new Error('Background worker output was not valid JSON.');
  }
}

export function sanitizeNoInternalJargon(text: string): string {
  return text
    .replace(/\b(mem|msg|ep|temp|ent|trace)_[a-z0-9_]+\b/gi, '')
    .replace(/\b(working memory workspace|metadata envelope|retrieval trace|layer l[0-4]|l[0-4] layer)\b/gi, 'notes')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function clampScore(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
}

function isOneOf<T extends readonly string[]>(value: unknown, allowed: T): value is T[number] {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function normalizeStringArray(raw: unknown, slugify = false, maxItems = 12): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const val = slugify ? normalizeSlug(item, '') : item.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

function fallbackCategoryFromText(text: string): MemoryCategory {
  const lower = text.toLowerCase();
  if (/\b(prefer|favorite|like|dislike|tone|style|habit)\b/.test(lower)) return 'preferences';
  if (/\b(todo|pending|follow up|promise|need to|ship|finish|remember to)\b/.test(lower)) return 'open_loops';
  if (/\b(goal|ambition|aim|target|priority)\b/.test(lower)) return 'goals';
  if (/\b(project|architecture|roadmap|miruo|build|product|repo)\b/.test(lower)) return 'projects';
  if (/\b(friend|colleague|partner|team|wife|husband|mom|dad|manager)\b/.test(lower)) return 'relationships';
  if (/\b(decided|decision|chose|committed|happened|launched)\b/.test(lower)) return 'events_decisions';
  if (/\b(pattern|tendency|insight|always end up|recurring)\b/.test(lower)) return 'insights';
  if (/\b(my name|i am|i'm|born|live in|background)\b/.test(lower)) return 'identity';
  return 'knowledge';
}

function fallbackTypeFromCategory(category: MemoryCategory): MemoryRecordType {
  switch (category) {
    case 'preferences':
      return 'preference';
    case 'identity':
      return 'profile';
    case 'insights':
      return 'insight';
    case 'open_loops':
      return 'open_loop';
    case 'events_decisions':
      return 'episodic';
    default:
      return 'semantic';
  }
}

// ---------------------------------------------------------------------------
// Dedicated Background Gemini Router (500-RPD Flash Lite priority)
// ---------------------------------------------------------------------------

export async function invokeBackgroundStructuredWorker(
  request: BackgroundLlmRequest,
  options: WorkerRuntimeOptions = {},
): Promise<unknown> {
  if (options.llmCaller) {
    const raw = await options.llmCaller(request);
    return extractJsonFromModelText(raw);
  }

  const router = options.router ?? globalChatRouter;
  const tiers = options.tiers ?? CHAT_TIER_MODELS;
  const apiKey = requireMiruoApiKey('Background memory engine requires GEMINI_API_KEY.');
  const ai = createServerGenAIClient(apiKey, 'v1beta');
  const estimatedTokens = estimateTextTokens(`${request.systemInstruction}\n${request.userPrompt}`);
  const discoveredModels = await discoverGenerateContentModels(apiKey);
  const discoveredSet = new Set(discoveredModels.map((m) => m.replace(/^models\//, '').trim()));
  const rawCandidates = buildOrderedChatModelCandidates({
    router,
    tiers,
    discoveredModels,
    estimatedTokens,
  });
  const candidates =
    discoveredSet.size > 0
      ? rawCandidates.filter((c) => discoveredSet.has(c.apiModel.replace(/^models\//, '').trim()))
      : rawCandidates;

  const selectedCandidates = candidates.length > 0 ? candidates : rawCandidates;
  let lastErr: unknown = null;
  for (const candidate of selectedCandidates) {
    router.recordRequest(candidate.id, estimatedTokens);
    try {
      const response = await ai.models.generateContent({
        model: candidate.apiModel,
        contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
        config: {
          systemInstruction: request.systemInstruction,
          responseMimeType: 'application/json',
          temperature: 0.15,
          maxOutputTokens: request.maxOutputTokens ?? 2048,
          abortSignal: AbortSignal.timeout(request.timeoutMs ?? 8_000),
          ...(candidate.supportsThinkingConfig
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
        },
      });
      const text = response.text ?? '';
      if (text) {
        router.recordTokens(candidate.id, estimateTextTokens(text));
      }
      return extractJsonFromModelText(text);
    } catch (err) {
      lastErr = err;
      const errText = String(err);
      const cooldownMs =
        errText.includes('404') ||
        errText.includes('NOT_FOUND') ||
        errText.includes('no longer available')
          ? 30 * 60_000
          : 60_000;
      router.markErrorCooldown(candidate.id, cooldownMs);
    }
  }

  throw new Error(extractFriendlyGeminiError(lastErr ?? new Error('Background worker failed.')));
}

// ---------------------------------------------------------------------------
// Worker 1 — Experience Extractor
// ---------------------------------------------------------------------------

export async function runExperienceExtractorWorker(
  input: {
    sessionId: string;
    experiences: readonly ExperienceRecord[];
    existingMemories: readonly MemoryRecord[];
    sessionMemory?: SessionWorkingMemoryComponent | null;
    knownEntities?: readonly string[];
  },
  options: WorkerRuntimeOptions = {},
): Promise<ExperienceExtractorOutput> {
  if (input.experiences.length === 0) {
    return { candidates: [], resolvedLoopIds: [] };
  }

  const validSourceIds = new Set(input.experiences.map((e) => e.id));
  const activeLoops = input.existingMemories
    .filter((m) => m.metadata.category === 'open_loops' && m.metadata.status === 'active')
    .slice(0, 12)
    .map((m) => ({ id: m.metadata.id, summary: m.metadata.summary, entities: m.metadata.entities }));

  const compactExisting = input.existingMemories
    .filter((m) => m.metadata.status === 'active')
    .slice(0, 20)
    .map((m) => ({
      id: m.metadata.id,
      category: m.metadata.category,
      entities: m.metadata.entities,
      summary: m.metadata.summary,
    }));

  const userPrompt = JSON.stringify({
    task: 'experience_extractor',
    sessionId: input.sessionId,
    turns: input.experiences.map((e) => ({
      id: e.id,
      role: e.role,
      channel: e.channel,
      occurredAt: e.occurredAt,
      content: e.content,
    })),
    knownEntities: (input.knownEntities ?? []).slice(0, 30),
    activeOpenLoops: activeLoops,
    existingMemoryIndex: compactExisting,
    currentSession: input.sessionMemory ?? null,
    outputSchema: {
      candidates: [
        {
          type: 'episodic|semantic|profile|preference|insight|open_loop',
          category: 'one of 9 controlled categories',
          subcategory: 'short_snake_case',
          entities: ['snake_case'],
          topics: ['snake_case'],
          occurredAt: 'ISO timestamp',
          importance: '0..1',
          confidence: '0..1',
          sensitivity: 'normal|private|restricted',
          summary: '1-2 concise sentences',
          content: 'focused durable content',
          sourceRefs: ['must cite provided turn id'],
          supersedes: 'optional existing mem_* id or null',
          retentionPolicy: 'session|standard|lifelong',
          provenanceType: 'explicit_statement|observed_event|ai_inference',
        },
      ],
      resolvedLoopIds: ['existing open_loop mem_* ids completed in these turns'],
      sessionUpdate: {
        topic: 'string',
        userIntent: 'string',
        activeEntities: ['snake_case'],
        currentState: 'string',
        sessionDecisions: ['string'],
        unresolvedQuestions: ['string'],
      },
    },
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'experience_extractor',
      systemInstruction: buildBackgroundWorkerSystemPrompt('extractor_taxonomy'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  const rawCandidates = Array.isArray(raw?.candidates)
    ? raw.candidates
    : Array.isArray(raw?.proposals)
      ? raw.proposals
      : [];

  const candidates: ExtractedCandidate[] = [];
  const defaultOccurredAt = input.experiences[input.experiences.length - 1].occurredAt;

  for (const item of rawCandidates) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const summary = typeof obj.summary === 'string' ? sanitizeNoInternalJargon(obj.summary) : '';
    const content = typeof obj.content === 'string' ? sanitizeNoInternalJargon(obj.content) : summary;
    if (!summary || !content) continue;

    // Enforce L0 provenance strictly: keep only sourceRefs from the supplied turns
    const rawRefs = normalizeStringArray(obj.sourceRefs ?? obj.source_refs, false, 8);
    const validRefs = rawRefs.filter((ref) => validSourceIds.has(ref));
    const sourceRefs =
      validRefs.length > 0 ? validRefs : [input.experiences[input.experiences.length - 1].id];

    const category = isOneOf(obj.category, MEMORY_CATEGORIES)
      ? obj.category
      : fallbackCategoryFromText(`${summary} ${content}`);
    const type = isOneOf(obj.type, MEMORY_RECORD_TYPES)
      ? obj.type
      : fallbackTypeFromCategory(category);

    candidates.push({
      type,
      category,
      subcategory:
        typeof obj.subcategory === 'string' && obj.subcategory.trim()
          ? normalizeSlug(obj.subcategory)
          : 'general',
      entities: normalizeStringArray(obj.entities, true, 10),
      topics: normalizeStringArray(obj.topics, true, 5),
      occurredAt:
        typeof obj.occurredAt === 'string' && !Number.isNaN(Date.parse(obj.occurredAt))
          ? obj.occurredAt
          : defaultOccurredAt,
      importance: clampScore(obj.importance, 0.6),
      confidence: clampScore(obj.confidence, 0.7),
      sensitivity: isOneOf(obj.sensitivity, MEMORY_SENSITIVITIES) ? obj.sensitivity : 'normal',
      status: isOneOf(obj.status, MEMORY_STATUSES) ? obj.status : 'active',
      summary,
      content,
      parentId: typeof obj.parentId === 'string' ? obj.parentId.trim() : null,
      sourceRefs,
      relations: Array.isArray(obj.relations)
        ? obj.relations.filter(
            (r): r is MemoryRelation =>
              Boolean(r) &&
              typeof r === 'object' &&
              isOneOf((r as Record<string, unknown>).type, RELATION_TYPES) &&
              typeof (r as Record<string, unknown>).target === 'string',
          )
        : [],
      supersedes: typeof obj.supersedes === 'string' && obj.supersedes.trim() ? obj.supersedes.trim() : null,
      retentionPolicy: isOneOf(obj.retentionPolicy ?? obj.retention_policy, RETENTION_POLICIES)
        ? ((obj.retentionPolicy ?? obj.retention_policy) as RetentionPolicy)
        : 'standard',
      provenanceType: isOneOf(obj.provenanceType ?? obj.provenance_type, PROVENANCE_TYPES)
        ? ((obj.provenanceType ?? obj.provenance_type) as ProvenanceType)
        : 'observed_event',
    });
  }

  const activeLoopIdSet = new Set(activeLoops.map((l) => l.id));
  const resolvedLoopIds = normalizeStringArray(
    raw?.resolvedLoopIds ?? raw?.resolved_loop_ids,
    false,
    12,
  ).filter((id) => activeLoopIdSet.has(id));

  const sessRaw =
    raw?.sessionUpdate && typeof raw.sessionUpdate === 'object'
      ? (raw.sessionUpdate as Record<string, unknown>)
      : raw?.session_update && typeof raw.session_update === 'object'
        ? (raw.session_update as Record<string, unknown>)
        : null;

  const sessionUpdate = sessRaw
    ? {
        ...(typeof sessRaw.topic === 'string' && sessRaw.topic.trim()
          ? { topic: sanitizeNoInternalJargon(sessRaw.topic) }
          : {}),
        ...(typeof (sessRaw.userIntent ?? sessRaw.user_intent) === 'string'
          ? { userIntent: sanitizeNoInternalJargon(String(sessRaw.userIntent ?? sessRaw.user_intent)) }
          : {}),
        ...(Array.isArray(sessRaw.activeEntities ?? sessRaw.active_entities)
          ? {
              activeEntities: normalizeStringArray(
                sessRaw.activeEntities ?? sessRaw.active_entities,
                true,
                10,
              ),
            }
          : {}),
        ...(typeof (sessRaw.currentState ?? sessRaw.current_state) === 'string'
          ? { currentState: sanitizeNoInternalJargon(String(sessRaw.currentState ?? sessRaw.current_state)) }
          : {}),
        ...(Array.isArray(sessRaw.sessionDecisions ?? sessRaw.session_decisions)
          ? {
              sessionDecisions: normalizeStringArray(
                sessRaw.sessionDecisions ?? sessRaw.session_decisions,
                false,
                8,
              ).map(sanitizeNoInternalJargon),
            }
          : {}),
        ...(Array.isArray(sessRaw.unresolvedQuestions ?? sessRaw.unresolved_questions)
          ? {
              unresolvedQuestions: normalizeStringArray(
                sessRaw.unresolvedQuestions ?? sessRaw.unresolved_questions,
                false,
                8,
              ).map(sanitizeNoInternalJargon),
            }
          : {}),
      }
    : undefined;

  return {
    candidates,
    resolvedLoopIds,
    ...(sessionUpdate && Object.keys(sessionUpdate).length > 0 ? { sessionUpdate } : {}),
  };
}

// ---------------------------------------------------------------------------
// Worker 2 — Taxonomy Manager
// ---------------------------------------------------------------------------

export function normalizeTaxonomyAssignment(
  candidate: {
    category?: unknown;
    subcategory?: unknown;
    entities?: unknown;
    topics?: unknown;
    summary?: string;
    content?: string;
  },
  knownEntities: readonly string[] = [],
): TaxonomyAssignment {
  const text = `${candidate.summary ?? ''} ${candidate.content ?? ''}`;
  const category = isOneOf(candidate.category, MEMORY_CATEGORIES)
    ? candidate.category
    : fallbackCategoryFromText(text);

  const subcategory =
    typeof candidate.subcategory === 'string' && candidate.subcategory.trim()
      ? normalizeSlug(candidate.subcategory)
      : 'general';

  const knownNormalized = new Map<string, string>();
  for (const ke of knownEntities) {
    const slug = normalizeSlug(ke, '');
    if (slug) knownNormalized.set(slug.replace(/^(project|person|ent)_/, ''), slug);
  }

  const rawEntities = normalizeStringArray(candidate.entities, true, 10);
  const canonicalEntities = Array.from(
    new Set(
      rawEntities.map((ent) => knownNormalized.get(ent) ?? ent),
    ),
  );

  const topics = normalizeStringArray(candidate.topics, true, 5);

  return {
    category,
    subcategory,
    entities: canonicalEntities,
    topics,
  };
}

export async function runTaxonomyManagerWorker(
  input: {
    candidates: readonly ExtractedCandidate[];
    knownEntities?: readonly string[];
  },
  options: WorkerRuntimeOptions = {},
): Promise<TaxonomyAssignment[]> {
  if (input.candidates.length === 0) return [];
  const known = input.knownEntities ?? [];

  if (!options.llmCaller && !process.env.GEMINI_API_KEY) {
    return input.candidates.map((c) => normalizeTaxonomyAssignment(c, known));
  }

  const userPrompt = JSON.stringify({
    task: 'taxonomy_manager',
    allowedCategories: MEMORY_CATEGORIES,
    knownEntities: known.slice(0, 40),
    candidates: input.candidates.map((c, index) => ({
      index,
      summary: c.summary,
      content: c.content,
      proposedCategory: c.category ?? null,
      proposedEntities: c.entities ?? [],
      proposedTopics: c.topics ?? [],
    })),
    outputSchema: {
      assignments: [
        {
          index: 0,
          category: 'one of 9 controlled categories',
          subcategory: 'snake_case',
          entities: ['snake_case'],
          topics: ['2 to 5 concise snake_case tags'],
        },
      ],
    },
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'taxonomy_manager',
      systemInstruction: buildBackgroundWorkerSystemPrompt('extractor_taxonomy'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  const rawAssignments = Array.isArray(raw?.assignments) ? raw.assignments : [];
  return input.candidates.map((cand, idx) => {
    const match = rawAssignments.find(
      (a) => a && typeof a === 'object' && (a as Record<string, unknown>).index === idx,
    ) as Record<string, unknown> | undefined;
    return normalizeTaxonomyAssignment(
      {
        category: match?.category ?? cand.category,
        subcategory: match?.subcategory ?? cand.subcategory,
        entities: match?.entities ?? cand.entities,
        topics: match?.topics ?? cand.topics,
        summary: cand.summary,
        content: cand.content,
      },
      known,
    );
  });
}

// ---------------------------------------------------------------------------
// Worker 3 — Metadata Manager
// ---------------------------------------------------------------------------

export function detectSupersedeTarget(
  candidate: Pick<ExtractedCandidate, 'category' | 'subcategory' | 'entities' | 'supersedes'>,
  existingMemories: readonly MemoryRecord[],
): string | null {
  if (candidate.supersedes) {
    const explicit = existingMemories.find((m) => m.metadata.id === candidate.supersedes);
    if (explicit && explicit.metadata.status !== 'superseded') {
      return explicit.metadata.id;
    }
  }

  // Automatic supersede detection for mutable categories (preferences, goals, projects status)
  if (
    candidate.category !== 'preferences' &&
    candidate.category !== 'goals' &&
    candidate.category !== 'identity'
  ) {
    return null;
  }

  const candSub = normalizeSlug(candidate.subcategory ?? 'general');
  const candEntities = new Set(normalizeStringArray(candidate.entities, true));

  const conflict = existingMemories.find((m) => {
    if (m.metadata.status !== 'active') return false;
    if (m.metadata.category !== candidate.category) return false;
    if (m.metadata.subcategory !== candSub) return false;
    if (candEntities.size === 0) return m.metadata.entities.length === 0;
    return m.metadata.entities.some((e) => candEntities.has(e));
  });

  return conflict ? conflict.metadata.id : null;
}

export async function runMetadataManagerWorker(
  input: {
    candidates: readonly ExtractedCandidate[];
    assignments: readonly TaxonomyAssignment[];
    existingMemories: readonly MemoryRecord[];
  },
  options: WorkerRuntimeOptions = {},
): Promise<MemoryCommitProposal[]> {
  if (input.candidates.length === 0) return [];
  const nowIso = options.nowIso ?? new Date().toISOString();

  const buildLocalProposal = (
    cand: ExtractedCandidate,
    tax: TaxonomyAssignment,
    patch?: Record<string, unknown>,
  ): MemoryCommitProposal => {
    const supersedes = detectSupersedeTarget(
      {
        category: tax.category,
        subcategory: tax.subcategory,
        entities: tax.entities,
        supersedes:
          typeof patch?.supersedes === 'string' ? patch.supersedes : cand.supersedes,
      },
      input.existingMemories,
    );

    const relations: MemoryRelation[] = [...(cand.relations ?? [])];
    if (Array.isArray(patch?.relations)) {
      for (const rel of patch.relations) {
        if (!rel || typeof rel !== 'object') continue;
        const r = rel as Record<string, unknown>;
        if (isOneOf(r.type, RELATION_TYPES) && typeof r.target === 'string' && r.target.trim()) {
          if (!relations.some((x) => x.type === r.type && x.target === r.target)) {
            relations.push({ type: r.type, target: r.target.trim() });
          }
        }
      }
    }
    if (tax.entities[0] && !relations.some((r) => r.type === 'belongs_to')) {
      relations.push({ type: 'belongs_to', target: tax.entities[0] });
    }

    return {
      type: isOneOf(patch?.type, MEMORY_RECORD_TYPES) ? patch.type : cand.type,
      category: tax.category,
      subcategory: tax.subcategory,
      entities: tax.entities,
      topics: tax.topics,
      occurredAt: cand.occurredAt ?? nowIso,
      importance: clampScore(patch?.importance ?? cand.importance, 0.6),
      confidence: clampScore(patch?.confidence ?? cand.confidence, 0.7),
      sensitivity: isOneOf(patch?.sensitivity ?? cand.sensitivity, MEMORY_SENSITIVITIES)
        ? ((patch?.sensitivity ?? cand.sensitivity) as MemorySensitivity)
        : 'normal',
      status: isOneOf(patch?.status ?? cand.status, MEMORY_STATUSES)
        ? ((patch?.status ?? cand.status) as MemoryStatus)
        : 'active',
      summary: sanitizeNoInternalJargon(cand.summary),
      content: sanitizeNoInternalJargon(cand.content),
      parentId: cand.parentId ?? tax.entities[0] ?? null,
      sourceRefs: cand.sourceRefs,
      relations,
      supersedes,
      retentionPolicy: isOneOf(
        patch?.retentionPolicy ?? patch?.retention_policy ?? cand.retentionPolicy,
        RETENTION_POLICIES,
      )
        ? ((patch?.retentionPolicy ??
            patch?.retention_policy ??
            cand.retentionPolicy) as RetentionPolicy)
        : tax.category === 'identity' || tax.category === 'preferences'
          ? 'lifelong'
          : 'standard',
      provenanceType: isOneOf(
        patch?.provenanceType ?? patch?.provenance_type ?? cand.provenanceType,
        PROVENANCE_TYPES,
      )
        ? ((patch?.provenanceType ??
            patch?.provenance_type ??
            cand.provenanceType) as ProvenanceType)
        : 'observed_event',
    };
  };

  if (!options.llmCaller && !process.env.GEMINI_API_KEY) {
    return input.candidates.map((c, idx) =>
      buildLocalProposal(c, input.assignments[idx] ?? normalizeTaxonomyAssignment(c)),
    );
  }

  const userPrompt = JSON.stringify({
    task: 'metadata_manager',
    candidates: input.candidates.map((c, index) => ({
      index,
      summary: c.summary,
      content: c.content,
      taxonomy: input.assignments[index] ?? null,
      sourceRefs: c.sourceRefs,
      initialImportance: c.importance,
      initialConfidence: c.confidence,
      initialSupersedes: c.supersedes ?? null,
    })),
    activeExistingRecords: input.existingMemories
      .filter((m) => m.metadata.status === 'active')
      .slice(0, 25)
      .map((m) => ({
        id: m.metadata.id,
        category: m.metadata.category,
        subcategory: m.metadata.subcategory,
        entities: m.metadata.entities,
        summary: m.metadata.summary,
      })),
    outputSchema: {
      patches: [
        {
          index: 0,
          importance: '0..1',
          confidence: '0..1',
          sensitivity: 'normal|private|restricted',
          retentionPolicy: 'session|standard|lifelong',
          provenanceType: 'explicit_statement|observed_event|ai_inference',
          supersedes: 'mem_* id or null',
          relations: [{ type: 'belongs_to|relates_to|caused_by|supersedes|contradicts|supports', target: 'id' }],
        },
      ],
    },
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'metadata_manager',
      systemInstruction: buildBackgroundWorkerSystemPrompt('extractor_taxonomy'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  const patches = Array.isArray(raw?.patches) ? raw.patches : [];
  return input.candidates.map((cand, idx) => {
    const tax = input.assignments[idx] ?? normalizeTaxonomyAssignment(cand);
    const patch = patches.find(
      (p) => p && typeof p === 'object' && (p as Record<string, unknown>).index === idx,
    ) as Record<string, unknown> | undefined;
    return buildLocalProposal(cand, tax, patch);
  });
}

// ---------------------------------------------------------------------------
// Worker 4 — Consolidation Manager (Anti-Drift Temporal Reconciliation)
// ---------------------------------------------------------------------------

export async function runConsolidationManagerWorker(
  input: {
    granularity: TemporalGranularity;
    start_at: string;
    end_at: string;
    childNodes: readonly TemporalNode[];
    episodes: readonly MemoryRecord[];
    experiences: readonly ExperienceRecord[];
  },
  options: WorkerRuntimeOptions = {},
): Promise<TemporalConsolidationProposal> {
  if (!TEMPORAL_GRANULARITIES.includes(input.granularity)) {
    throw new Error(`Invalid temporal granularity: ${String(input.granularity)}`);
  }

  const authoritativeEvidencePool = new Set<string>([
    ...input.episodes.map((ep) => ep.metadata.id),
    ...input.experiences.map((exp) => exp.id),
  ]);

  if (authoritativeEvidencePool.size === 0) {
    throw new Error(
      'Anti-drift invariant violation: Consolidation Manager requires underlying episode or L0 evidence records.',
    );
  }

  const userPrompt = JSON.stringify({
    task: 'consolidation_manager',
    granularity: input.granularity,
    start_at: input.start_at,
    end_at: input.end_at,
    childNodes: input.childNodes.map((n) => ({
      id: n.id,
      granularity: n.granularity,
      start_at: n.start_at,
      end_at: n.end_at,
      summary: n.summary,
      key_decisions: n.key_decisions,
    })),
    authoritativeEpisodes: input.episodes.map((ep) => ({
      id: ep.metadata.id,
      category: ep.metadata.category,
      occurredAt: ep.metadata.temporal.occurred_at,
      entities: ep.metadata.entities,
      topics: ep.metadata.topics,
      summary: ep.metadata.summary,
      status: ep.metadata.status,
    })),
    authoritativeExperiences: input.experiences.slice(0, 20).map((exp) => ({
      id: exp.id,
      occurredAt: exp.occurredAt,
      role: exp.role,
      content: exp.content.slice(0, 280),
    })),
    antiDriftRule:
      'Reconcile child summaries directly against authoritativeEpisodes and authoritativeExperiences. Cite concrete evidence_refs from the supplied episode/experience IDs.',
    outputSchema: {
      summary: 'dense factual temporal digest reconciled against source episodes',
      topics: ['snake_case'],
      entities: ['snake_case'],
      key_decisions: ['string'],
      open_loop_refs: ['mem_* ids'],
      evidence_refs: ['mem_* and msg_* ids'],
    },
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'consolidation_manager',
      systemInstruction: buildBackgroundWorkerSystemPrompt('synthesis_consolidation'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  const summary =
    typeof raw?.summary === 'string' && raw.summary.trim()
      ? sanitizeNoInternalJargon(raw.summary)
      : input.episodes
          .slice(0, 4)
          .map((e) => e.metadata.summary)
          .join(' ');

  const proposedEvidence = normalizeStringArray(
    raw?.evidence_refs ?? raw?.evidenceRefs,
    false,
    24,
  ).filter((id) => authoritativeEvidencePool.has(id));

  // Ensure anti-drift provenance even if model omitted explicit evidence_refs
  const fallbackEvidence = [
    ...input.episodes.slice(0, 8).map((e) => e.metadata.id),
    ...input.experiences.slice(0, 6).map((e) => e.id),
  ];
  const evidenceRefs =
    proposedEvidence.length > 0 ? proposedEvidence : Array.from(new Set(fallbackEvidence));

  const topics = normalizeStringArray(
    raw?.topics ?? input.episodes.flatMap((e) => e.metadata.topics),
    true,
    10,
  );
  const entities = normalizeStringArray(
    raw?.entities ?? input.episodes.flatMap((e) => e.metadata.entities),
    true,
    12,
  );
  const keyDecisions = normalizeStringArray(
    raw?.key_decisions ?? raw?.keyDecisions,
    false,
    10,
  ).map(sanitizeNoInternalJargon);

  const openLoopSet = new Set(
    input.episodes
      .filter((e) => e.metadata.category === 'open_loops' && e.metadata.status === 'active')
      .map((e) => e.metadata.id),
  );
  const openLoopRefs = normalizeStringArray(
    raw?.open_loop_refs ?? raw?.openLoopRefs,
    false,
    12,
  ).filter((id) => openLoopSet.has(id));

  return {
    granularity: input.granularity,
    start_at: input.start_at,
    end_at: input.end_at,
    summary,
    topics,
    entities,
    key_decisions: keyDecisions,
    open_loop_refs: openLoopRefs,
    child_refs: input.childNodes.map((n) => n.id),
    evidence_refs: evidenceRefs,
  };
}

// ---------------------------------------------------------------------------
// Worker 5 — Knowledge Synthesizer
// ---------------------------------------------------------------------------

export async function runKnowledgeSynthesizerWorker(
  snapshot: MemoryStoreSnapshot,
  options: WorkerRuntimeOptions = {},
): Promise<KnowledgeSynthesisOutput> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const activeRecords = Object.values(snapshot.memories)
    .filter((r) => r.metadata.status === 'active' && r.metadata.sensitivity !== 'restricted')
    .sort((a, b) => b.metadata.importance - a.metadata.importance)
    .slice(0, 40);

  const validExperienceIds = new Set(Object.keys(snapshot.experiences));

  const userPrompt = JSON.stringify({
    task: 'knowledge_synthesizer',
    currentCoreMemory: snapshot.coreMemory,
    activeRecords: activeRecords.map((r) => ({
      id: r.metadata.id,
      category: r.metadata.category,
      entities: r.metadata.entities,
      topics: r.metadata.topics,
      importance: r.metadata.importance,
      confidence: r.metadata.confidence,
      summary: r.metadata.summary,
      sourceRefs: r.metadata.source_refs,
      occurredAt: r.metadata.temporal.occurred_at,
    })),
    outputSchema: {
      insights: [
        {
          summary: 'cross-episode pattern',
          content: 'evidence-backed insight',
          entities: ['snake_case'],
          topics: ['snake_case'],
          importance: '0..1',
          confidence: '0..1',
          sourceRefs: ['must include >= 2 L0 msg_* / ep_* ids'],
        },
      ],
      coreMemory: {
        profileSummary: 'natural concise profile',
        communicationPreferences: ['string'],
        activeGoals: ['string'],
        activeProjects: ['string'],
        keyRelationships: ['string'],
        priorityOpenLoops: ['string'],
        recordRefs: ['mem_* ids'],
      },
    },
  });

  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'knowledge_synthesizer',
      systemInstruction: buildBackgroundWorkerSystemPrompt('synthesis_consolidation'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;

  const rawInsights = Array.isArray(raw?.insights) ? raw.insights : [];
  const insightProposals: MemoryCommitProposal[] = [];

  for (const item of rawInsights) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const summary = typeof obj.summary === 'string' ? sanitizeNoInternalJargon(obj.summary) : '';
    const content = typeof obj.content === 'string' ? sanitizeNoInternalJargon(obj.content) : summary;
    const refs = normalizeStringArray(obj.sourceRefs ?? obj.source_refs, false, 12).filter((id) =>
      validExperienceIds.has(id),
    );
    // Insights must be cross-episode patterns backed by >= 2 independent L0 refs
    if (!summary || !content || refs.length < 2) continue;

    const proposal: MemoryCommitProposal = {
      type: 'insight',
      category: 'insights',
      subcategory: 'behavioral_pattern',
      entities: normalizeStringArray(obj.entities, true, 8),
      topics: normalizeStringArray(obj.topics, true, 5),
      occurredAt: nowIso,
      importance: clampScore(obj.importance, 0.72),
      confidence: clampScore(obj.confidence, 0.68),
      sensitivity: 'normal',
      status: 'active',
      summary,
      content,
      sourceRefs: refs,
      retentionPolicy: 'lifelong',
      provenanceType: 'ai_inference',
    };

    if (sanitizeMemoryProposal(proposal, nowIso).valid) {
      insightProposals.push(proposal);
    }
  }

  const coreRaw =
    raw?.coreMemory && typeof raw.coreMemory === 'object'
      ? (raw.coreMemory as Record<string, unknown>)
      : {};

  const validMemoryIdSet = new Set(Object.keys(snapshot.memories));
  const coreMemoryProposal: Omit<CoreMemoryComponent, 'tokenEstimate'> = {
    profileSummary: sanitizeNoInternalJargon(
      typeof coreRaw.profileSummary === 'string'
        ? coreRaw.profileSummary
        : snapshot.coreMemory?.profileSummary ?? '',
    ),
    communicationPreferences: normalizeStringArray(coreRaw.communicationPreferences, false, 8).map(
      sanitizeNoInternalJargon,
    ),
    activeGoals: normalizeStringArray(coreRaw.activeGoals, false, 6).map(sanitizeNoInternalJargon),
    activeProjects: normalizeStringArray(coreRaw.activeProjects, false, 6).map(
      sanitizeNoInternalJargon,
    ),
    keyRelationships: normalizeStringArray(coreRaw.keyRelationships, false, 6).map(
      sanitizeNoInternalJargon,
    ),
    priorityOpenLoops: normalizeStringArray(coreRaw.priorityOpenLoops, false, 6).map(
      sanitizeNoInternalJargon,
    ),
    recordRefs: normalizeStringArray(coreRaw.recordRefs, false, 24).filter((id) =>
      validMemoryIdSet.has(id),
    ),
  };

  return {
    insightProposals,
    coreMemoryProposal,
  };
}

// ---------------------------------------------------------------------------
// Worker 6 — Memory Retriever Planner (Optional LLM Assist)
// ---------------------------------------------------------------------------

const QUERY_PROFILES: readonly QueryProfileType[] = [
  'historical',
  'preference',
  'project_decision',
  'open_loop_check',
  'casual_banter',
  'general',
];

export async function runMemoryRetrieverPlannerWorker(
  input: {
    rawText: string;
    sessionId: string;
    knownEntities?: readonly string[];
    sessionMemory?: SessionWorkingMemoryComponent | null;
    nowIso?: string;
  },
  options: WorkerRuntimeOptions = {},
): Promise<RetrievalQuery> {
  const nowIso = input.nowIso ?? options.nowIso ?? new Date().toISOString();
  const heuristic = understandRetrievalQuery(input.rawText, {
    sessionId: input.sessionId,
    knownEntities: input.knownEntities,
    now: nowIso,
  });

  if (!options.llmCaller && !process.env.GEMINI_API_KEY) {
    return heuristic;
  }

  try {
    const raw = (await invokeBackgroundStructuredWorker(
      {
        worker: 'memory_retriever_planner',
        systemInstruction: loadBackgroundAgentPrompt('core'),
        userPrompt: JSON.stringify({
          task: 'memory_retriever_planner',
          utterance: input.rawText,
          knownEntities: (input.knownEntities ?? []).slice(0, 40),
          sessionContext: input.sessionMemory
            ? {
                topic: input.sessionMemory.topic,
                activeEntities: input.sessionMemory.activeEntities,
              }
            : null,
          heuristicPlan: {
            profile: heuristic.profile,
            targetCategories: heuristic.targetCategories ?? [],
            targetEntities: heuristic.targetEntities ?? [],
            needsEvidence: heuristic.needsEvidence ?? false,
          },
          outputSchema: {
            profile: 'historical|preference|project_decision|open_loop_check|casual_banter|general',
            targetCategories: ['subset of 9 controlled categories'],
            targetEntities: ['snake_case'],
            targetTopics: ['snake_case'],
            needsEvidence: 'boolean',
          },
        }),
        maxOutputTokens: 512,
        timeoutMs: 4_000,
      },
      options,
    )) as Record<string, unknown>;

    const profile = isOneOf(raw?.profile, QUERY_PROFILES) ? raw.profile : heuristic.profile;
    const targetCategories = Array.isArray(raw?.targetCategories)
      ? raw.targetCategories.filter((c): c is MemoryCategory => isOneOf(c, MEMORY_CATEGORIES))
      : heuristic.targetCategories;
    const targetEntities = Array.isArray(raw?.targetEntities)
      ? normalizeStringArray(raw.targetEntities, true, 8)
      : heuristic.targetEntities;
    const targetTopics = Array.isArray(raw?.targetTopics)
      ? normalizeStringArray(raw.targetTopics, true, 8)
      : heuristic.targetTopics;
    const needsEvidence =
      typeof raw?.needsEvidence === 'boolean' ? raw.needsEvidence : heuristic.needsEvidence;

    return {
      ...heuristic,
      profile,
      ...(targetCategories && targetCategories.length > 0 ? { targetCategories } : {}),
      ...(targetEntities && targetEntities.length > 0 ? { targetEntities } : {}),
      ...(targetTopics && targetTopics.length > 0 ? { targetTopics } : {}),
      needsEvidence,
      maxRecords: profile === 'casual_banter' ? 2 : heuristic.maxRecords,
    };
  } catch {
    return heuristic;
  }
}

// ---------------------------------------------------------------------------
// Worker 7 — Integrity Auditor
// ---------------------------------------------------------------------------

export function runDeterministicIntegrityScan(
  snapshot: MemoryStoreSnapshot,
  nowIso: string = new Date().toISOString(),
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  const allMemories = Object.values(snapshot.memories);

  // 1. Dangling L0 source_refs or parent_id / summary_ref checks
  for (const mem of allMemories) {
    const missingRefs = mem.metadata.source_refs.filter((ref) => !snapshot.experiences[ref]);
    if (missingRefs.length > 0) {
      findings.push({
        kind: 'broken_reference',
        severity: 'high',
        affectedIds: [mem.metadata.id],
        description: `Record ${mem.metadata.id} references missing L0 source_refs (${missingRefs.join(', ')}).`,
        suggestedAction: 'repair_ref',
      });
    }
    if (mem.metadata.summary_ref && !snapshot.temporalNodes[mem.metadata.summary_ref]) {
      findings.push({
        kind: 'broken_reference',
        severity: 'medium',
        affectedIds: [mem.metadata.id],
        description: `Record ${mem.metadata.id} references missing temporal summary_ref ${mem.metadata.summary_ref}.`,
        suggestedAction: 'repair_ref',
      });
    }
  }

  // 2. Stale open_loops past valid_until or older than 45 days untouched
  const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000;
  for (const mem of allMemories) {
    if (mem.metadata.category !== 'open_loops' || mem.metadata.status !== 'active') continue;
    const validUntilMs = mem.metadata.temporal.valid_until
      ? Date.parse(mem.metadata.temporal.valid_until)
      : NaN;
    const recordedMs = Date.parse(mem.metadata.temporal.recorded_at);
    const pastValidUntil = !Number.isNaN(validUntilMs) && validUntilMs < nowMs;
    const staleByAge = !Number.isNaN(recordedMs) && nowMs - recordedMs > fortyFiveDaysMs;
    if (pastValidUntil || staleByAge) {
      findings.push({
        kind: 'stale_open_loop',
        severity: pastValidUntil ? 'medium' : 'low',
        affectedIds: [mem.metadata.id],
        description: `Open loop "${mem.metadata.summary}" appears stale.`,
        suggestedAction: 'archive',
      });
    }
  }

  // 3. Exact or near-exact duplicate active records
  const active = allMemories.filter((m) => m.metadata.status === 'active');
  const seenKeyToRecord = new Map<string, MemoryRecord>();
  for (const mem of active) {
    const normSummary = mem.metadata.summary.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const key = `${mem.metadata.category}:${normSummary}`;
    const existing = seenKeyToRecord.get(key);
    if (existing) {
      const keepExisting =
        existing.metadata.confidence >= mem.metadata.confidence &&
        existing.metadata.temporal.occurred_at >= mem.metadata.temporal.occurred_at;
      const survivor = keepExisting ? existing : mem;
      const duplicate = keepExisting ? mem : existing;
      seenKeyToRecord.set(key, survivor);
      findings.push({
        kind: 'duplicate',
        severity: 'medium',
        affectedIds: [duplicate.metadata.id, survivor.metadata.id],
        description: `Duplicate active records share summary "${mem.metadata.summary}".`,
        suggestedAction: 'supersede',
        replacementId: survivor.metadata.id,
      });
    } else {
      seenKeyToRecord.set(key, mem);
    }
  }

  // 4. Multiple conflicting active preferences/goals on identical subcategory + entity
  const slotBuckets = new Map<string, MemoryRecord[]>();
  for (const mem of active) {
    if (mem.metadata.category !== 'preferences' && mem.metadata.category !== 'goals') continue;
    const entKey = mem.metadata.entities.slice().sort().join(',') || 'global';
    const bucketKey = `${mem.metadata.category}:${mem.metadata.subcategory}:${entKey}`;
    const list = slotBuckets.get(bucketKey) ?? [];
    list.push(mem);
    slotBuckets.set(bucketKey, list);
  }
  for (const group of slotBuckets.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) =>
      b.metadata.temporal.occurred_at.localeCompare(a.metadata.temporal.occurred_at),
    );
    const newest = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const older = sorted[i];
      if (older.metadata.summary !== newest.metadata.summary) {
        findings.push({
          kind: 'contradiction',
          severity: 'medium',
          affectedIds: [older.metadata.id, newest.metadata.id],
          description: `Conflicting active ${newest.metadata.category} statements for ${newest.metadata.subcategory}.`,
          suggestedAction: 'supersede',
          replacementId: newest.metadata.id,
        });
      }
    }
  }

  return findings;
}

const AUDIT_KINDS = ['contradiction', 'duplicate', 'stale_open_loop', 'broken_reference'] as const;
const AUDIT_SEVERITIES = ['low', 'medium', 'high'] as const;
const AUDIT_ACTIONS = ['supersede', 'mark_contested', 'resolve', 'archive', 'repair_ref'] as const;

export async function runIntegrityAuditorWorker(
  snapshot: MemoryStoreSnapshot,
  options: WorkerRuntimeOptions & { useLlmSemanticAudit?: boolean } = {},
): Promise<AuditFinding[]> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const deterministic = runDeterministicIntegrityScan(snapshot, nowIso);

  const shouldCallLlm =
    options.useLlmSemanticAudit === true ||
    (options.useLlmSemanticAudit !== false && Boolean(options.llmCaller));

  if (!shouldCallLlm) {
    return deterministic;
  }

  const activeRecords = Object.values(snapshot.memories)
    .filter((m) => m.metadata.status === 'active')
    .slice(0, 35);

  if (activeRecords.length < 2) {
    return deterministic;
  }

  try {
    const validIds = new Set(Object.keys(snapshot.memories));
    const raw = (await invokeBackgroundStructuredWorker(
      {
        worker: 'integrity_auditor',
        systemInstruction: buildBackgroundWorkerSystemPrompt('synthesis_consolidation'),
        userPrompt: JSON.stringify({
          task: 'integrity_auditor',
          nowIso,
          activeRecords: activeRecords.map((m) => ({
            id: m.metadata.id,
            category: m.metadata.category,
            subcategory: m.metadata.subcategory,
            entities: m.metadata.entities,
            occurredAt: m.metadata.temporal.occurred_at,
            confidence: m.metadata.confidence,
            summary: m.metadata.summary,
          })),
          outputSchema: {
            audit_findings: [
              {
                kind: 'contradiction|duplicate|stale_open_loop|broken_reference',
                severity: 'low|medium|high',
                affectedIds: ['mem_*'],
                description: 'concise finding',
                suggestedAction: 'supersede|mark_contested|resolve|archive|repair_ref',
                replacementId: 'optional mem_* id',
              },
            ],
          },
        }),
      },
      options,
    )) as Record<string, unknown>;

    const rawFindings = Array.isArray(raw?.audit_findings)
      ? raw.audit_findings
      : Array.isArray(raw?.findings)
        ? raw.findings
        : [];

    const llmFindings: AuditFinding[] = [];
    for (const f of rawFindings) {
      if (!f || typeof f !== 'object') continue;
      const obj = f as Record<string, unknown>;
      if (!isOneOf(obj.kind, AUDIT_KINDS) || !isOneOf(obj.suggestedAction, AUDIT_ACTIONS)) {
        continue;
      }
      const affectedIds = normalizeStringArray(obj.affectedIds, false, 6).filter((id) =>
        validIds.has(id),
      );
      if (affectedIds.length === 0) continue;

      const replacementId =
        typeof obj.replacementId === 'string' && validIds.has(obj.replacementId.trim())
          ? obj.replacementId.trim()
          : undefined;

      llmFindings.push({
        kind: obj.kind,
        severity: isOneOf(obj.severity, AUDIT_SEVERITIES) ? obj.severity : 'medium',
        affectedIds,
        description:
          typeof obj.description === 'string' && obj.description.trim()
            ? sanitizeNoInternalJargon(obj.description)
            : `${obj.kind} detected.`,
        suggestedAction: obj.suggestedAction,
        ...(replacementId ? { replacementId } : {}),
      });
    }

    // Merge without duplicate affectedIds+kind
    const merged = [...deterministic];
    for (const lf of llmFindings) {
      const dup = merged.some(
        (df) => df.kind === lf.kind && df.affectedIds[0] === lf.affectedIds[0],
      );
      if (!dup) merged.push(lf);
    }
    return merged;
  } catch {
    return deterministic;
  }
}

export function buildDeterministicTemporalKey(
  granularity: TemporalGranularity,
  isoDate: string,
): { start_at: string; end_at: string; id: string } {
  const d = new Date(isoDate);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();

  if (granularity === 'day') {
    const start_at = new Date(Date.UTC(year, month, day, 0, 0, 0, 0)).toISOString();
    const end_at = new Date(Date.UTC(year, month, day, 23, 59, 59, 999)).toISOString();
    return {
      start_at,
      end_at,
      id: createDeterministicId('temporal', `day:${start_at}:${end_at}`),
    };
  }
  if (granularity === 'week') {
    const dow = d.getUTCDay();
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const start = new Date(Date.UTC(year, month, day + mondayOffset, 0, 0, 0, 0));
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 6, 23, 59, 59, 999));
    return {
      start_at: start.toISOString(),
      end_at: end.toISOString(),
      id: createDeterministicId('temporal', `week:${start.toISOString()}:${end.toISOString()}`),
    };
  }
  if (granularity === 'month') {
    const start_at = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)).toISOString();
    const end_at = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999)).toISOString();
    return {
      start_at,
      end_at,
      id: createDeterministicId('temporal', `month:${start_at}:${end_at}`),
    };
  }

  const start_at = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0)).toISOString();
  const end_at = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)).toISOString();
  return {
    start_at,
    end_at,
    id: createDeterministicId('temporal', `year:${start_at}:${end_at}`),
  };
}
