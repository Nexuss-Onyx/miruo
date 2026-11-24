import {
  createPrefixedId,
  normalizeSlug,
  type ExperienceRecord,
  type MemoryCategory,
  type MemoryRecord,
  type MemorySensitivity,
  type MetadataEnvelope,
  type QueryProfileType,
  type RetrievalQuery,
  type RetrievalScoreBreakdown,
  type RetrievalTrace,
  type RetrievalTraceEntry,
  type RetrievalWeights,
  type TemporalNode,
} from './contracts.js';
import type { MemoryStoreSnapshot } from './store.js';

export interface RetrieveOptions {
  maxRecords?: number;
  maxTemporalNodes?: number;
  maxEvidenceRecords?: number;
  includeInactive?: boolean;
}

export interface RetrievalResult {
  query: RetrievalQuery;
  memories: MemoryRecord[];
  temporalNodes: TemporalNode[];
  evidenceRecords: ExperienceRecord[];
  trace: RetrievalTrace;
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'me', 'my', 'you', 'your', 'we', 'our', 'they', 'their', 'it', 'its',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'about', 'from', 'into',
  'and', 'or', 'but', 'if', 'so', 'that', 'this', 'these', 'those', 'what',
  'when', 'where', 'why', 'how', 'did', 'do', 'does', 'have', 'has', 'had',
  'can', 'could', 'would', 'should', 'will', 'just', 'like', 'very',
]);

export function tokenizeForRetrieval(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
    ),
  );
}

export function getWeightsForProfile(profile: QueryProfileType): RetrievalWeights {
  switch (profile) {
    case 'historical':
      return { relevance: 0.25, temporal: 0.35, importance: 0.15, confidence: 0.15, freshness: 0.10 };
    case 'preference':
      return { relevance: 0.30, temporal: 0.05, importance: 0.20, confidence: 0.15, freshness: 0.30 };
    case 'project_decision':
      return { relevance: 0.35, temporal: 0.10, importance: 0.25, confidence: 0.20, freshness: 0.10 };
    case 'open_loop_check':
      return { relevance: 0.25, temporal: 0.10, importance: 0.30, confidence: 0.15, freshness: 0.20 };
    case 'casual_banter':
      return { relevance: 0.35, temporal: 0.05, importance: 0.25, confidence: 0.15, freshness: 0.20 };
    case 'general':
    default:
      return { relevance: 0.35, temporal: 0.15, importance: 0.20, confidence: 0.15, freshness: 0.15 };
  }
}

function inferTimeWindow(rawText: string, nowIso: string): { startAt?: string; endAt?: string } | undefined {
  const lower = rawText.toLowerCase();
  const nowMs = Date.parse(nowIso);
  const safeNow = Number.isNaN(nowMs) ? Date.now() : nowMs;
  const nowDate = new Date(safeNow);

  const isoMonthMatch = lower.match(/\b(20\d{2})-(0[1-9]|1[0-2])\b/);
  if (isoMonthMatch) {
    const year = Number(isoMonthMatch[1]);
    const monthIdx = Number(isoMonthMatch[2]) - 1;
    const start = new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0)).toISOString();
    const end = new Date(Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999)).toISOString();
    return { startAt: start, endAt: end };
  }

  const monthNames = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ];
  for (let m = 0; m < monthNames.length; m++) {
    if (lower.includes(monthNames[m])) {
      const yearMatch = lower.match(/\b(20\d{2})\b/);
      const year = yearMatch ? Number(yearMatch[1]) : nowDate.getUTCFullYear();
      const start = new Date(Date.UTC(year, m, 1, 0, 0, 0)).toISOString();
      const end = new Date(Date.UTC(year, m + 1, 0, 23, 59, 59, 999)).toISOString();
      return { startAt: start, endAt: end };
    }
  }

  if (lower.includes('yesterday')) {
    const y = new Date(safeNow - 24 * 60 * 60 * 1000);
    const start = new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate(), 0, 0, 0)).toISOString();
    const end = new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate(), 23, 59, 59, 999)).toISOString();
    return { startAt: start, endAt: end };
  }

  if (lower.includes('last week')) {
    return {
      startAt: new Date(safeNow - 14 * 24 * 60 * 60 * 1000).toISOString(),
      endAt: new Date(safeNow - 6 * 24 * 60 * 60 * 1000).toISOString(),
    };
  }

  if (lower.includes('last month')) {
    const d = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - 1, 1));
    const end = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 0, 23, 59, 59, 999));
    return { startAt: d.toISOString(), endAt: end.toISOString() };
  }

  return undefined;
}

export function understandRetrievalQuery(
  rawText: string,
  options: {
    sessionId?: string;
    knownEntities?: readonly string[];
    now?: string;
    includeSensitivities?: MemorySensitivity[];
    needsEvidence?: boolean;
    maxRecords?: number;
  } = {},
): RetrievalQuery {
  const now = options.now ?? new Date().toISOString();
  const trimmed = rawText.trim();
  const lower = trimmed.toLowerCase();
  const tokens = tokenizeForRetrieval(trimmed);
  const words = trimmed.split(/\s+/).filter(Boolean);

  const hasHistoricalCue =
    /\b(when|timeline|history|back in|yesterday|last week|last month|last year|january|february|march|april|may|june|july|august|september|october|november|december|20\d{2})\b/i.test(
      lower,
    );
  const hasPreferenceCue =
    /\b(prefer|preference|favorite|like|dislike|hate|style|tone|habit|usually)\b/i.test(lower);
  const hasOpenLoopCue =
    /\b(open loop|todo|pending|unfinished|unresolved|promise|commit|left off|follow up|finish|ship)\b/i.test(
      lower,
    );
  const hasProjectCue =
    /\b(project|decide|decision|architecture|roadmap|strategy|plan|miruo|build)\b/i.test(lower);
  const isCasualShort =
    words.length <= 4 &&
    !hasHistoricalCue &&
    !hasPreferenceCue &&
    !hasOpenLoopCue &&
    !hasProjectCue &&
    /\b(hi|hey|hello|yo|morning|evening|thanks|thank|ok|okay|nice|cool|good)\b/i.test(lower);

  let profile: QueryProfileType = 'general';
  if (hasHistoricalCue) profile = 'historical';
  else if (hasOpenLoopCue) profile = 'open_loop_check';
  else if (hasPreferenceCue) profile = 'preference';
  else if (hasProjectCue) profile = 'project_decision';
  else if (isCasualShort) profile = 'casual_banter';

  const targetCategories = new Set<MemoryCategory>();
  if (hasPreferenceCue) targetCategories.add('preferences');
  if (hasOpenLoopCue) targetCategories.add('open_loops');
  if (hasProjectCue) {
    targetCategories.add('projects');
    targetCategories.add('events_decisions');
  }
  if (hasHistoricalCue) {
    targetCategories.add('events_decisions');
    targetCategories.add('projects');
  }
  if (/\b(who|friend|team|colleague|partner|relationship)\b/i.test(lower)) {
    targetCategories.add('relationships');
  }
  if (/\b(goal|aim|ambition|target|priority)\b/i.test(lower)) {
    targetCategories.add('goals');
  }
  if (/\b(pattern|always end up|keep stalling|hesitat|habit|insight)\b/i.test(lower)) {
    targetCategories.add('insights');
  }

  const genericEntityPrefixes = new Set(['project', 'person', 'ent', 'org', 'team', 'user', 'app']);
  const queryTokenSet = new Set(tokens);
  const matchedEntities: string[] = [];
  for (const entity of options.knownEntities ?? []) {
    const clean = normalizeSlug(entity, '');
    if (!clean) continue;
    const readable = clean.replace(/_/g, ' ');
    const significantParts = clean
      .split('_')
      .filter((part) => part.length >= 3 && !genericEntityPrefixes.has(part));
    const matchesWhole = lower.includes(clean) || lower.includes(readable);
    const matchesSignificantPart =
      significantParts.length > 0 && significantParts.some((part) => queryTokenSet.has(part));
    if (matchesWhole || matchesSignificantPart) {
      matchedEntities.push(clean);
    }
  }

  const explicitEvidencePhrase =
    /\b(exact|exactly|verbatim|wording|quote|did i say|evidence|prove|proof)\b/i.test(lower);

  const timeWindow = inferTimeWindow(trimmed, now);

  return {
    queryId: createPrefixedId('trace', `q:${trimmed}:${now}`).replace(/^trace_/, 'qry_'),
    rawText: trimmed,
    sessionId: options.sessionId ?? 'default_stream',
    profile,
    ...(targetCategories.size > 0 ? { targetCategories: Array.from(targetCategories) } : {}),
    ...(matchedEntities.length > 0 ? { targetEntities: matchedEntities } : {}),
    ...(tokens.length > 0 ? { targetTopics: tokens.slice(0, 8) } : {}),
    ...(timeWindow ? { timeWindow } : {}),
    includeSensitivities: options.includeSensitivities ?? ['normal', 'private'],
    needsEvidence: options.needsEvidence ?? explicitEvidencePhrase,
    maxRecords: options.maxRecords ?? (profile === 'casual_banter' ? 2 : 8),
    now,
  };
}

function checkHardFilterExclusion(
  envelope: MetadataEnvelope,
  query: RetrievalQuery,
  nowMs: number,
  includeInactive: boolean,
): string | null {
  if (!includeInactive && (envelope.status === 'superseded' || envelope.status === 'archived')) {
    return `status_${envelope.status}`;
  }

  const allowedSensitivities = query.includeSensitivities ?? ['normal', 'private'];
  if (!allowedSensitivities.includes(envelope.sensitivity)) {
    return `sensitivity_${envelope.sensitivity}_blocked`;
  }

  const recordedMs = Date.parse(envelope.temporal.recorded_at);
  if (envelope.retention_policy === 'ephemeral' && !Number.isNaN(recordedMs)) {
    if (nowMs - recordedMs > 24 * 60 * 60 * 1000) {
      return 'retention_ephemeral_expired';
    }
  }

  if (envelope.temporal.valid_until) {
    const validUntilMs = Date.parse(envelope.temporal.valid_until);
    if (!Number.isNaN(validUntilMs) && validUntilMs <= nowMs && envelope.status !== 'active') {
      return 'validity_window_expired';
    }
  }

  return null;
}

function computeRelevanceFactor(
  envelope: MetadataEnvelope,
  queryTokens: readonly string[],
  query: RetrievalQuery,
): number {
  const metaTerms = new Set([
    ...tokenizeForRetrieval(envelope.summary),
    ...envelope.entities.flatMap((e) => tokenizeForRetrieval(e.replace(/_/g, ' '))),
    ...envelope.topics.flatMap((t) => tokenizeForRetrieval(t.replace(/_/g, ' '))),
    ...tokenizeForRetrieval(envelope.subcategory.replace(/_/g, ' ')),
  ]);

  let tokenScore = 0;
  if (queryTokens.length > 0 && metaTerms.size > 0) {
    let matches = 0;
    for (const qt of queryTokens) {
      if (metaTerms.has(qt)) {
        matches += 1;
      } else {
        for (const mt of metaTerms) {
          if (mt.includes(qt) || qt.includes(mt)) {
            matches += 0.65;
            break;
          }
        }
      }
    }
    tokenScore = Math.min(1, matches / Math.max(1, Math.min(queryTokens.length, 4)));
  }

  let categoryBonus = 0;
  if (query.targetCategories?.includes(envelope.category)) {
    categoryBonus += 0.25;
  }
  if (query.targetEntities && query.targetEntities.some((e) => envelope.entities.includes(e))) {
    categoryBonus += 0.35;
  }

  return Math.min(1, tokenScore * 0.75 + categoryBonus);
}

function computeTemporalFactor(envelope: MetadataEnvelope, query: RetrievalQuery): number {
  if (!query.timeWindow?.startAt && !query.timeWindow?.endAt) {
    return 0.5;
  }
  const occurredMs = Date.parse(envelope.temporal.occurred_at);
  if (Number.isNaN(occurredMs)) return 0.2;

  const startMs = query.timeWindow.startAt ? Date.parse(query.timeWindow.startAt) : -Infinity;
  const endMs = query.timeWindow.endAt ? Date.parse(query.timeWindow.endAt) : Infinity;

  if (occurredMs >= startMs && occurredMs <= endMs) {
    return 1.0;
  }

  const distMs = occurredMs < startMs ? startMs - occurredMs : occurredMs - endMs;
  const distDays = distMs / (24 * 60 * 60 * 1000);
  return Math.max(0, Math.exp(-distDays / 21) * 0.45);
}

function computeConfidenceFactor(envelope: MetadataEnvelope): number {
  const provenanceWeight =
    envelope.provenance_type === 'explicit_statement'
      ? 1.0
      : envelope.provenance_type === 'observed_event'
        ? 0.85
        : 0.6;
  return Math.min(1, envelope.confidence * 0.75 + provenanceWeight * 0.25);
}

function computeFreshnessFactor(envelope: MetadataEnvelope, nowMs: number): number {
  const refIso = envelope.last_verified_at || envelope.temporal.occurred_at;
  const refMs = Date.parse(refIso);
  if (Number.isNaN(refMs)) return 0.5;
  const ageDays = Math.max(0, (nowMs - refMs) / (24 * 60 * 60 * 1000));
  return Math.exp(-ageDays / 35);
}

function scoreTemporalNode(
  node: TemporalNode,
  queryTokens: readonly string[],
  query: RetrievalQuery,
): number {
  let score = 0;
  if (query.timeWindow?.startAt || query.timeWindow?.endAt) {
    const qStart = query.timeWindow.startAt ? Date.parse(query.timeWindow.startAt) : -Infinity;
    const qEnd = query.timeWindow.endAt ? Date.parse(query.timeWindow.endAt) : Infinity;
    const nStart = Date.parse(node.start_at);
    const nEnd = Date.parse(node.end_at);
    if (nEnd >= qStart && nStart <= qEnd) {
      score += 0.65;
    }
  }
  const nodeTerms = new Set([
    ...tokenizeForRetrieval(node.summary),
    ...node.entities.flatMap((e) => tokenizeForRetrieval(e.replace(/_/g, ' '))),
    ...node.topics.flatMap((t) => tokenizeForRetrieval(t.replace(/_/g, ' '))),
  ]);
  if (queryTokens.length > 0) {
    let matches = 0;
    for (const qt of queryTokens) {
      if (nodeTerms.has(qt)) matches += 1;
    }
    score += Math.min(0.35, (matches / Math.max(1, queryTokens.length)) * 0.35);
  }
  if (query.profile === 'historical' && node.granularity === 'month') {
    score += 0.05;
  }
  return score;
}

/**
 * Executes metadata-first L1 navigation, hard filtering, multi-factor ranking
 * S(m,q) = w_r*R + w_t*T + w_i*I + w_c*C + w_f*F, selective L2 body loading,
 * conditional L0 evidence escalation, and full RetrievalTrace observability.
 */
export function retrieveFromMemorySnapshot(
  snapshot: MemoryStoreSnapshot,
  queryInput: RetrievalQuery | string,
  options: RetrieveOptions = {},
): RetrievalResult {
  const knownEntities = Array.from(
    new Set(
      Object.values(snapshot.memories).flatMap((m) => m.metadata.entities),
    ),
  );

  const query =
    typeof queryInput === 'string'
      ? understandRetrievalQuery(queryInput, { knownEntities, maxRecords: options.maxRecords })
      : queryInput;

  const nowIso = query.now ?? new Date().toISOString();
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  const weights = getWeightsForProfile(query.profile);
  const queryTokens = tokenizeForRetrieval(query.rawText);
  const maxRecords = options.maxRecords ?? query.maxRecords ?? (query.profile === 'casual_banter' ? 2 : 8);
  const maxTemporalNodes = options.maxTemporalNodes ?? (query.profile === 'historical' ? 3 : 1);
  const maxEvidenceRecords = options.maxEvidenceRecords ?? 6;
  const includeInactive = options.includeInactive ?? false;

  // Step 1: Metadata-first scan strictly on L1 envelopes
  const envelopes = Object.values(snapshot.memories).map((record) => record.metadata);
  const scoredEntries: Array<{
    envelope: MetadataEnvelope;
    scores: RetrievalScoreBreakdown;
  }> = [];
  const excludedEntries: RetrievalTraceEntry[] = [];

  for (const envelope of envelopes) {
    const exclusionReason = checkHardFilterExclusion(envelope, query, nowMs, includeInactive);
    if (exclusionReason) {
      excludedEntries.push({
        memoryId: envelope.id,
        included: false,
        exclusionReason,
        escalatedToEvidence: false,
        scores: { relevance: 0, temporal: 0, importance: 0, confidence: 0, freshness: 0, total: 0 },
      });
      continue;
    }

    const r = computeRelevanceFactor(envelope, queryTokens, query);
    const t = computeTemporalFactor(envelope, query);
    const i =
      query.profile === 'open_loop_check' && envelope.category === 'open_loops'
        ? Math.min(1, envelope.importance + 0.15)
        : envelope.importance;
    const c = computeConfidenceFactor(envelope);
    const f = computeFreshnessFactor(envelope, nowMs);

    const total =
      weights.relevance * r +
      weights.temporal * t +
      weights.importance * i +
      weights.confidence * c +
      weights.freshness * f;

    scoredEntries.push({
      envelope,
      scores: {
        relevance: Math.round(r * 1000) / 1000,
        temporal: Math.round(t * 1000) / 1000,
        importance: Math.round(i * 1000) / 1000,
        confidence: Math.round(c * 1000) / 1000,
        freshness: Math.round(f * 1000) / 1000,
        total: Math.round(total * 1000) / 1000,
      },
    });
  }

  scoredEntries.sort((a, b) => b.scores.total - a.scores.total);

  // Step 2: Select top L1 winners above minimum relevance/signal threshold, then fetch L2 records
  const minThreshold = query.profile === 'casual_banter' ? 0.45 : 0.22;
  const selectedIds = new Set<string>();
  const selectedMemories: MemoryRecord[] = [];

  for (const candidate of scoredEntries) {
    if (selectedMemories.length >= maxRecords) break;
    if (candidate.scores.total < minThreshold) continue;
    const fullRecord = snapshot.memories[candidate.envelope.id];
    if (fullRecord) {
      selectedIds.add(candidate.envelope.id);
      selectedMemories.push(fullRecord);
    }
  }

  // Step 3: Select relevant Temporal Tree nodes
  const temporalNodes = Object.values(snapshot.temporalNodes)
    .map((node) => ({ node, score: scoreTemporalNode(node, queryTokens, query) }))
    .filter((item) => item.score >= (query.profile === 'historical' ? 0.35 : 0.55))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxTemporalNodes)
    .map((item) => item.node);

  // Step 4: Conditional L0 Evidence Escalation
  const shouldEscalate =
    query.profile !== 'casual_banter' &&
    (Boolean(query.needsEvidence) ||
      selectedMemories.some((m) => m.metadata.confidence < 0.65));

  const evidenceMap = new Map<string, ExperienceRecord>();
  const escalatedMemoryIds = new Set<string>();

  if (shouldEscalate) {
    for (const mem of selectedMemories) {
      if (evidenceMap.size >= maxEvidenceRecords) break;
      if (query.needsEvidence || mem.metadata.confidence < 0.65) {
        for (const refId of mem.metadata.source_refs) {
          if (evidenceMap.size >= maxEvidenceRecords) break;
          const exp = snapshot.experiences[refId];
          if (exp && !evidenceMap.has(exp.id)) {
            evidenceMap.set(exp.id, exp);
            escalatedMemoryIds.add(mem.metadata.id);
          }
        }
      }
    }

    if (evidenceMap.size < maxEvidenceRecords && query.needsEvidence) {
      for (const node of temporalNodes) {
        for (const refId of node.evidence_refs) {
          if (evidenceMap.size >= maxEvidenceRecords) break;
          const exp = snapshot.experiences[refId];
          if (exp && !evidenceMap.has(exp.id)) {
            evidenceMap.set(exp.id, exp);
          }
        }
      }
    }
  }

  const evidenceRecords = Array.from(evidenceMap.values()).sort((a, b) =>
    a.occurredAt.localeCompare(b.occurredAt),
  );

  // Step 5: Assemble full observability RetrievalTrace
  const traceEntries: RetrievalTraceEntry[] = [
    ...scoredEntries.map((item) => {
      const included = selectedIds.has(item.envelope.id);
      return {
        memoryId: item.envelope.id,
        included,
        ...(!included
          ? {
              exclusionReason:
                selectedMemories.length >= maxRecords ? 'budget_top_k_cutoff' : 'below_score_threshold',
            }
          : {}),
        escalatedToEvidence: escalatedMemoryIds.has(item.envelope.id),
        scores: item.scores,
      };
    }),
    ...excludedEntries,
  ];

  const trace: RetrievalTrace = {
    traceId: createPrefixedId('trace', `${query.queryId}:${nowIso}`),
    queryId: query.queryId,
    profile: query.profile,
    weights,
    scannedCount: envelopes.length,
    filteredOutCount: excludedEntries.length,
    selectedIds: selectedMemories.map((m) => m.metadata.id),
    evidenceIdsLoaded: evidenceRecords.map((e) => e.id),
    entries: traceEntries,
    createdAt: nowIso,
  };

  return {
    query,
    memories: selectedMemories,
    temporalNodes,
    evidenceRecords,
    trace,
  };
}
