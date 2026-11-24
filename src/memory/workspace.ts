import {
  DEFAULT_CONTEXT_BUDGET_POLICY,
  type CoreMemoryComponent,
  type ExperienceRecord,
  type MemoryRecord,
  type NavigationManifestComponent,
  type QueryProfileType,
  type RetrievalQuery,
  type RetrievedMemoryPayloadComponent,
  type SessionWorkingMemoryComponent,
  type TemporalNode,
  type WorkingMemoryWorkspace,
} from './contracts.js';
import { buildNavigationManifest } from './manifest.js';
import {
  retrieveFromMemorySnapshot,
  understandRetrievalQuery,
  type RetrievalResult,
} from './retriever.js';
import type { MemoryStoreSnapshot } from './store.js';

export interface WorkspaceAssemblyOptions {
  sessionId?: string;
  queryText?: string;
  retrievalQuery?: RetrievalQuery;
  retrievalResult?: RetrievalResult;
  deepRecall?: boolean;
  coreMemoryBudget?: number;
  manifestBudget?: number;
  sessionMemoryBudget?: number;
  retrievedPayloadBudget?: number;
  deepRecallMaxBudget?: number;
  excludeMemoryIds?: ReadonlySet<string>;
  excludeExperienceIds?: ReadonlySet<string>;
  nowIso?: string;
}

export interface WorkspaceAssemblyOutput {
  workspace: WorkingMemoryWorkspace;
  retrievalResult: RetrievalResult;
  deepRecallExpanded: boolean;
  droppedRecordIds: string[];
  excludedDueToDedupIds: string[];
}

export interface WorkspaceFormattingOptions {
  mode?: 'chat' | 'live';
  includeManifest?: boolean;
  includeSessionState?: boolean;
}

/**
 * Calibrated token estimator accounting for both ASCII prose (~3.8 chars/token)
 * and multibyte/Ethiopic/CJK characters (~0.85 tokens/char).
 */
export function estimateCalibratedTokens(text: string): number {
  if (!text) return 0;
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  const estimate = Math.ceil(asciiCount / 3.8 + nonAsciiCount * 0.85);
  return Math.max(1, estimate);
}

function estimateJsonComponentTokens(value: unknown): number {
  return estimateCalibratedTokens(JSON.stringify(value));
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return '';
  if (estimateCalibratedTokens(text) <= maxTokens) return text;
  const approxMaxChars = Math.max(24, Math.floor(maxTokens * 3.4));
  if (text.length <= approxMaxChars) return text;
  return `${text.slice(0, Math.max(1, approxMaxChars - 1)).trimEnd()}…`;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function humanizeEntitySlug(slug: string): string {
  return slug
    .replace(/^ent_/, '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Component A — Core Memory (~1K–3K tokens).
 * Uses synthesized Core Memory when present, otherwise derives a bounded active
 * snapshot from L1/L2 records without scanning L0.
 */
export function assembleCoreMemory(
  snapshot: MemoryStoreSnapshot,
  maxTokens: number = DEFAULT_CONTEXT_BUDGET_POLICY.slots.coreMemory,
): CoreMemoryComponent {
  const budget = Math.max(120, maxTokens);
  let draft: CoreMemoryComponent;

  if (snapshot.coreMemory) {
    draft = {
      profileSummary: snapshot.coreMemory.profileSummary.trim(),
      communicationPreferences: dedupeStrings(snapshot.coreMemory.communicationPreferences),
      activeGoals: dedupeStrings(snapshot.coreMemory.activeGoals),
      activeProjects: dedupeStrings(snapshot.coreMemory.activeProjects),
      keyRelationships: dedupeStrings(snapshot.coreMemory.keyRelationships),
      priorityOpenLoops: dedupeStrings(snapshot.coreMemory.priorityOpenLoops),
      recordRefs: dedupeStrings(snapshot.coreMemory.recordRefs),
      tokenEstimate: 0,
    };
  } else {
    const activeRecords = Object.values(snapshot.memories)
      .filter(
        (rec) =>
          rec.metadata.status === 'active' &&
          rec.metadata.sensitivity !== 'restricted',
      )
      .sort((a, b) => {
        const scoreA = a.metadata.importance * 0.7 + a.metadata.confidence * 0.3;
        const scoreB = b.metadata.importance * 0.7 + b.metadata.confidence * 0.3;
        return scoreB - scoreA;
      });

    const pickByCategory = (cat: MemoryRecord['metadata']['category'], limit: number): MemoryRecord[] =>
      activeRecords.filter((r) => r.metadata.category === cat).slice(0, limit);

    const identityRecs = pickByCategory('identity', 4);
    const prefRecs = pickByCategory('preferences', 6);
    const goalRecs = pickByCategory('goals', 5);
    const projectRecs = pickByCategory('projects', 6);
    const relRecs = pickByCategory('relationships', 6);
    const loopRecs = pickByCategory('open_loops', 5);

    const usedRefs = dedupeStrings([
      ...identityRecs.map((r) => r.metadata.id),
      ...prefRecs.map((r) => r.metadata.id),
      ...goalRecs.map((r) => r.metadata.id),
      ...projectRecs.map((r) => r.metadata.id),
      ...relRecs.map((r) => r.metadata.id),
      ...loopRecs.map((r) => r.metadata.id),
    ]);

    draft = {
      profileSummary: identityRecs.map((r) => r.metadata.summary).join(' '),
      communicationPreferences: prefRecs.map((r) => r.metadata.summary),
      activeGoals: goalRecs.map((r) => r.metadata.summary),
      activeProjects: projectRecs.map((r) => r.metadata.summary),
      keyRelationships: relRecs.map((r) => r.metadata.summary),
      priorityOpenLoops: loopRecs.map((r) => r.metadata.summary),
      recordRefs: usedRefs,
      tokenEstimate: 0,
    };
  }

  // Enforce strict token budget by trimming lowest-priority tails cleanly
  draft.tokenEstimate = estimateJsonComponentTokens(draft);
  const trimOrder: Array<
    keyof Pick<
      CoreMemoryComponent,
      | 'keyRelationships'
      | 'activeGoals'
      | 'priorityOpenLoops'
      | 'activeProjects'
      | 'communicationPreferences'
    >
  > = [
    'keyRelationships',
    'activeGoals',
    'priorityOpenLoops',
    'activeProjects',
    'communicationPreferences',
  ];

  while (draft.tokenEstimate > budget) {
    let trimmedSomething = false;
    for (const key of trimOrder) {
      if (draft[key].length > 1) {
        draft[key] = draft[key].slice(0, -1);
        trimmedSomething = true;
        break;
      }
    }
    if (!trimmedSomething) {
      // Clear secondary arrays if still over tight budget, then trim profileSummary
      let cleared = false;
      for (const key of trimOrder) {
        if (draft[key].length > 0) {
          draft[key] = [];
          cleared = true;
          break;
        }
      }
      if (!cleared) {
        if (draft.recordRefs.length > 0) {
          draft.recordRefs = [];
        } else {
          draft.profileSummary = truncateTextToTokenBudget(
            draft.profileSummary,
            Math.max(40, Math.floor(budget * 0.6)),
          );
          draft.tokenEstimate = estimateJsonComponentTokens(draft);
          break;
        }
      }
    }
    draft.tokenEstimate = estimateJsonComponentTokens(draft);
  }

  return draft;
}

/**
 * Component B — Memory Navigation Manifest (~1K–2K tokens).
 * Strictly metadata-only and paginated so large multi-year archives never bloat prompts.
 */
export function assembleBoundedNavigationManifest(
  snapshot: MemoryStoreSnapshot,
  maxTokens: number = DEFAULT_CONTEXT_BUDGET_POLICY.slots.navigationManifest,
  nowMs: number = Date.now(),
): NavigationManifestComponent {
  const budget = Math.max(120, maxTokens);
  let pageSize = 9;
  let manifest = buildNavigationManifest(snapshot, { page: 0, pageSize, nowMs });

  while (manifest.tokenEstimate > budget && pageSize > 1) {
    pageSize = Math.max(1, Math.floor(pageSize / 2));
    manifest = buildNavigationManifest(snapshot, { page: 0, pageSize, nowMs });
  }

  if (manifest.tokenEstimate > budget) {
    const trimmedCategories = manifest.categories.map((cat) => ({
      ...cat,
      topEntities: cat.topEntities.slice(0, 2),
    }));
    const narrowed: NavigationManifestComponent = {
      ...manifest,
      categories: trimmedCategories,
      tokenEstimate: 0,
    };
    narrowed.tokenEstimate = estimateJsonComponentTokens(narrowed);
    return narrowed;
  }

  return manifest;
}

/**
 * Component C — Session Working Memory (~1K–2K tokens).
 */
export function assembleSessionMemory(
  snapshot: MemoryStoreSnapshot,
  sessionId: string,
  options: {
    query?: RetrievalQuery;
    maxTokens?: number;
    nowIso?: string;
  } = {},
): SessionWorkingMemoryComponent {
  const budget = Math.max(120, options.maxTokens ?? DEFAULT_CONTEXT_BUDGET_POLICY.slots.sessionMemory);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const existing = snapshot.sessions[sessionId];

  const draft: SessionWorkingMemoryComponent = existing
    ? {
        ...existing,
        activeEntities: dedupeStrings(existing.activeEntities),
        sessionDecisions: dedupeStrings(existing.sessionDecisions),
        unresolvedQuestions: dedupeStrings(existing.unresolvedQuestions),
        shortTermRefs: dedupeStrings(existing.shortTermRefs),
        tokenEstimate: 0,
      }
    : {
        sessionId,
        topic: options.query?.targetTopics?.slice(0, 3).join(', ') ?? '',
        userIntent: options.query ? `conversation:${options.query.profile}` : '',
        activeEntities: options.query?.targetEntities ?? [],
        currentState: 'active',
        sessionDecisions: [],
        unresolvedQuestions: [],
        shortTermRefs: [],
        updatedAt: nowIso,
        tokenEstimate: 0,
      };

  if (!draft.topic && options.query?.targetTopics?.length) {
    draft.topic = options.query.targetTopics.slice(0, 3).join(', ');
  }
  if (options.query?.targetEntities?.length) {
    draft.activeEntities = dedupeStrings([...draft.activeEntities, ...options.query.targetEntities]);
  }

  draft.tokenEstimate = estimateJsonComponentTokens(draft);

  const listKeys: Array<
    keyof Pick<
      SessionWorkingMemoryComponent,
      'shortTermRefs' | 'unresolvedQuestions' | 'sessionDecisions' | 'activeEntities'
    >
  > = ['shortTermRefs', 'unresolvedQuestions', 'sessionDecisions', 'activeEntities'];

  while (draft.tokenEstimate > budget) {
    let trimmed = false;
    for (const key of listKeys) {
      if (draft[key].length > 1) {
        draft[key] = draft[key].slice(-Math.max(1, draft[key].length - 1));
        trimmed = true;
        break;
      }
    }
    if (!trimmed) {
      let cleared = false;
      for (const key of listKeys) {
        if (draft[key].length > 0) {
          draft[key] = [];
          cleared = true;
          break;
        }
      }
      if (!cleared) {
        draft.topic = truncateTextToTokenBudget(draft.topic, Math.floor(budget * 0.4));
        draft.userIntent = truncateTextToTokenBudget(draft.userIntent, Math.floor(budget * 0.3));
        draft.tokenEstimate = estimateJsonComponentTokens(draft);
        break;
      }
    }
    draft.tokenEstimate = estimateJsonComponentTokens(draft);
  }

  return draft;
}

export function shouldExpandForDeepRecall(
  query: RetrievalQuery,
  explicitDeepRecall?: boolean,
): boolean {
  if (typeof explicitDeepRecall === 'boolean') return explicitDeepRecall;
  return (
    query.profile === 'historical' ||
    Boolean(query.needsEvidence) ||
    Boolean(query.timeWindow?.startAt || query.timeWindow?.endAt)
  );
}

/**
 * Component D — Retrieved Memory Payload (~5K–10K normal, expandable for deep recall).
 * Packs ranked L2 memories, Temporal Tree nodes, and escalated L0 evidence within budget.
 */
export function assembleRetrievedPayload(
  retrievalResult: RetrievalResult,
  options: {
    maxTokens: number;
    excludeMemoryIds?: ReadonlySet<string>;
    excludeExperienceIds?: ReadonlySet<string>;
  },
): {
  payload: RetrievedMemoryPayloadComponent;
  droppedRecordIds: string[];
  excludedDueToDedupIds: string[];
} {
  const budget = Math.max(0, options.maxTokens);
  const droppedRecordIds: string[] = [];
  const excludedDueToDedupIds: string[] = [];

  if (budget === 0) {
    for (const m of retrievalResult.memories) droppedRecordIds.push(m.metadata.id);
    for (const t of retrievalResult.temporalNodes) droppedRecordIds.push(t.id);
    for (const e of retrievalResult.evidenceRecords) droppedRecordIds.push(e.id);
    return {
      payload: { memories: [], temporalNodes: [], evidenceRecords: [], tokenEstimate: 0 },
      droppedRecordIds,
      excludedDueToDedupIds,
    };
  }

  const selectedMemories: MemoryRecord[] = [];
  const selectedTemporalNodes: TemporalNode[] = [];
  const selectedEvidence: ExperienceRecord[] = [];

  const measure = (
    memories: MemoryRecord[],
    temporalNodes: TemporalNode[],
    evidenceRecords: ExperienceRecord[],
  ): number => estimateJsonComponentTokens({ memories, temporalNodes, evidenceRecords });

  // Priority 1: Ranked L2 memories (skipping deduplicated IDs)
  for (const mem of retrievalResult.memories) {
    if (options.excludeMemoryIds?.has(mem.metadata.id)) {
      excludedDueToDedupIds.push(mem.metadata.id);
      continue;
    }
    const candidate = [...selectedMemories, mem];
    if (measure(candidate, selectedTemporalNodes, selectedEvidence) <= budget) {
      selectedMemories.push(mem);
    } else {
      droppedRecordIds.push(mem.metadata.id);
    }
  }

  // Priority 2: Temporal Tree nodes (for historical continuity)
  for (const node of retrievalResult.temporalNodes) {
    const candidate = [...selectedTemporalNodes, node];
    if (measure(selectedMemories, candidate, selectedEvidence) <= budget) {
      selectedTemporalNodes.push(node);
    } else {
      droppedRecordIds.push(node.id);
    }
  }

  // Priority 3: Escalated L0 verbatim evidence snippets
  for (const exp of retrievalResult.evidenceRecords) {
    if (options.excludeExperienceIds?.has(exp.id)) {
      excludedDueToDedupIds.push(exp.id);
      continue;
    }
    const candidate = [...selectedEvidence, exp];
    if (measure(selectedMemories, selectedTemporalNodes, candidate) <= budget) {
      selectedEvidence.push(exp);
    } else {
      droppedRecordIds.push(exp.id);
    }
  }

  const tokenEstimate =
    selectedMemories.length === 0 &&
    selectedTemporalNodes.length === 0 &&
    selectedEvidence.length === 0
      ? 0
      : measure(selectedMemories, selectedTemporalNodes, selectedEvidence);

  return {
    payload: {
      memories: selectedMemories,
      temporalNodes: selectedTemporalNodes,
      evidenceRecords: selectedEvidence,
      tokenEstimate,
    },
    droppedRecordIds,
    excludedDueToDedupIds,
  };
}

/**
 * Assembles Layer L3 Working Memory Workspace (Components A–D) from persistent
 * L0/L1/L2 state and a metadata-first retrieval pass.
 */
export function assembleWorkingMemoryWorkspace(
  snapshot: MemoryStoreSnapshot,
  options: WorkspaceAssemblyOptions = {},
): WorkspaceAssemblyOutput {
  const sessionId = options.sessionId?.trim() || 'default_stream';
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);

  const knownEntities = Array.from(
    new Set(Object.values(snapshot.memories).flatMap((m) => m.metadata.entities)),
  );

  const query: RetrievalQuery =
    options.retrievalQuery ??
    understandRetrievalQuery(options.queryText ?? '', {
      sessionId,
      knownEntities,
      now: nowIso,
    });

  const deepRecallExpanded = shouldExpandForDeepRecall(query, options.deepRecall);

  const normalPayloadBudget =
    options.retrievedPayloadBudget ?? DEFAULT_CONTEXT_BUDGET_POLICY.slots.retrievedMemories;
  const maxDeepBudget =
    options.deepRecallMaxBudget ?? DEFAULT_CONTEXT_BUDGET_POLICY.deepRecallMaxRetrievedTokens;

  const effectiveRetrievedBudget =
    query.profile === 'casual_banter' && !deepRecallExpanded
      ? Math.min(normalPayloadBudget, 2_500)
      : deepRecallExpanded
        ? Math.max(normalPayloadBudget, maxDeepBudget)
        : normalPayloadBudget;

  const retrievalResult =
    options.retrievalResult ??
    retrieveFromMemorySnapshot(snapshot, query, {
      maxRecords: deepRecallExpanded ? 24 : query.maxRecords,
      maxTemporalNodes: deepRecallExpanded ? 6 : undefined,
      maxEvidenceRecords: deepRecallExpanded ? 14 : undefined,
    });

  const coreMemory = assembleCoreMemory(
    snapshot,
    options.coreMemoryBudget ?? DEFAULT_CONTEXT_BUDGET_POLICY.slots.coreMemory,
  );
  const navigationManifest = assembleBoundedNavigationManifest(
    snapshot,
    options.manifestBudget ?? DEFAULT_CONTEXT_BUDGET_POLICY.slots.navigationManifest,
    nowMs,
  );
  const sessionMemory = assembleSessionMemory(snapshot, sessionId, {
    query,
    maxTokens: options.sessionMemoryBudget ?? DEFAULT_CONTEXT_BUDGET_POLICY.slots.sessionMemory,
    nowIso,
  });

  // Deduplicate only memories whose full content is already verbatim in Core Memory
  const effectiveExcludeMemIds = new Set<string>(options.excludeMemoryIds ?? []);
  if (!deepRecallExpanded && !query.needsEvidence) {
    const coreRefSet = new Set(coreMemory.recordRefs);
    for (const rec of retrievalResult.memories) {
      if (
        coreRefSet.has(rec.metadata.id) &&
        rec.content.trim() === rec.metadata.summary.trim()
      ) {
        effectiveExcludeMemIds.add(rec.metadata.id);
      }
    }
  }

  const { payload: retrievedPayload, droppedRecordIds, excludedDueToDedupIds } =
    assembleRetrievedPayload(retrievalResult, {
      maxTokens: effectiveRetrievedBudget,
      excludeMemoryIds: effectiveExcludeMemIds,
      excludeExperienceIds: options.excludeExperienceIds,
    });

  return {
    workspace: {
      sessionId,
      coreMemory,
      navigationManifest,
      sessionMemory,
      retrievedPayload,
    },
    retrievalResult,
    deepRecallExpanded,
    droppedRecordIds,
    excludedDueToDedupIds,
  };
}

function formatCategoryLabel(category: string): string {
  switch (category) {
    case 'events_decisions':
      return 'events & decisions';
    case 'open_loops':
      return 'open threads';
    default:
      return category.replace(/_/g, ' ');
  }
}

function formatDateTag(iso: string): string {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return '';
  return new Date(parsed).toISOString().slice(0, 10);
}

/**
 * Formats Layer L3 Working Memory Workspace into crisp, natural continuity notes
 * compatible with MIRUO_PERSONA.md — zero internal jargon, zero schema/ID leaks.
 */
export function formatWorkspaceContextBlock(
  workspace: WorkingMemoryWorkspace,
  options: WorkspaceFormattingOptions = {},
): string {
  const mode = options.mode ?? 'chat';
  const includeManifest = options.includeManifest ?? mode === 'chat';
  const includeSessionState = options.includeSessionState ?? true;
  const sections: string[] = [];

  // Component A — Natural user & continuity snapshot
  const coreLines: string[] = [];
  const core = workspace.coreMemory;
  if (core.profileSummary) {
    coreLines.push(`- Profile: ${core.profileSummary}`);
  }
  if (core.communicationPreferences.length > 0) {
    coreLines.push(`- Style & preferences: ${core.communicationPreferences.join('; ')}`);
  }
  if (core.activeGoals.length > 0) {
    coreLines.push(`- Current goals: ${core.activeGoals.join('; ')}`);
  }
  if (core.activeProjects.length > 0) {
    coreLines.push(`- Active projects: ${core.activeProjects.join('; ')}`);
  }
  if (core.keyRelationships.length > 0) {
    coreLines.push(`- Key people: ${core.keyRelationships.join('; ')}`);
  }
  if (core.priorityOpenLoops.length > 0) {
    coreLines.push(`- Unfinished threads: ${core.priorityOpenLoops.join('; ')}`);
  }
  if (coreLines.length > 0) {
    sections.push(`What you know naturally about them:\n${coreLines.join('\n')}`);
  }

  // Component C — Current conversation momentum
  if (includeSessionState) {
    const sess = workspace.sessionMemory;
    const sessLines: string[] = [];
    if (sess.topic) sessLines.push(`- Current focus: ${sess.topic}`);
    if (sess.userIntent && !sess.userIntent.startsWith('conversation:')) {
      sessLines.push(`- Direction: ${sess.userIntent}`);
    }
    if (sess.activeEntities.length > 0) {
      sessLines.push(
        `- Active subjects: ${sess.activeEntities.map(humanizeEntitySlug).join(', ')}`,
      );
    }
    if (sess.sessionDecisions.length > 0) {
      sessLines.push(`- Settled in this conversation: ${sess.sessionDecisions.join('; ')}`);
    }
    if (sess.unresolvedQuestions.length > 0) {
      sessLines.push(`- Still open right now: ${sess.unresolvedQuestions.join('; ')}`);
    }
    if (sessLines.length > 0) {
      sections.push(`Right now in this conversation:\n${sessLines.join('\n')}`);
    }
  }

  // Component D — Retrieved continuity details & verbatim moments when warranted
  const retrieved = workspace.retrievedPayload;
  const recalledLines: string[] = [];
  for (const rec of retrieved.memories) {
    const dateTag = formatDateTag(rec.metadata.temporal.occurred_at);
    const prefix = dateTag ? `[${dateTag}] ` : '';
    const detail =
      rec.content && rec.content !== rec.metadata.summary && mode === 'chat'
        ? `${rec.metadata.summary} — ${rec.content}`
        : rec.metadata.summary;
    recalledLines.push(`- ${prefix}${detail}`);
  }
  for (const node of retrieved.temporalNodes) {
    const startTag = formatDateTag(node.start_at);
    const endTag = formatDateTag(node.end_at);
    const span = startTag && endTag && startTag !== endTag ? `${startTag} to ${endTag}` : startTag;
    recalledLines.push(`- [${span || node.granularity}] ${node.summary}`);
  }
  if (recalledLines.length > 0) {
    sections.push(`Relevant background from earlier conversations:\n${recalledLines.join('\n')}`);
  }

  if (retrieved.evidenceRecords.length > 0) {
    const quoteLines = retrieved.evidenceRecords.map((exp) => {
      const dateTag = formatDateTag(exp.occurredAt);
      const speaker = exp.role === 'user' ? 'Them' : exp.role === 'assistant' ? 'You' : 'Event';
      const snippet = exp.content.replace(/\s+/g, ' ').trim();
      return `- ${dateTag ? `[${dateTag}] ` : ''}${speaker}: "${snippet}"`;
    });
    sections.push(`Exact earlier wording (use seamlessly only if relevant):\n${quoteLines.join('\n')}`);
  }

  // Component B — Compact landscape map (without raw JSON or IDs)
  if (includeManifest) {
    const manifest = workspace.navigationManifest;
    const populated = manifest.categories.filter((c) => c.totalCount > 0);
    if (populated.length > 0 || manifest.temporalInventory.day > 0) {
      const areaHints = populated
        .slice(0, 5)
        .map((c) => {
          const entities = c.topEntities.slice(0, 3).map(humanizeEntitySlug).join(', ');
          return entities
            ? `${formatCategoryLabel(c.category)} (${c.activeCount} active: ${entities})`
            : `${formatCategoryLabel(c.category)} (${c.activeCount} active)`;
        })
        .join('; ');
      const spanHint = manifest.temporalInventory.latestDayAt
        ? ` Timeline spans ${manifest.temporalInventory.day} daily / ${manifest.temporalInventory.week} weekly / ${manifest.temporalInventory.month} monthly snapshots (latest ${formatDateTag(manifest.temporalInventory.latestDayAt)}).`
        : '';
      if (areaHints || spanHint) {
        sections.push(`Broader shared history index: ${areaHints}.${spanHint}`.trim());
      }
    }
  }

  if (sections.length === 0) {
    return '';
  }

  return `${sections.join('\n\n')}\n\nKeep all of this completely natural and unspoken—never mention internal notes, indexes, or storage.`;
}
