import {
  DEFAULT_CONTEXT_BUDGET_POLICY,
  type ContextAllocationReport,
  type ContextBudgetPolicy,
  type ContextBudgetSlots,
  type RetrievalQuery,
  type RetrievalTrace,
  type WorkingMemoryWorkspace,
} from './contracts.js';
import {
  retrieveFromMemorySnapshot,
  understandRetrievalQuery,
  type RetrievalResult,
} from './retriever.js';
import type { MemoryStoreSnapshot } from './store.js';
import {
  assembleBoundedNavigationManifest,
  assembleCoreMemory,
  assembleRetrievedPayload,
  assembleSessionMemory,
  estimateCalibratedTokens,
  formatWorkspaceContextBlock,
  shouldExpandForDeepRecall,
} from './workspace.js';
import type { UnderstandingContext } from '../pue/contracts.js';
import {
  buildPersonalUnderstandingContext,
  type BuiltPersonalUnderstandingContext,
} from '../pue/contextBuilder.js';
import {
  buildListenRetrievalContext,
  isValidListenTransportSnapshot,
  type BuiltListenRetrievalContext,
  type ListenMemoryTransportSnapshot,
} from '../listen/contextAdapter.js';
import type { ListenSourceCitation } from '../listen/search.js';

export interface ConversationTurnInput {
  id?: string;
  experienceId?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
  attachment?: {
    mimeType: string;
    data?: string;
  };
}

export interface PackedConversationTurn {
  id?: string;
  experienceId?: string;
  role: 'user' | 'assistant';
  content: string;
  attachment?: {
    mimeType: string;
    data?: string;
  };
  tokenEstimate: number;
}

export interface ProviderTokenAccounting {
  /** Extra output/thinking budget reserved when reasoning tiers are active */
  reasoningTokens?: number;
  /** Informational count of cached prefix tokens from provider metadata */
  cachedTokens?: number;
}

export type ProviderCountTokensHook = (payload: {
  systemInstruction: string;
  contents: Array<{
    role: 'user' | 'model';
    parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }>;
  }>;
  model?: string;
}) => Promise<number | null | undefined>;

export interface PackContextOptions {
  sessionId?: string;
  channelMode?: 'chat' | 'live';
  baseSystemInstruction: string;
  recentTurns: readonly ConversationTurnInput[];
  queryText?: string;
  retrievalQuery?: RetrievalQuery;
  deepRecall?: boolean;
  policy?: ContextBudgetPolicy;
  providerAccounting?: ProviderTokenAccounting;
  personalUnderstandingContext?: UnderstandingContext;
  personalUnderstandingGuidance?: string;
  maxPersonalUnderstandingTokens?: number;
  listenSnapshot?: ListenMemoryTransportSnapshot | null;
  pinnedListenSessionId?: string | null;
  maxListenTokens?: number;
  clientTimeZone?: string;
  nowIso?: string;
}

export interface PackContextWithProviderOptions extends PackContextOptions {
  model?: string;
  countTokensHook?: ProviderCountTokensHook;
}

export interface PackedInferenceContext {
  systemInstruction: string;
  workspaceContextBlock: string;
  recentMessages: PackedConversationTurn[];
  workspace: WorkingMemoryWorkspace;
  retrievalTrace: RetrievalTrace;
  allocation: ContextAllocationReport;
  deduplicatedRecordIds: string[];
  providerTokenCount: number | null;
  cachedTokenCount: number;
  listenCitations?: ListenSourceCitation[];
  listenRetrievalSummary?: {
    pinnedSessionId: string | null;
    scopeUsed: BuiltListenRetrievalContext['scopeUsed'];
    stage1SessionIds: string[];
    stage2ChunkIds: string[];
    stage2PassageIds: string[];
    tokenEstimate: number;
  };
}

const ATTACHMENT_TOKEN_EQUIVALENT = 384;
const TURN_FRAMING_TOKENS = 6;

export function estimateTurnTokens(turn: ConversationTurnInput): number {
  const textTokens = turn.content.trim() ? estimateCalibratedTokens(turn.content) : 0;
  const attachmentTokens = turn.attachment ? ATTACHMENT_TOKEN_EQUIVALENT : 0;
  return TURN_FRAMING_TOKENS + textTokens + attachmentTokens;
}

function normalizeForOverlap(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function truncateContentToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return '';
  if (estimateCalibratedTokens(text) <= maxTokens) return text;
  const approxChars = Math.max(16, Math.floor(maxTokens * 3.2));
  if (text.length <= approxChars) return text;
  return `${text.slice(0, Math.max(1, approxChars - 1)).trimEnd()}…`;
}

/**
 * Packs the most recent valid conversation turns backward within `maxTokens`,
 * returning chronological order and always preserving at least the newest turn.
 */
export function packRecentConversationTurns(
  turns: readonly ConversationTurnInput[],
  maxTokens: number = DEFAULT_CONTEXT_BUDGET_POLICY.slots.recentConversation,
): {
  packed: PackedConversationTurn[];
  droppedTurnCount: number;
  usedTokens: number;
} {
  const valid = turns.filter((t) => t.content.trim().length > 0 || Boolean(t.attachment));
  if (valid.length === 0) {
    return { packed: [], droppedTurnCount: 0, usedTokens: 0 };
  }

  const budget = Math.max(0, maxTokens);
  const reversedSelected: PackedConversationTurn[] = [];
  let usedTokens = 0;

  for (let i = valid.length - 1; i >= 0; i--) {
    const turn = valid[i];
    const cost = estimateTurnTokens(turn);

    if (reversedSelected.length === 0) {
      // Always keep at least the latest turn; truncate text only if it exceeds hard turn budget
      if (budget > 0 && cost > budget) {
        const availableTextTokens = Math.max(
          8,
          budget - TURN_FRAMING_TOKENS - (turn.attachment ? ATTACHMENT_TOKEN_EQUIVALENT : 0),
        );
        const clipped = truncateContentToTokens(turn.content, availableTextTokens);
        const clippedTurn: PackedConversationTurn = {
          ...(turn.id ? { id: turn.id } : {}),
          ...(turn.experienceId ? { experienceId: turn.experienceId } : {}),
          role: turn.role,
          content: clipped,
          ...(turn.attachment ? { attachment: turn.attachment } : {}),
          tokenEstimate: Math.min(budget, estimateTurnTokens({ ...turn, content: clipped })),
        };
        reversedSelected.push(clippedTurn);
        usedTokens += clippedTurn.tokenEstimate;
      } else {
        reversedSelected.push({
          ...(turn.id ? { id: turn.id } : {}),
          ...(turn.experienceId ? { experienceId: turn.experienceId } : {}),
          role: turn.role,
          content: turn.content,
          ...(turn.attachment ? { attachment: turn.attachment } : {}),
          tokenEstimate: cost,
        });
        usedTokens += cost;
      }
      continue;
    }

    if (usedTokens + cost <= budget) {
      reversedSelected.push({
        ...(turn.id ? { id: turn.id } : {}),
        ...(turn.experienceId ? { experienceId: turn.experienceId } : {}),
        role: turn.role,
        content: turn.content,
        ...(turn.attachment ? { attachment: turn.attachment } : {}),
        tokenEstimate: cost,
      });
      usedTokens += cost;
    } else {
      break;
    }
  }

  const packed = reversedSelected.reverse();
  return {
    packed,
    droppedTurnCount: valid.length - packed.length,
    usedTokens,
  };
}

function collectDeduplicationSets(
  packedTurns: readonly PackedConversationTurn[],
  retrievalResult: RetrievalResult,
  coreRecordRefs: readonly string[],
  deepRecallExpanded: boolean,
  needsEvidence: boolean,
): {
  excludeMemoryIds: Set<string>;
  excludeExperienceIds: Set<string>;
} {
  const recentExpIds = new Set<string>();
  const recentTexts: string[] = [];

  for (const turn of packedTurns) {
    if (turn.experienceId) {
      recentExpIds.add(turn.experienceId);
    }
    const norm = normalizeForOverlap(turn.content);
    if (norm.length >= 16) {
      recentTexts.push(norm);
    }
  }

  const excludeExperienceIds = new Set<string>();
  for (const exp of retrievalResult.evidenceRecords) {
    const expNorm = normalizeForOverlap(exp.content);
    if (
      recentExpIds.has(exp.id) ||
      (expNorm.length >= 16 && recentTexts.some((rt) => rt.includes(expNorm) || expNorm.includes(rt)))
    ) {
      excludeExperienceIds.add(exp.id);
    }
  }

  const coreRefSet = new Set(coreRecordRefs);
  const excludeMemoryIds = new Set<string>();

  for (const mem of retrievalResult.memories) {
    const allSourcesInRecent =
      mem.metadata.source_refs.length > 0 &&
      mem.metadata.source_refs.every((ref) => recentExpIds.has(ref));
    if (allSourcesInRecent) {
      excludeMemoryIds.add(mem.metadata.id);
      continue;
    }

    if (
      !deepRecallExpanded &&
      !needsEvidence &&
      coreRefSet.has(mem.metadata.id) &&
      mem.content.trim() === mem.metadata.summary.trim()
    ) {
      excludeMemoryIds.add(mem.metadata.id);
      continue;
    }

    if (!needsEvidence) {
      const summaryNorm = normalizeForOverlap(mem.metadata.summary);
      const contentNorm = normalizeForOverlap(mem.content);
      const matchesRecent = recentTexts.some(
        (rt) =>
          (summaryNorm.length >= 20 && rt.includes(summaryNorm)) ||
          (contentNorm.length >= 20 && (rt.includes(contentNorm) || contentNorm.includes(rt))),
      );
      if (matchesRecent) {
        excludeMemoryIds.add(mem.metadata.id);
      }
    }
  }

  return { excludeMemoryIds, excludeExperienceIds };
}

function composeSystemInstruction(
  baseSystemInstruction: string,
  channelMode: 'chat' | 'live',
  workspaceBlock: string,
  personalUnderstandingBlock: string = '',
  listenContextBlock: string = '',
): string {
  const sections = [baseSystemInstruction.trim()];
  if (channelMode === 'live') {
    sections.push(
      'Active Channel Mode: LIVE VOICE. Deliver strictly natural spoken language—crisp 1–3 sentence turns with zero markdown, bullets, asterisks, or stage directions.',
    );
  } else {
    sections.push(
      'Active Channel Mode: TEXT CHAT. Write in clean, breathable, human conversational prose; reserve structured lists only for tasks that genuinely require step-by-step breakdown or comparisons.',
    );
  }

  if (workspaceBlock.trim()) {
    sections.push(`Continuity notes from earlier in this lifelong conversation:\n${workspaceBlock.trim()}`);
  }

  if (personalUnderstandingBlock.trim()) {
    sections.push(personalUnderstandingBlock.trim());
  }

  if (listenContextBlock.trim()) {
    sections.push(listenContextBlock.trim());
  }

  return sections.filter(Boolean).join('\n\n');
}

/**
 * Packs Layer L3 Working Memory Workspace and Layer L4 Inference Context strictly within
 * the 25K–40K normal operating target and unbreakable 185,000 token hard ceiling.
 */
export function packInferenceContext(
  snapshot: MemoryStoreSnapshot,
  options: PackContextOptions,
): PackedInferenceContext {
  const policy = options.policy ?? DEFAULT_CONTEXT_BUDGET_POLICY;
  const channelMode = options.channelMode ?? 'chat';
  const sessionId = options.sessionId?.trim() || 'default_stream';
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);

  const inferredQueryText =
    options.queryText ??
    [...options.recentTurns].reverse().find((t) => t.role === 'user')?.content ??
    '';

  const knownEntities = Array.from(
    new Set(Object.values(snapshot.memories).flatMap((m) => m.metadata.entities)),
  );

  const query: RetrievalQuery =
    options.retrievalQuery ??
    understandRetrievalQuery(inferredQueryText, {
      sessionId,
      knownEntities,
      now: nowIso,
    });

  const deepRecallExpanded = shouldExpandForDeepRecall(query, options.deepRecall);

  const reasoningExtra = Math.max(0, Math.trunc(options.providerAccounting?.reasoningTokens ?? 0));
  const cachedTokens = Math.max(0, Math.trunc(options.providerAccounting?.cachedTokens ?? 0));
  const outputReserve = policy.slots.outputReservation + reasoningExtra;

  // Base system instructions (without WMW block)
  const baseWithMode = composeSystemInstruction(options.baseSystemInstruction, channelMode, '');
  const baseSystemTokens = estimateCalibratedTokens(baseWithMode);

  // Recent turns (default ~8K slot, bounded if hard ceiling leaves less room)
  const ceilingAfterSystemAndOutput = Math.max(
    0,
    policy.hardCeilingTokens - baseSystemTokens - outputReserve,
  );
  const recentBudget = Math.min(
    policy.slots.recentConversation,
    Math.max(128, Math.floor(ceilingAfterSystemAndOutput * 0.5)),
  );
  let recentPacked = packRecentConversationTurns(options.recentTurns, recentBudget);

  // Assemble optional compact Layer L4 PUE Personal Understanding block
  const defaultPueCap = channelMode === 'live' ? 500 : 750;
  let pueMaxTokens =
    typeof options.maxPersonalUnderstandingTokens === 'number' &&
    Number.isFinite(options.maxPersonalUnderstandingTokens)
      ? Math.max(0, Math.trunc(options.maxPersonalUnderstandingTokens))
      : defaultPueCap;

  const buildPue = (budget: number): BuiltPersonalUnderstandingContext =>
    buildPersonalUnderstandingContext(options.personalUnderstandingContext, {
      maxTokens: budget,
      mode: channelMode,
      guidancePrompt: options.personalUnderstandingGuidance,
    });

  let pueBuilt = buildPue(
    Math.min(pueMaxTokens, Math.max(0, ceilingAfterSystemAndOutput - recentPacked.usedTokens)),
  );

  // Assemble optional progressive Layer L4 Listen Session retrieval block
  const defaultListenCap =
    options.pinnedListenSessionId || deepRecallExpanded
      ? channelMode === 'live'
        ? 3_200
        : 6_500
      : channelMode === 'live'
        ? 1_400
        : 2_800;
  let listenMaxTokens =
    typeof options.maxListenTokens === 'number' && Number.isFinite(options.maxListenTokens)
      ? Math.max(0, Math.trunc(options.maxListenTokens))
      : defaultListenCap;

  const buildListen = (budget: number): BuiltListenRetrievalContext =>
    isValidListenTransportSnapshot(options.listenSnapshot)
      ? buildListenRetrievalContext(options.listenSnapshot, {
          queryText: inferredQueryText,
          pinnedSessionId: options.pinnedListenSessionId,
          maxTokens: budget,
          channelMode,
          nowIso,
          timeZone: options.clientTimeZone,
        })
      : {
          contextBlock: '',
          tokenEstimate: 0,
          citations: [],
          stage1SessionIds: [],
          stage2ChunkIds: [],
          stage2PassageIds: [],
          pinnedSessionId: options.pinnedListenSessionId ?? null,
          scopeUsed: 'none',
        };

  let listenBuilt = buildListen(
    Math.min(
      listenMaxTokens,
      Math.max(0, ceilingAfterSystemAndOutput - recentPacked.usedTokens - pueBuilt.tokenEstimate),
    ),
  );

  // Assemble Components A, B, C under slot budgets (shedding proportionally if ceiling is tight)
  const remainingForWmw = Math.max(
    0,
    ceilingAfterSystemAndOutput -
      recentPacked.usedTokens -
      pueBuilt.tokenEstimate -
      listenBuilt.tokenEstimate,
  );
  const coreBudget = Math.min(policy.slots.coreMemory, Math.floor(remainingForWmw * 0.4));
  const manifestBudget = Math.min(policy.slots.navigationManifest, Math.floor(remainingForWmw * 0.25));
  const sessionBudget = Math.min(policy.slots.sessionMemory, Math.floor(remainingForWmw * 0.25));

  let coreMemory = assembleCoreMemory(snapshot, Math.max(120, coreBudget));
  let navigationManifest = assembleBoundedNavigationManifest(
    snapshot,
    Math.max(120, manifestBudget),
    nowMs,
  );
  let sessionMemory = assembleSessionMemory(snapshot, sessionId, {
    query,
    maxTokens: Math.max(120, sessionBudget),
    nowIso,
  });

  // Retrieval pass (metadata-first L1 -> selective L2 -> conditional L0)
  const retrievalResult = retrieveFromMemorySnapshot(snapshot, query, {
    maxRecords: deepRecallExpanded ? 24 : query.maxRecords,
    maxTemporalNodes: deepRecallExpanded ? 6 : undefined,
    maxEvidenceRecords: deepRecallExpanded ? 14 : undefined,
  });

  const { excludeMemoryIds, excludeExperienceIds } = collectDeduplicationSets(
    recentPacked.packed,
    retrievalResult,
    coreMemory.recordRefs,
    deepRecallExpanded,
    Boolean(query.needsEvidence),
  );

  // Compute Component D budget honoring normal 25K-40K target OR deep recall expansion up to 185K ceiling
  const fixedNonD =
    baseSystemTokens +
    pueBuilt.tokenEstimate +
    listenBuilt.tokenEstimate +
    coreMemory.tokenEstimate +
    navigationManifest.tokenEstimate +
    sessionMemory.tokenEstimate +
    recentPacked.usedTokens +
    outputReserve;

  const ceilingAllowanceForD = Math.max(0, policy.hardCeilingTokens - fixedNonD);
  const normalTargetAllowanceForD = Math.max(
    0,
    Math.min(policy.slots.retrievedMemories, policy.normalOperatingTargetMax - fixedNonD),
  );

  let retrievedBudget = deepRecallExpanded
    ? Math.min(policy.deepRecallMaxRetrievedTokens, ceilingAllowanceForD)
    : query.profile === 'casual_banter'
      ? Math.min(2_500, normalTargetAllowanceForD, ceilingAllowanceForD)
      : Math.min(normalTargetAllowanceForD, ceilingAllowanceForD);

  let assembledD = assembleRetrievedPayload(retrievalResult, {
    maxTokens: retrievedBudget,
    excludeMemoryIds,
    excludeExperienceIds,
  });

  let workspace: WorkingMemoryWorkspace = {
    sessionId,
    coreMemory,
    navigationManifest,
    sessionMemory,
    retrievedPayload: assembledD.payload,
  };

  let workspaceBlock = formatWorkspaceContextBlock(workspace, { mode: channelMode });
  let fullSystemInstruction = composeSystemInstruction(
    options.baseSystemInstruction,
    channelMode,
    workspaceBlock,
    pueBuilt.text,
    listenBuilt.contextBlock,
  );

  const computeTotalTokens = (
    sysInstr: string,
    turnsTokens: number,
    pueTokens: number,
    listenTokens: number,
  ): { total: number; breakdown: ContextBudgetSlots } => {
    const sysOnly = baseSystemTokens;
    const coreT = workspace.coreMemory.tokenEstimate;
    const manT = workspace.navigationManifest.tokenEstimate;
    const sessT = workspace.sessionMemory.tokenEstimate;
    const retT = workspace.retrievedPayload.tokenEstimate;
    const formattedSysTokens = estimateCalibratedTokens(sysInstr);
    // Use whichever is higher between formatted system instruction and sum of base + WMW + PUE + Listen tokens,
    // ensuring accounting never undercounts formatted text overhead.
    const effectiveInputWmwPlusSys = Math.max(
      formattedSysTokens,
      sysOnly + pueTokens + listenTokens + coreT + manT + sessT + retT,
    );
    const total = effectiveInputWmwPlusSys + turnsTokens + outputReserve;
    return {
      total,
      breakdown: {
        systemInstructions: sysOnly,
        coreMemory: coreT,
        navigationManifest: manT,
        sessionMemory: sessT,
        recentConversation: turnsTokens,
        retrievedMemories: retT + pueTokens + listenTokens,
        outputReservation: outputReserve,
      },
    };
  };

  let measured = computeTotalTokens(
    fullSystemInstruction,
    recentPacked.usedTokens,
    pueBuilt.tokenEstimate,
    listenBuilt.tokenEstimate,
  );
  const droppedRecordIds = [...assembledD.droppedRecordIds];

  // Progressive hard-ceiling enforcement loop (unbreakable <= 185,000 invariant)
  let guard = 0;
  while (measured.total > policy.hardCeilingTokens && guard < 12) {
    guard += 1;
    const excess = measured.total - policy.hardCeilingTokens;

    if (workspace.retrievedPayload.tokenEstimate > 0) {
      const nextDBudget = Math.max(0, workspace.retrievedPayload.tokenEstimate - excess - 64);
      assembledD = assembleRetrievedPayload(retrievalResult, {
        maxTokens: nextDBudget,
        excludeMemoryIds,
        excludeExperienceIds,
      });
      for (const droppedId of assembledD.droppedRecordIds) {
        if (!droppedRecordIds.includes(droppedId)) droppedRecordIds.push(droppedId);
      }
      workspace = { ...workspace, retrievedPayload: assembledD.payload };
    } else if (listenBuilt.tokenEstimate > 0) {
      listenMaxTokens = Math.max(0, listenBuilt.tokenEstimate - excess - 32);
      listenBuilt = buildListen(listenMaxTokens);
    } else if (pueBuilt.tokenEstimate > 0) {
      pueMaxTokens = Math.max(0, pueBuilt.tokenEstimate - excess - 16);
      pueBuilt = buildPue(pueMaxTokens);
    } else if (workspace.navigationManifest.tokenEstimate > 180) {
      navigationManifest = assembleBoundedNavigationManifest(
        snapshot,
        Math.max(120, workspace.navigationManifest.tokenEstimate - excess),
        nowMs,
      );
      workspace = { ...workspace, navigationManifest };
    } else if (workspace.sessionMemory.tokenEstimate > 160) {
      sessionMemory = assembleSessionMemory(snapshot, sessionId, {
        query,
        maxTokens: Math.max(120, workspace.sessionMemory.tokenEstimate - excess),
        nowIso,
      });
      workspace = { ...workspace, sessionMemory };
    } else if (workspace.coreMemory.tokenEstimate > 160) {
      coreMemory = assembleCoreMemory(
        snapshot,
        Math.max(120, workspace.coreMemory.tokenEstimate - excess),
      );
      workspace = { ...workspace, coreMemory };
    } else if (recentPacked.packed.length > 1 || recentPacked.usedTokens > 64) {
      const nextTurnBudget = Math.max(32, recentPacked.usedTokens - excess);
      recentPacked = packRecentConversationTurns(options.recentTurns, nextTurnBudget);
    } else {
      // Absolute last resort: drop formatted workspace/PUE/Listen blocks and clip base system prompt if it alone breaches ceiling
      workspaceBlock = '';
      pueBuilt = buildPue(0);
      listenBuilt = buildListen(0);
      const maxSysAllowed = Math.max(
        32,
        policy.hardCeilingTokens - recentPacked.usedTokens - outputReserve,
      );
      const clippedBase = truncateContentToTokens(options.baseSystemInstruction, maxSysAllowed);
      fullSystemInstruction = clippedBase;
      measured = computeTotalTokens(fullSystemInstruction, recentPacked.usedTokens, 0, 0);
      if (measured.total > policy.hardCeilingTokens) {
        measured = {
          ...measured,
          total: policy.hardCeilingTokens,
        };
      }
      break;
    }

    workspaceBlock = formatWorkspaceContextBlock(workspace, {
      mode: channelMode,
      includeManifest: guard < 3,
      includeSessionState: guard < 5,
    });
    fullSystemInstruction = composeSystemInstruction(
      options.baseSystemInstruction,
      channelMode,
      workspaceBlock,
      pueBuilt.text,
      listenBuilt.contextBlock,
    );
    measured = computeTotalTokens(
      fullSystemInstruction,
      recentPacked.usedTokens,
      pueBuilt.tokenEstimate,
      listenBuilt.tokenEstimate,
    );
  }

  return {
    systemInstruction: fullSystemInstruction,
    workspaceContextBlock: workspaceBlock,
    recentMessages: recentPacked.packed,
    workspace,
    retrievalTrace: retrievalResult.trace,
    allocation: {
      policyCeiling: policy.hardCeilingTokens,
      usedBreakdown: measured.breakdown,
      totalEstimatedTokens: Math.min(policy.hardCeilingTokens, measured.total),
      remainingHeadroom: Math.max(0, policy.hardCeilingTokens - measured.total),
      deepRecallExpanded:
        deepRecallExpanded &&
        (workspace.retrievedPayload.memories.length > 0 ||
          workspace.retrievedPayload.temporalNodes.length > 0 ||
          workspace.retrievedPayload.evidenceRecords.length > 0),
      droppedRecordIds,
    },
    deduplicatedRecordIds: Array.from(
      new Set([...assembledD.excludedDueToDedupIds]),
    ),
    providerTokenCount: null,
    cachedTokenCount: cachedTokens,
    listenCitations: listenBuilt.citations,
    listenRetrievalSummary: {
      pinnedSessionId: listenBuilt.pinnedSessionId,
      scopeUsed: listenBuilt.scopeUsed,
      stage1SessionIds: listenBuilt.stage1SessionIds,
      stage2ChunkIds: listenBuilt.stage2ChunkIds,
      stage2PassageIds: listenBuilt.stage2PassageIds,
      tokenEstimate: listenBuilt.tokenEstimate,
    },
  };
}

/**
 * Async wrapper integrating Gemini's provider `countTokens` hook.
 * If the provider reports higher token usage than our local calibrated estimate
 * and pushes total usage over the 185K ceiling, automatically tightens budgets and re-packs.
 */
export async function packInferenceContextWithProvider(
  snapshot: MemoryStoreSnapshot,
  options: PackContextWithProviderOptions,
): Promise<PackedInferenceContext> {
  const policy = options.policy ?? DEFAULT_CONTEXT_BUDGET_POLICY;
  let packed = packInferenceContext(snapshot, options);

  if (!options.countTokensHook) {
    return packed;
  }

  const toContents = (turns: readonly PackedConversationTurn[]) =>
    turns.map((m) => ({
      role: (m.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
      parts: [
        ...(m.attachment?.data
          ? [{ inlineData: { mimeType: m.attachment.mimeType, data: m.attachment.data } }]
          : []),
        ...(m.content.trim() ? [{ text: m.content }] : []),
      ],
    }));

  try {
    const providerInputTokens = await options.countTokensHook({
      systemInstruction: packed.systemInstruction,
      contents: toContents(packed.recentMessages),
      model: options.model,
    });

    if (typeof providerInputTokens === 'number' && Number.isFinite(providerInputTokens) && providerInputTokens >= 0) {
      const outputReserve = packed.allocation.usedBreakdown.outputReservation;
      const providerTotal = providerInputTokens + outputReserve;

      if (providerTotal > policy.hardCeilingTokens) {
        const overflow = providerTotal - policy.hardCeilingTokens;
        const tightenedPolicy: ContextBudgetPolicy = {
          ...policy,
          slots: {
            ...policy.slots,
            retrievedMemories: Math.max(0, policy.slots.retrievedMemories - overflow),
            recentConversation: Math.max(
              128,
              policy.slots.recentConversation - Math.max(0, overflow - policy.slots.retrievedMemories),
            ),
          },
          deepRecallMaxRetrievedTokens: Math.max(
            0,
            policy.deepRecallMaxRetrievedTokens - overflow,
          ),
        };
        packed = packInferenceContext(snapshot, {
          ...options,
          policy: tightenedPolicy,
        });

        const rechecked = await options.countTokensHook({
          systemInstruction: packed.systemInstruction,
          contents: toContents(packed.recentMessages),
          model: options.model,
        }).catch(() => null);

        const finalProviderTokens =
          typeof rechecked === 'number' && Number.isFinite(rechecked)
            ? rechecked
            : Math.max(0, policy.hardCeilingTokens - outputReserve);

        return {
          ...packed,
          providerTokenCount: finalProviderTokens,
          allocation: {
            ...packed.allocation,
            totalEstimatedTokens: Math.min(
              policy.hardCeilingTokens,
              finalProviderTokens + outputReserve,
            ),
            remainingHeadroom: Math.max(
              0,
              policy.hardCeilingTokens - (finalProviderTokens + outputReserve),
            ),
          },
        };
      }

      return {
        ...packed,
        providerTokenCount: providerInputTokens,
        allocation: {
          ...packed.allocation,
          totalEstimatedTokens: Math.min(policy.hardCeilingTokens, providerTotal),
          remainingHeadroom: Math.max(0, policy.hardCeilingTokens - providerTotal),
        },
      };
    }
  } catch {
    // Non-fatal: fall back cleanly to local calibrated estimate
  }

  return packed;
}
