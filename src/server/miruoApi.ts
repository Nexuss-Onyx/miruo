import {
  Behavior,
  FunctionResponseScheduling,
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  type Content,
  type FunctionCall,
  type FunctionDeclaration,
  type LiveConnectConfig,
  type Part,
} from '@google/genai';
import { loadSystemPromptMarkdown } from './promptLoader.js';
import {
  estimateTextTokens,
  FRONTIER_TIER_MODELS,
  TieredRateAwareRouter,
  type TierModelConfig,
} from '../lib/rateRouter.js';
import type { CoordinatorTurnInput } from '../memory/backgroundCoordinator.js';
import {
  applyServerPueCorrection,
  prepareServerTurnContext,
  recordCompletedTurnExperiences,
  runServerMemorySync,
  type ServerPueCorrectionActionPayload,
} from '../memory/serverMemory.js';
import type { MemoryStoreSnapshot } from '../memory/store.js';
import type { ListenMemoryTransportSnapshot } from '../listen/contextAdapter.js';
import type { ListenSourceCitation } from '../listen/search.js';
import { UserCorrectionError } from '../pue/correctionService.js';
import type { PueRepositorySnapshot } from '../pue/transport.js';
import {
  createAgentToolSession,
  isComposioConfigured,
  normalizeToolkitSlugs,
  normalizeUserId,
  resolveCallbackOrigin,
  type AgentToolSession,
} from './composioServer.js';
import {
  classifyTelegramError,
  globalTelegramDb,
  isTelegramDbConfigured,
} from './telegramDb.js';
import { globalTelegramWingman } from './telegramAssistant.js';
import {
  sanitizeCloudSnapshot,
  type MiruoCloudSnapshot,
  type TelegramDiagnosisReport,
} from '../utils/cloudSyncModel.js';
import {
  normalizeWingmanMode,
  sanitizeTelegramWingmanConfig,
  type TelegramWingmanConfig,
} from '../utils/telegramWingmanConfig.js';

export interface IncomingAttachment {
  mimeType: string;
  data: string;
  name?: string;
}

export interface IncomingMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
  attachment?: IncomingAttachment;
}

export interface ChatRequestBody {
  messages?: IncomingMessage[];
  contextSummary?: string;
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  deepRecall?: boolean;
  userId?: unknown;
  enabledToolkits?: unknown;
  clientOrigin?: unknown;
  clientNowIso?: unknown;
  clientTimeZone?: unknown;
}

export interface TranscribeRequestBody {
  mimeType?: string;
  data?: string;
}

export interface LiveTokenRequestBody {
  cycleStep?: number;
  contextSummary?: string;
  excludeIds?: string[];
  excludeModels?: string[];
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  queryText?: string;
  messages?: IncomingMessage[];
  userId?: unknown;
  enabledToolkits?: unknown;
  clientOrigin?: unknown;
  clientNowIso?: unknown;
  clientTimeZone?: unknown;
}

export interface LiveToolCallInput {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface LiveToolRequestBody {
  userId?: unknown;
  enabledToolkits?: unknown;
  clientOrigin?: unknown;
  calls?: LiveToolCallInput[];
  nonBlocking?: boolean;
}

export interface LiveToolResponsePayload {
  functionResponses: Array<{
    id?: string;
    name: string;
    response: { result: unknown };
    scheduling?: FunctionResponseScheduling;
  }>;
  authUrls: string[];
}

export interface MemorySyncRequestBody {
  sessionId?: string;
  userId?: string;
  authorizedUserId?: string;
  turns?: CoordinatorTurnInput[];
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  correction?: ServerPueCorrectionActionPayload;
  forceConsolidation?: boolean;
  forceSynthesis?: boolean;
  forceAudit?: boolean;
  skipLlmExtraction?: boolean;
  queued?: boolean;
}

export interface PueCorrectionRequestBody {
  sessionId?: string;
  userId?: string;
  authorizedUserId?: string;
  pueSnapshot?: PueRepositorySnapshot;
  correction?: ServerPueCorrectionActionPayload;
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  tierId: string;
  apiVersion: 'v1alpha';
  expiresAt: string;
  candidateCount: number;
  activeToolkits?: string[];
  supportsNonBlockingTools?: boolean;
  requiresClientConfig?: boolean;
  listenCitations?: ListenSourceCitation[];
  clientConfig?: {
    responseModalities: ['AUDIO'];
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: string;
        };
      };
    };
    inputAudioTranscription: Record<string, never>;
    outputAudioTranscription: Record<string, never>;
    systemInstruction: string;
    thinkingLevel?: 'MEDIUM';
    tools?: Array<{ functionDeclarations: FunctionDeclaration[] }>;
  };
}

export interface LiveModelCandidate {
  tier: TierModelConfig;
  modelName: string;
}

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const FALLBACK_MIRUO_PERSONA = `# MIRUO — Conversational Persona & Presence

You are MIRUO — a sharp, warm, deeply perceptive thinking partner and conversational companion.
Never announce that you are engaging, empathetic, perceptive, human-like, or mirroring. Show it strictly through timing, rhythm, curiosity, subtle emotional attunement, calibrated open questions, constructive friction, and natural human cadence.
Match the user's energy, tempo, and register without mimicking mechanically; reflect unspoken stakes cleanly; avoid assistant cliches, filler preambles, and robotic listicles.`;

let cachedPersonaMarkdown: string | null = null;

export function loadMiruoPersonaPrompt(): string {
  if (cachedPersonaMarkdown) {
    return cachedPersonaMarkdown;
  }

  const content = loadSystemPromptMarkdown(['MIRUO_PERSONA.md'], '');
  if (content) {
    cachedPersonaMarkdown = content;
    return content;
  }

  return FALLBACK_MIRUO_PERSONA;
}

export const MIRUO_SYSTEM_PROMPT = loadMiruoPersonaPrompt();

export const CHAT_TIER_MODELS: readonly TierModelConfig[] = [
  {
    id: 'gemini-3.5-flash-lite',
    apiModel: 'gemini-3.5-flash-lite',
    tierOrder: 1,
    rpmLimit: 15,
    tpmLimit: 250_000,
    rpdLimit: 500,
    supportsThinkingConfig: false,
  },
  {
    id: 'gemini-3.1-flash-lite',
    apiModel: 'gemini-3.1-flash-lite',
    tierOrder: 2,
    rpmLimit: 15,
    tpmLimit: 250_000,
    rpdLimit: 500,
    supportsThinkingConfig: false,
  },
  {
    id: 'gemini-2.5-flash-lite',
    apiModel: 'gemini-2.5-flash-lite',
    tierOrder: 3,
    rpmLimit: 10,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: false,
  },
  {
    id: 'gemini-3.8-flash',
    apiModel: 'gemini-3.8-flash',
    tierOrder: 4,
    rpmLimit: 5,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: true,
  },
  {
    id: 'gemini-3.6-flash',
    apiModel: 'gemini-3.6-flash',
    tierOrder: 5,
    rpmLimit: 5,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: true,
  },
  {
    id: 'gemini-3-flash-preview',
    apiModel: 'gemini-3-flash-preview',
    tierOrder: 6,
    rpmLimit: 5,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: true,
  },
  {
    id: 'gemini-2.5-flash',
    apiModel: 'gemini-2.5-flash',
    tierOrder: 7,
    rpmLimit: 5,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: false,
  },
  {
    id: 'gemini-4-hydrogen',
    apiModel: 'gemini-4-hydrogen',
    tierOrder: 8,
    rpmLimit: 5,
    tpmLimit: 250_000,
    rpdLimit: 20,
    supportsThinkingConfig: true,
  },
] as const;

export const globalChatRouter = new TieredRateAwareRouter(CHAT_TIER_MODELS);
export const globalLiveRouter = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);

const PUBLIC_LIVE_FALLBACK_MODELS: readonly string[] = [
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-2.5-flash-preview-native-audio-dialog',
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
];

const bidiModelCache = new Map<string, { models: string[]; expiresAt: number }>();
const chatModelCache = new Map<string, { models: string[]; expiresAt: number }>();

function normalizeModelId(name: string): string {
  return name.replace(/^models\//, '').trim();
}

function isSpecializedNonDialogLiveModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.includes('transcribe') || lower.includes('translate');
}

function isNonChatModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes('transcribe') ||
    lower.includes('translate') ||
    lower.includes('tts') ||
    lower.includes('image') ||
    lower.includes('embedding') ||
    lower.includes('native-audio') ||
    lower.includes('-live') ||
    lower.includes('omni') ||
    lower.includes('veo') ||
    lower.includes('lyria') ||
    lower.includes('genie') ||
    lower.includes('decision') ||
    lower.includes('carbon') ||
    lower.includes('neon') ||
    lower.includes('argon')
  );
}

export function createServerGenAIClient(
  apiKey: string,
  apiVersion?: 'v1beta' | 'v1alpha',
): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'miruo-server',
      },
    },
  });
}

export function requireMiruoApiKey(unavailableMessage: string): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new ApiHttpError(503, unavailableMessage);
  }
  return apiKey;
}

export function buildMiruoSystemInstruction(
  contextSummary?: string,
  mode?: 'chat' | 'live',
): string {
  const persona = loadMiruoPersonaPrompt();
  const sections = [persona];

  if (mode === 'live') {
    sections.push(
      'Active Channel Mode: LIVE VOICE. Deliver strictly natural spoken language—crisp 1–3 sentence turns with zero markdown, bullets, asterisks, or stage directions.',
    );
  } else if (mode === 'chat') {
    sections.push(
      'Active Channel Mode: TEXT CHAT. Write in clean, breathable, human conversational prose; reserve structured lists only for tasks that genuinely require step-by-step breakdown or comparisons.',
    );
  }

  const trimmed = typeof contextSummary === 'string' ? contextSummary.trim() : '';
  if (trimmed) {
    sections.push(`Continuity notes from earlier in this lifelong conversation:\n${trimmed}`);
  }

  return sections.join('\n\n');
}

export function buildConnectorSystemInstructionSection(
  enabledToolkits: string[] = [],
  mode: 'chat' | 'live' = 'chat',
): string {
  if (enabledToolkits.length === 0) {
    return '';
  }
  const baseLines = [
    'Connected App Tools (Connectors):',
    `- The user has enabled the following external app connectors: ${enabledToolkits.join(', ')}.`,
    '- When the user asks you to read, search, create, send, or update data in any of these connected apps, actively use the provided connector tools rather than saying you cannot access external apps.',
  ];

  if (mode === 'live') {
    baseLines.push(
      '- You are in a live voice conversation: summarize tool results naturally in crisp spoken language without reading raw IDs, JSON, or long URLs aloud.',
      '- If a tool indicates an account needs authorization and returns an authorization link, briefly tell the user you placed the authorization button on their screen so they can connect it in one tap.',
    );
  } else {
    baseLines.push(
      '- If a tool indicates an account needs authorization and returns an authorization link, politely provide the clickable link so the user can connect their account.',
      '- Summarize tool results accurately while preserving exact IDs, email addresses, URLs, and identifiers intact.',
    );
  }

  return baseLines.join('\n');
}

export function extractFriendlyGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; code?: number } };
    const inner = parsed?.error?.message;
    if (inner) {
      try {
        const nested = JSON.parse(inner) as { error?: { message?: string; code?: number } };
        if (nested?.error?.message) return nested.error.message;
      } catch {
        return inner;
      }
    }
  } catch {
    // Not JSON
  }
  if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.includes('high demand')) {
    return 'Miruo is momentarily busy. Try sending again in a moment.';
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED')) {
    return 'Unable to connect to Miruo. Please check the API key configuration.';
  }
  return raw || 'Miruo encountered an unexpected interruption.';
}

function isTransientError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  const lower = text.toLowerCase();
  return (
    text.includes('503') ||
    text.includes('429') ||
    text.includes('UNAVAILABLE') ||
    text.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  );
}

function isNotFoundModelError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return (
    text.includes('404') ||
    text.includes('NOT_FOUND') ||
    text.includes('Requested entity was not found') ||
    text.includes('is not found for API version') ||
    text.includes('not supported for generateContent')
  );
}

function isAuthConfigError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return text.includes('API_KEY_INVALID') || text.includes('PERMISSION_DENIED');
}

export async function discoverGenerateContentModels(apiKey: string): Promise<string[]> {
  const cacheKey = apiKey.slice(-12);
  const cached = chatModelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.models;
  }

  const found = new Set<string>();
  try {
    const ai = createServerGenAIClient(apiKey, 'v1beta');
    const pager = await ai.models.list({
      config: {
        pageSize: 100,
        abortSignal: AbortSignal.timeout(3000),
      },
    });
    for await (const model of pager) {
      const actions = Array.isArray(model.supportedActions) ? model.supportedActions : [];
      const supportsGenerate = actions.some((a) => a.toLowerCase() === 'generatecontent');
      if (supportsGenerate && model.name) {
        const id = normalizeModelId(model.name);
        if (id && !isNonChatModel(id)) {
          found.add(id);
        }
      }
    }
  } catch {
    // Non-fatal: fall back cleanly to static tier ordering
  }

  const models = Array.from(found);
  chatModelCache.set(cacheKey, {
    models,
    expiresAt: Date.now() + 5 * 60_000,
  });
  return models;
}

export function buildOrderedChatModelCandidates(options: {
  router?: TieredRateAwareRouter;
  tiers?: readonly TierModelConfig[];
  discoveredModels?: readonly string[];
  estimatedTokens?: number;
  excludeIds?: ReadonlySet<string>;
  now?: number;
} = {}): TierModelConfig[] {
  const router = options.router ?? globalChatRouter;
  const tiers = options.tiers ?? CHAT_TIER_MODELS;
  const estimatedTokens = options.estimatedTokens ?? 500;
  const now = options.now ?? Date.now();
  const excludeIds = options.excludeIds ?? new Set<string>();

  const orderedTiers: TierModelConfig[] = [];
  const usedIds = new Set<string>(excludeIds);

  for (let i = 0; i < tiers.length; i++) {
    const selected = router.selectModel({
      estimatedTokens,
      excludeIds: usedIds,
      now,
    });
    if (usedIds.has(selected.id)) break;
    usedIds.add(selected.id);
    orderedTiers.push(selected);
  }
  for (const t of tiers) {
    if (!excludeIds.has(t.id) && !orderedTiers.some((item) => item.id === t.id)) {
      orderedTiers.push(t);
    }
  }

  const discovered = (options.discoveredModels ?? [])
    .map(normalizeModelId)
    .filter((id) => id && !isNonChatModel(id));

  if (discovered.length === 0) {
    return orderedTiers;
  }

  const discoveredSet = new Set(discovered);
  const knownTierNames = new Set(orderedTiers.map((t) => normalizeModelId(t.apiModel)));
  const verifiedFlashLite: TierModelConfig[] = [];
  const verifiedOtherFlash: TierModelConfig[] = [];
  const verifiedHydrogen: TierModelConfig[] = [];
  const unverifiedTail: TierModelConfig[] = [];

  for (const tier of orderedTiers) {
    if (discoveredSet.has(normalizeModelId(tier.apiModel))) {
      if (tier.apiModel === 'gemini-4-hydrogen') {
        verifiedHydrogen.push(tier);
      } else if (tier.rpdLimit === 500) {
        verifiedFlashLite.push(tier);
      } else {
        verifiedOtherFlash.push(tier);
      }
    } else {
      unverifiedTail.push(tier);
    }
  }

  const extraFlashLite: TierModelConfig[] = discovered
    .filter((id) => !knownTierNames.has(id) && id.includes('flash-lite'))
    .sort((a, b) => b.localeCompare(a))
    .map((extraId) => ({
      id: extraId,
      apiModel: extraId,
      tierOrder: 2.5,
      rpmLimit: 15,
      tpmLimit: 250_000,
      rpdLimit: 500,
      supportsThinkingConfig: false,
    }));

  const extraFlash: TierModelConfig[] = discovered
    .filter((id) => !knownTierNames.has(id) && !id.includes('flash-lite') && id.includes('flash'))
    .sort((a, b) => b.localeCompare(a))
    .map((extraId) => ({
      id: extraId,
      apiModel: extraId,
      tierOrder: 7.5,
      rpmLimit: 5,
      tpmLimit: 250_000,
      rpdLimit: 20,
      supportsThinkingConfig: false,
    }));

  return [
    ...verifiedFlashLite,
    ...extraFlashLite,
    ...verifiedOtherFlash,
    ...extraFlash,
    ...verifiedHydrogen,
    ...unverifiedTail,
  ];
}

export async function createChatSseStream(
  body: ChatRequestBody,
): Promise<ReadableStream<Uint8Array>> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    throw new ApiHttpError(400, 'Message content is required.');
  }

  const apiKey = requireMiruoApiKey('Unable to reach Miruo right now. Check your API configuration.');
  const ai = createServerGenAIClient(apiKey, 'v1beta');
  const memoryCount = body.memorySnapshot?.memories
    ? Object.keys(body.memorySnapshot.memories).length
    : 0;

  const enabledToolkits = normalizeToolkitSlugs(body.enabledToolkits);
  const composioUserId = normalizeUserId(body.userId) ?? 'miruo-default-user';
  const origin = resolveCallbackOrigin(body.clientOrigin);

  let agentSession: AgentToolSession | null = null;
  if (enabledToolkits.length > 0 && isComposioConfigured()) {
    try {
      agentSession = await createAgentToolSession({
        userId: composioUserId,
        enabledToolkits,
        origin,
      });
    } catch (err) {
      console.warn(
        'Composio session initialization skipped:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  const activeConnectorList =
    agentSession && agentSession.tools.length > 0 ? enabledToolkits : [];
  const connectorSection = buildConnectorSystemInstructionSection(activeConnectorList);
  const basePersona = connectorSection
    ? `${loadMiruoPersonaPrompt()}\n\n${connectorSection}`
    : loadMiruoPersonaPrompt();

  const normalizedBodyUserId = normalizeUserId(body.userId);
  const { sessionId, packed, pueSnapshot, pueProfileDeleted, listenCitations } = await prepareServerTurnContext({
    sessionId: body.sessionId,
    ...(normalizedBodyUserId ? { userId: normalizedBodyUserId } : {}),
    channelMode: 'chat',
    baseSystemInstruction: basePersona,
    messages,
    contextSummary: body.contextSummary,
    memorySnapshot: body.memorySnapshot,
    pueSnapshot: body.pueSnapshot,
    listenSnapshot: body.listenSnapshot,
    pinnedListenSessionId: body.pinnedListenSessionId,
    deepRecall: body.deepRecall,
    ...(typeof body.clientNowIso === 'string' ? { clientNowIso: body.clientNowIso } : {}),
    ...(typeof body.clientTimeZone === 'string' ? { clientTimeZone: body.clientTimeZone } : {}),
    ...(memoryCount > 40 || body.deepRecall
      ? {
          countTokensHook: async ({ systemInstruction: sys, contents: c, model }) => {
            const res = await ai.models.countTokens({
              model: model ?? 'gemini-2.5-flash',
              contents: c,
              config: { systemInstruction: sys },
            });
            return res.totalTokens ?? null;
          },
        }
      : {}),
  });

  const systemInstruction = packed.systemInstruction;
  const activeMessages = packed.recentMessages.length > 0 ? packed.recentMessages : messages;

  let estimatedInputChars = systemInstruction.length;
  const contents: Content[] = activeMessages.map((m) => {
    const parts: Part[] = [];
    if (m.attachment?.data && m.attachment?.mimeType) {
      parts.push({
        inlineData: {
          mimeType: m.attachment.mimeType,
          data: m.attachment.data,
        },
      });
      estimatedInputChars += 512;
    }
    if (m.content.trim()) {
      parts.push({ text: m.content });
      estimatedInputChars += m.content.length;
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts,
    };
  });

  const estimatedTokens = Math.max(
    packed.allocation.totalEstimatedTokens,
    estimateTextTokens('x'.repeat(Math.max(16, estimatedInputChars))),
  );
  const discoveredModels = await discoverGenerateContentModels(apiKey);
  const candidates = buildOrderedChatModelCandidates({
    router: globalChatRouter,
    tiers: CHAT_TIER_MODELS,
    discoveredModels,
    estimatedTokens,
  });

  const encoder = new TextEncoder();
  const latestUserMsg = [...messages].reverse().find((m) => m.role === 'user');
  const traceId = packed.retrievalTrace.traceId;
  const hasTools = Boolean(agentSession && agentSession.tools.length > 0);

  if (!hasTools) {
    type ChunkItem = { text?: string };
    let activeTier: TierModelConfig | null = null;
    let activeIterator: AsyncIterator<ChunkItem> | null = null;
    let firstChunkText = '';
    let lastErr: unknown = null;

    for (const candidate of candidates) {
      globalChatRouter.recordRequest(candidate.id, estimatedTokens);
      try {
        const stream = await ai.models.generateContentStream({
          model: candidate.apiModel,
          contents,
          config: {
            systemInstruction,
            abortSignal: AbortSignal.timeout(15_000),
            ...(candidate.supportsThinkingConfig
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
          },
        });

        const iterator = (stream as AsyncIterable<ChunkItem>)[Symbol.asyncIterator]();
        const firstResult = await iterator.next();
        if (!firstResult.done) {
          firstChunkText = firstResult.value?.text ?? '';
        }
        activeTier = candidate;
        activeIterator = iterator;
        break;
      } catch (err) {
        lastErr = err;
        if (isAuthConfigError(err)) {
          throw new ApiHttpError(502, extractFriendlyGeminiError(err));
        }
        const cooldownMs = isNotFoundModelError(err) ? 10 * 60_000 : 60_000;
        globalChatRouter.markErrorCooldown(candidate.id, cooldownMs);
        if (isTransientError(err)) {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
    }

    if (!activeIterator || !activeTier) {
      throw new ApiHttpError(
        502,
        extractFriendlyGeminiError(lastErr ?? new Error('Unable to open stream.')),
      );
    }

    const routedTierId = activeTier.id;
    const iterator = activeIterator;

    return new ReadableStream<Uint8Array>({
      async start(controller) {
        let totalOutput = '';
        try {
          if (firstChunkText) {
            totalOutput += firstChunkText;
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ text: firstChunkText })}\n\n`),
            );
          }
          while (true) {
            const step = await iterator.next();
            if (step.done) break;
            const delta = step.value?.text ?? '';
            if (delta) {
              totalOutput += delta;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: delta })}\n\n`));
            }
          }
          if (totalOutput) {
            globalChatRouter.recordTokens(routedTierId, estimateTextTokens(totalOutput));
          }

          const completedTurns: CoordinatorTurnInput[] = [];
          if (latestUserMsg && (latestUserMsg.content.trim() || latestUserMsg.attachment)) {
            completedTurns.push({
              ...(latestUserMsg.id ? { id: latestUserMsg.id } : {}),
              role: 'user',
              content: latestUserMsg.content,
              channel: 'chat',
              ...(typeof latestUserMsg.createdAt === 'number'
                ? { occurredAt: new Date(latestUserMsg.createdAt).toISOString() }
                : {}),
              ...(latestUserMsg.attachment?.mimeType
                ? {
                    attachmentMeta: {
                      name: latestUserMsg.attachment.name ?? 'attachment',
                      mimeType: latestUserMsg.attachment.mimeType,
                    },
                  }
                : {}),
            });
          }
          if (totalOutput.trim()) {
            completedTurns.push({
              role: 'assistant',
              content: totalOutput.trim(),
              channel: 'chat',
            });
          }

          const updatedSnapshot = recordCompletedTurnExperiences({
            sessionId,
            channel: 'chat',
            turns: completedTurns,
          });

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                done: true,
                memorySnapshot: updatedSnapshot,
                pueSnapshot,
                pueProfileDeleted,
                listenCitations,
                traceId,
              })}\n\n`,
            ),
          );
        } catch (err) {
          globalChatRouter.markErrorCooldown(routedTierId, 60_000);
          const message = extractFriendlyGeminiError(err);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: message })}\n\n`));
        } finally {
          controller.close();
        }
      },
    });
  }

  // Tool-enabled stream path (Composio Connectors)
  const activeAgentSession = agentSession!;
  const executionModes = [true, false];

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let totalOutput = '';
      let lastErr: unknown = null;

      try {
        for (const useTools of executionModes) {
          if (!useTools && totalOutput.trim().length > 0) {
            break;
          }

          for (const candidate of candidates) {
            globalChatRouter.recordRequest(candidate.id, estimatedTokens);

            const effectiveContents: Content[] =
              totalOutput.trim().length > 0
                ? [
                    ...contents,
                    { role: 'model', parts: [{ text: totalOutput }] },
                    {
                      role: 'user',
                      parts: [
                        {
                          text: 'Continue directly from where your previous response paused, without repeating already written text.',
                        },
                      ],
                    },
                  ]
                : contents;

            try {
              let attemptText = '';

              if (useTools && activeAgentSession.tools.length > 0) {
                const history = effectiveContents.slice(0, -1);
                const latestParts = effectiveContents[effectiveContents.length - 1]?.parts ?? [
                  { text: '' },
                ];

                const chat = ai.chats.create({
                  model: candidate.apiModel,
                  history,
                  config: {
                    systemInstruction,
                    tools: [{ functionDeclarations: activeAgentSession.tools }],
                    ...(candidate.supportsThinkingConfig
                      ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                      : {}),
                  },
                });

                let nextMessage: string | Part[] = latestParts;
                const MAX_TOOL_ROUNDS = 8;

                for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
                  const stream = await chat.sendMessageStream({
                    message: nextMessage,
                    config: {
                      systemInstruction,
                      tools: [{ functionDeclarations: activeAgentSession.tools }],
                      abortSignal: AbortSignal.timeout(45_000),
                      ...(candidate.supportsThinkingConfig
                        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                        : {}),
                    },
                  });

                  const pendingCalls: FunctionCall[] = [];
                  for await (const chunk of stream) {
                    if (Array.isArray(chunk.functionCalls) && chunk.functionCalls.length > 0) {
                      for (const fc of chunk.functionCalls) {
                        pendingCalls.push(fc);
                      }
                    }
                    const delta = chunk.text;
                    if (typeof delta === 'string' && delta.length > 0) {
                      attemptText += delta;
                      totalOutput += delta;
                      controller.enqueue(
                        encoder.encode(`data: ${JSON.stringify({ text: delta })}\n\n`),
                      );
                    }
                  }

                  if (pendingCalls.length === 0) {
                    break;
                  }

                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        toolStatus: 'Working with connected apps...',
                      })}\n\n`,
                    ),
                  );

                  const responseParts: Part[] = [];
                  for (const fc of pendingCalls) {
                    let parsedResult: unknown;
                    try {
                      const rawResult = await activeAgentSession.executeToolCall({
                        name: fc.name ?? '',
                        args: (fc.args ?? {}) as Record<string, unknown>,
                      });
                      try {
                        parsedResult = JSON.parse(rawResult);
                      } catch {
                        parsedResult = rawResult;
                      }
                    } catch (toolErr) {
                      parsedResult = {
                        error:
                          toolErr instanceof Error ? toolErr.message : 'Tool execution failed',
                      };
                    }

                    responseParts.push({
                      functionResponse: {
                        id: fc.id,
                        name: fc.name,
                        response: { result: parsedResult },
                      },
                    });
                  }

                  nextMessage = responseParts;
                }
              } else {
                const stream = await ai.models.generateContentStream({
                  model: candidate.apiModel,
                  contents: effectiveContents,
                  config: {
                    systemInstruction,
                    abortSignal: AbortSignal.timeout(15_000),
                    ...(candidate.supportsThinkingConfig
                      ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                      : {}),
                  },
                });
                for await (const chunk of stream) {
                  const delta = chunk.text;
                  if (typeof delta === 'string' && delta.length > 0) {
                    attemptText += delta;
                    totalOutput += delta;
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify({ text: delta })}\n\n`),
                    );
                  }
                }
              }

              if (!attemptText.trim() && !totalOutput.trim()) {
                globalChatRouter.markErrorCooldown(candidate.id, 60_000);
                continue;
              }

              globalChatRouter.recordTokens(
                candidate.id,
                estimateTextTokens(attemptText || totalOutput),
              );

              const completedTurns: CoordinatorTurnInput[] = [];
              if (latestUserMsg && (latestUserMsg.content.trim() || latestUserMsg.attachment)) {
                completedTurns.push({
                  ...(latestUserMsg.id ? { id: latestUserMsg.id } : {}),
                  role: 'user',
                  content: latestUserMsg.content,
                  channel: 'chat',
                  ...(typeof latestUserMsg.createdAt === 'number'
                    ? { occurredAt: new Date(latestUserMsg.createdAt).toISOString() }
                    : {}),
                  ...(latestUserMsg.attachment?.mimeType
                    ? {
                        attachmentMeta: {
                          name: latestUserMsg.attachment.name ?? 'attachment',
                          mimeType: latestUserMsg.attachment.mimeType,
                        },
                      }
                    : {}),
                });
              }
              if (totalOutput.trim()) {
                completedTurns.push({
                  role: 'assistant',
                  content: totalOutput.trim(),
                  channel: 'chat',
                });
              }

              const updatedSnapshot = recordCompletedTurnExperiences({
                sessionId,
                channel: 'chat',
                turns: completedTurns,
              });

              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    done: true,
                    memorySnapshot: updatedSnapshot,
                    pueSnapshot,
                    pueProfileDeleted,
                    listenCitations,
                    traceId,
                  })}\n\n`,
                ),
              );
              return;
            } catch (err) {
              lastErr = err;
              if (isAuthConfigError(err)) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ error: extractFriendlyGeminiError(err) })}\n\n`,
                  ),
                );
                return;
              }
              const cooldownMs = isNotFoundModelError(err) ? 10 * 60_000 : 60_000;
              globalChatRouter.markErrorCooldown(candidate.id, cooldownMs);
              if (isTransientError(err)) {
                await new Promise((resolve) => setTimeout(resolve, 150));
              }
            }
          }
        }

        if (totalOutput.trim().length > 0) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                done: true,
                pueSnapshot,
                pueProfileDeleted,
                listenCitations,
                traceId,
              })}\n\n`,
            ),
          );
        } else {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error: extractFriendlyGeminiError(lastErr ?? new Error('Unable to open stream.')),
              })}\n\n`,
            ),
          );
        }
      } finally {
        controller.close();
      }
    },
  });
}

export async function transcribeMiruoAudio(
  body: TranscribeRequestBody,
): Promise<{ text: string }> {
  const mimeType =
    typeof body.mimeType === 'string' && body.mimeType.startsWith('audio/')
      ? body.mimeType.split(';')[0]
      : '';
  const data = typeof body.data === 'string' ? body.data.trim() : '';

  if (!mimeType || !data) {
    throw new ApiHttpError(400, 'Audio data and MIME type are required.');
  }

  const apiKey = requireMiruoApiKey('Unable to transcribe audio right now. Check your API configuration.');
  const ai = createServerGenAIClient(apiKey);

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data,
            },
          },
          {
            text: 'Transcribe this speech accurately. Output only the spoken words without commentary or quotes.',
          },
        ],
      },
    });
    return { text: (response.text ?? '').trim() };
  } catch (err) {
    throw new ApiHttpError(502, extractFriendlyGeminiError(err));
  }
}

export function formatToolsForLiveTier(
  tools: readonly FunctionDeclaration[] = [],
  tier: Pick<TierModelConfig, 'supportsThinkingConfig'>,
): FunctionDeclaration[] {
  if (tools.length === 0) return [];
  return tools.map((decl) => {
    if (tier.supportsThinkingConfig) {
      return {
        ...decl,
        behavior: Behavior.NON_BLOCKING,
      };
    }
    const rest = { ...decl };
    delete rest.behavior;
    return rest;
  });
}

export function buildLiveConnectConfig(
  tier: TierModelConfig,
  systemInstruction: string,
  tools: readonly FunctionDeclaration[] = [],
): LiveConnectConfig {
  const formattedTools = formatToolsForLiveTier(tools, tier);
  const config: LiveConnectConfig = {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: 'Zephyr',
        },
      },
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    systemInstruction,
    ...(formattedTools.length > 0 ? { tools: [{ functionDeclarations: formattedTools }] } : {}),
  };

  if (tier.supportsThinkingConfig) {
    config.thinkingConfig = {
      thinkingLevel: ThinkingLevel.MEDIUM,
    };
  }

  return config;
}

export async function discoverBidiLiveModels(apiKey: string): Promise<string[]> {
  const cacheKey = apiKey.slice(-12);
  const cached = bidiModelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.models;
  }

  const found = new Set<string>();
  const versions: Array<'v1beta' | 'v1alpha'> = ['v1beta', 'v1alpha'];

  await Promise.all(
    versions.map(async (version) => {
      try {
        const ai = createServerGenAIClient(apiKey, version);
        const pager = await ai.models.list({
          config: {
            pageSize: 100,
            abortSignal: AbortSignal.timeout(3000),
          },
        });
        for await (const model of pager) {
          const actions = Array.isArray(model.supportedActions) ? model.supportedActions : [];
          const supportsBidi = actions.some((a) => a.toLowerCase().includes('bidigeneratecontent'));
          if (supportsBidi && model.name) {
            const id = normalizeModelId(model.name);
            if (id && !isSpecializedNonDialogLiveModel(id)) {
              found.add(id);
            }
          }
        }
      } catch {
        // Non-fatal: fall back cleanly to static tier ordering
      }
    }),
  );

  const models = Array.from(found);
  bidiModelCache.set(cacheKey, {
    models,
    expiresAt: Date.now() + 5 * 60_000,
  });
  return models;
}

export function buildOrderedLiveModelCandidates(options: {
  router?: TieredRateAwareRouter;
  tiers?: readonly TierModelConfig[];
  discoveredBidiModels?: readonly string[];
  excludeIds?: ReadonlySet<string>;
  excludeModels?: ReadonlySet<string>;
  cycleStep?: number;
} = {}): LiveModelCandidate[] {
  const router = options.router ?? globalLiveRouter;
  const tiers = options.tiers ?? FRONTIER_TIER_MODELS;
  const excludeIds = options.excludeIds ?? new Set<string>();
  const excludeModels = options.excludeModels ?? new Set<string>();
  const cycleStep = typeof options.cycleStep === 'number' ? options.cycleStep : 0;

  // Build ordered tier sequence using MIRUO's TieredRateAwareRouter
  const orderedTiers: TierModelConfig[] = [];
  const usedTierIds = new Set<string>(excludeIds);

  for (let i = 0; i < tiers.length; i++) {
    const selected =
      i === 0 && cycleStep > 0
        ? router.getTierByStep(cycleStep, { estimatedTokens: 400, excludeIds: usedTierIds })
        : router.selectModel({ estimatedTokens: 400, excludeIds: usedTierIds });
    if (usedTierIds.has(selected.id)) break;
    usedTierIds.add(selected.id);
    orderedTiers.push(selected);
  }
  for (const t of tiers) {
    if (!excludeIds.has(t.id) && !orderedTiers.some((item) => item.id === t.id)) {
      orderedTiers.push(t);
    }
  }

  // Expand each tier into apiModel + fallbackApiModel (never skipping fallbackApiModel)
  const baseCandidates: LiveModelCandidate[] = [];
  const seenModels = new Set<string>();
  const pushUnique = (tier: TierModelConfig, rawModelName?: string) => {
    if (!rawModelName) return;
    const modelName = normalizeModelId(rawModelName);
    if (!modelName || seenModels.has(modelName) || excludeModels.has(modelName)) return;
    seenModels.add(modelName);
    baseCandidates.push({ tier, modelName });
  };

  for (const tier of orderedTiers) {
    pushUnique(tier, tier.apiModel);
    pushUnique(tier, tier.fallbackApiModel);
  }

  const fallbackTier = tiers[tiers.length - 1] ?? {
    id: 'gemini-live-fallback',
    apiModel: PUBLIC_LIVE_FALLBACK_MODELS[0],
    tierOrder: 99,
    rpmLimit: null,
    tpmLimit: 1_000_000,
    rpdLimit: null,
    supportsThinkingConfig: false,
  };

  for (const publicModel of PUBLIC_LIVE_FALLBACK_MODELS) {
    pushUnique(fallbackTier, publicModel);
  }

  const discovered = (options.discoveredBidiModels ?? [])
    .map(normalizeModelId)
    .filter((id) => id && !isSpecializedNonDialogLiveModel(id) && !excludeModels.has(id));

  if (discovered.length === 0) {
    return baseCandidates;
  }

  const discoveredSet = new Set(discovered);
  const verifiedFirst: LiveModelCandidate[] = [];
  const unverifiedTail: LiveModelCandidate[] = [];

  for (const candidate of baseCandidates) {
    if (discoveredSet.has(candidate.modelName)) {
      verifiedFirst.push(candidate);
    } else {
      unverifiedTail.push(candidate);
    }
  }

  // Include any additional bidiGenerateContent dialog models discovered on the API key
  for (const discoveredId of discovered) {
    if (!seenModels.has(discoveredId)) {
      seenModels.add(discoveredId);
      verifiedFirst.push({
        tier: {
          ...fallbackTier,
          id: discoveredId,
          apiModel: discoveredId,
          supportsThinkingConfig: discoveredId.includes('extended-thinking'),
        },
        modelName: discoveredId,
      });
    }
  }

  return [...verifiedFirst, ...unverifiedTail];
}

export async function createMiruoLiveToken(
  body: LiveTokenRequestBody = {},
): Promise<LiveTokenResponse> {
  const apiKey = requireMiruoApiKey('Miruo live voice service is not configured yet.');
  const ai = createServerGenAIClient(apiKey, 'v1alpha');

  const enabledToolkits = normalizeToolkitSlugs(body.enabledToolkits);
  const composioUserId = normalizeUserId(body.userId) ?? 'miruo-default-user';
  const origin = resolveCallbackOrigin(body.clientOrigin);

  let agentSession: AgentToolSession | null = null;
  if (enabledToolkits.length > 0 && isComposioConfigured()) {
    try {
      agentSession = await createAgentToolSession({
        userId: composioUserId,
        enabledToolkits,
        origin,
      });
    } catch (err) {
      console.warn(
        'Composio live session initialization skipped:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  const activeConnectorList =
    agentSession && agentSession.tools.length > 0 ? enabledToolkits : [];
  const connectorSection = buildConnectorSystemInstructionSection(activeConnectorList, 'live');
  const basePersona = connectorSection
    ? `${loadMiruoPersonaPrompt()}\n\n${connectorSection}`
    : loadMiruoPersonaPrompt();

  const { packed, listenCitations } = await prepareServerTurnContext({
    sessionId: body.sessionId,
    userId: composioUserId,
    channelMode: 'live',
    baseSystemInstruction: basePersona,
    messages: Array.isArray(body.messages) ? body.messages : undefined,
    contextSummary: body.contextSummary,
    memorySnapshot: body.memorySnapshot,
    pueSnapshot: body.pueSnapshot,
    listenSnapshot: body.listenSnapshot,
    pinnedListenSessionId: body.pinnedListenSessionId,
    queryText: body.queryText,
    ...(typeof body.clientNowIso === 'string' ? { clientNowIso: body.clientNowIso } : {}),
    ...(typeof body.clientTimeZone === 'string' ? { clientTimeZone: body.clientTimeZone } : {}),
  });
  const systemInstruction = packed.systemInstruction;
  const excludeIds = new Set<string>(
    Array.isArray(body.excludeIds)
      ? body.excludeIds.filter((id): id is string => typeof id === 'string')
      : [],
  );
  const excludeModels = new Set<string>(
    Array.isArray(body.excludeModels)
      ? body.excludeModels.map((m) => normalizeModelId(String(m))).filter(Boolean)
      : [],
  );
  const cycleStep = typeof body.cycleStep === 'number' ? body.cycleStep : 0;

  const discoveredBidiModels = await discoverBidiLiveModels(apiKey);
  const candidates = buildOrderedLiveModelCandidates({
    router: globalLiveRouter,
    tiers: FRONTIER_TIER_MODELS,
    discoveredBidiModels,
    excludeIds,
    excludeModels,
    cycleStep,
  });

  if (candidates.length === 0) {
    throw new ApiHttpError(
      502,
      'No compatible Gemini Live voice model is currently available for this API key.',
    );
  }

  const liveTools = agentSession?.tools ?? [];
  let lastErr: unknown = null;

  for (const candidate of candidates) {
    globalLiveRouter.recordRequest(candidate.tier.id, 400);
    const expireTime = new Date(Date.now() + 30 * 60_000).toISOString();
    const newSessionExpireTime = new Date(Date.now() + 2 * 60_000).toISOString();
    const config = buildLiveConnectConfig(candidate.tier, systemInstruction, liveTools);

    try {
      const authToken = await ai.authTokens.create({
        config: {
          uses: 2,
          expireTime,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: candidate.modelName,
            config,
          },
        },
      });

      if (!authToken.name) {
        throw new Error('Empty auth token returned.');
      }

      return {
        token: authToken.name,
        model: candidate.modelName,
        tierId: candidate.tier.id,
        apiVersion: 'v1alpha',
        expiresAt: expireTime,
        candidateCount: candidates.length,
        activeToolkits: activeConnectorList,
        supportsNonBlockingTools: Boolean(candidate.tier.supportsThinkingConfig),
        listenCitations,
      };
    } catch (constrainedErr) {
      lastErr = constrainedErr;
      const errMsg = constrainedErr instanceof Error ? constrainedErr.message : String(constrainedErr ?? '');
      // If constrained config caused an argument error rather than missing model, try unlocked ephemeral token
      if (!errMsg.includes('NOT_FOUND') && !errMsg.includes('Requested entity was not found')) {
        try {
          const unlockedToken = await ai.authTokens.create({
            config: {
              uses: 2,
              expireTime,
              newSessionExpireTime,
            },
          });
          if (unlockedToken.name) {
            const formattedTools = formatToolsForLiveTier(liveTools, candidate.tier);
            return {
              token: unlockedToken.name,
              model: candidate.modelName,
              tierId: candidate.tier.id,
              apiVersion: 'v1alpha',
              expiresAt: expireTime,
              candidateCount: candidates.length,
              activeToolkits: activeConnectorList,
              supportsNonBlockingTools: Boolean(candidate.tier.supportsThinkingConfig),
              listenCitations,
              requiresClientConfig: true,
              clientConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName: 'Zephyr',
                    },
                  },
                },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                systemInstruction,
                ...(candidate.tier.supportsThinkingConfig ? { thinkingLevel: 'MEDIUM' as const } : {}),
                ...(formattedTools.length > 0 ? { tools: [{ functionDeclarations: formattedTools }] } : {}),
              },
            };
          }
        } catch (unlockedErr) {
          lastErr = unlockedErr;
        }
      }
      globalLiveRouter.markErrorCooldown(candidate.tier.id);
    }
  }

  throw new ApiHttpError(
    502,
    extractFriendlyGeminiError(lastErr ?? new Error('Miruo live voice is temporarily unavailable.')),
  );
}

export function extractSafeAuthUrlsFromToolResult(result: unknown): string[] {
  const found = new Set<string>();
  const tryAddUrl = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        found.add(parsed.toString());
      }
    } catch {
      // Ignore invalid URLs
    }
  };

  const visit = (node: unknown, depth = 0) => {
    if (!node || depth > 5) return;
    if (typeof node === 'object') {
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }
      const record = node as Record<string, unknown>;
      for (const [k, v] of Object.entries(record)) {
        const lower = k.toLowerCase();
        if (
          lower === 'redirect_url' ||
          lower === 'redirecturl' ||
          lower === 'auth_url' ||
          lower === 'authurl' ||
          lower === 'authorization_url' ||
          lower === 'connect_url'
        ) {
          tryAddUrl(v);
        } else {
          visit(v, depth + 1);
        }
      }
    }
  };

  visit(result);
  return Array.from(found);
}

export async function executeMiruoLiveTools(
  body: LiveToolRequestBody = {},
): Promise<LiveToolResponsePayload> {
  if (!isComposioConfigured()) {
    throw new ApiHttpError(503, 'Composio connectors are not configured on the server.');
  }

  const userId = normalizeUserId(body.userId);
  if (!userId) {
    throw new ApiHttpError(400, 'A valid userId is required.');
  }

  const enabledToolkits = normalizeToolkitSlugs(body.enabledToolkits);
  if (enabledToolkits.length === 0) {
    throw new ApiHttpError(400, 'At least one enabled connector toolkit is required.');
  }

  const rawCalls = Array.isArray(body.calls) ? body.calls.slice(0, 10) : [];
  if (rawCalls.length === 0) {
    throw new ApiHttpError(400, 'At least one tool call is required.');
  }

  const origin = resolveCallbackOrigin(body.clientOrigin);
  const agentSession = await createAgentToolSession({
    userId,
    enabledToolkits,
    origin,
  });

  if (!agentSession) {
    throw new ApiHttpError(503, 'Unable to initialize connector tools.');
  }

  const allowedToolNames = new Set(
    agentSession.tools.map((t) => (typeof t.name === 'string' ? t.name : '')).filter(Boolean),
  );
  const authUrls = new Set<string>();

  const functionResponses = await Promise.all(
    rawCalls.map(async (call) => {
      const name = typeof call?.name === 'string' ? call.name.trim() : '';
      const id = typeof call?.id === 'string' ? call.id : undefined;
      const args =
        call?.args && typeof call.args === 'object' && !Array.isArray(call.args)
          ? call.args
          : {};

      if (!name || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(name) || !allowedToolNames.has(name)) {
        return {
          ...(id ? { id } : {}),
          name: name || 'unknown_tool',
          response: { result: { error: 'Requested connector tool is not enabled for this session.' } },
          ...(body.nonBlocking ? { scheduling: FunctionResponseScheduling.WHEN_IDLE } : {}),
        };
      }

      let parsedResult: unknown;
      try {
        const rawResult = await agentSession.executeToolCall({ name, args });
        try {
          parsedResult = JSON.parse(rawResult);
        } catch {
          parsedResult = rawResult;
        }
        for (const url of extractSafeAuthUrlsFromToolResult(parsedResult)) {
          authUrls.add(url);
        }
      } catch (toolErr) {
        parsedResult = {
          error: toolErr instanceof Error ? toolErr.message : 'Tool execution failed',
        };
      }

      return {
        ...(id ? { id } : {}),
        name,
        response: { result: parsedResult },
        ...(body.nonBlocking ? { scheduling: FunctionResponseScheduling.WHEN_IDLE } : {}),
      };
    }),
  );

  return {
    functionResponses,
    authUrls: Array.from(authUrls),
  };
}

export async function syncMiruoMemory(body: MemorySyncRequestBody = {}) {
  try {
    return await runServerMemorySync({
      sessionId: body.sessionId,
      userId: body.userId,
      authorizedUserId: body.authorizedUserId,
      turns: Array.isArray(body.turns) ? body.turns : [],
      memorySnapshot: body.memorySnapshot,
      pueSnapshot: body.pueSnapshot,
      correction: body.correction,
      forceConsolidation: body.forceConsolidation,
      forceSynthesis: body.forceSynthesis,
      forceAudit: body.forceAudit,
      skipLlmExtraction: body.skipLlmExtraction,
      queued: body.queued,
    });
  } catch (err) {
    if (err instanceof UserCorrectionError) {
      throw new ApiHttpError(err.statusCode, err.message);
    }
    throw err;
  }
}

export const MIRUO_APP_VERSION = '1.1.0';

export function getMiruoHealthPayload(options: { liveWs: boolean }): {
  ok: true;
  version: string;
  commit: string | null;
  liveWs: boolean;
  liveTools: boolean;
  composioConfigured: boolean;
  telegramConfigured: boolean;
} {
  const rawSha = process.env.VERCEL_GIT_COMMIT_SHA?.trim() || '';
  const commit = rawSha ? rawSha.slice(0, 7) : null;
  return {
    ok: true,
    version: MIRUO_APP_VERSION,
    commit,
    liveWs: options.liveWs,
    liveTools: true,
    composioConfigured: isComposioConfigured(),
    telegramConfigured: isTelegramDbConfigured(),
  };
}

export interface CloudSyncRequestBody {
  snapshot?: unknown;
}

export async function getMiruoCloudSyncState(options?: {
  verify?: boolean;
  diagnose?: boolean;
}): Promise<{
  ok: boolean;
  configured: boolean;
  snapshot: MiruoCloudSnapshot | null;
  rev: number;
  hash: string;
  diagnosis?: TelegramDiagnosisReport;
}> {
  if (options?.diagnose) {
    const diagnosis = await globalTelegramDb.diagnose();
    return {
      ok: diagnosis.ok,
      configured: diagnosis.configured,
      snapshot: null,
      rev: 0,
      hash: '',
      diagnosis,
    };
  }

  if (!isTelegramDbConfigured()) {
    return {
      ok: true,
      configured: false,
      snapshot: null,
      rev: 0,
      hash: '',
    };
  }
  try {
    if (options?.verify) {
      const check = await globalTelegramDb.verify();
      if (!check.ok) {
        throw new ApiHttpError(502, 'Telegram session is not authorized.', {
          errorCode: 'AUTH_EXPIRED',
          recommendation: 'Generate a fresh StringSession for TELEGRAM_SESSION.',
        });
      }
      return {
        ok: true,
        configured: true,
        snapshot: null,
        rev: 0,
        hash: '',
      };
    }
    const pulled = await globalTelegramDb.pullSnapshot();
    if (pulled.snapshot) {
      globalTelegramWingman.hydrateCloudSnapshot(pulled.snapshot);
    }
    if (pulled.snapshot?.sections?.telegramWingman?.config) {
      globalTelegramWingman.setConfig(pulled.snapshot.sections.telegramWingman.config, {
        fromCloudSnapshotUpdatedAt: pulled.snapshot.sections.telegramWingman.updatedAt,
      });
    }
    return {
      ok: true,
      configured: pulled.configured,
      snapshot: pulled.snapshot,
      rev: pulled.rev,
      hash: pulled.hash,
    };
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    const info = classifyTelegramError(err);
    throw new ApiHttpError(502, info.message, {
      errorCode: info.errorCode,
      rpcCode: info.rpcCode,
      recommendation: info.recommendation,
    });
  }
}

export async function syncMiruoCloudState(body: CloudSyncRequestBody | unknown = {}): Promise<{
  ok: true;
  configured: boolean;
  status: 'synced' | 'unchanged' | 'unconfigured';
  snapshot: MiruoCloudSnapshot;
  rev: number;
  hash: string;
}> {
  const rawRecord =
    body && typeof body === 'object' && 'snapshot' in body
      ? (body as CloudSyncRequestBody).snapshot
      : body;
  const sanitized = sanitizeCloudSnapshot(rawRecord);
  if (!sanitized) {
    throw new ApiHttpError(400, 'A valid cloud sync snapshot is required.');
  }

  globalTelegramWingman.hydrateCloudSnapshot(sanitized);
  if (sanitized.sections.telegramWingman?.config) {
    globalTelegramWingman.setConfig(sanitized.sections.telegramWingman.config, {
      fromCloudSnapshotUpdatedAt: sanitized.sections.telegramWingman.updatedAt,
    });
  }

  if (!isTelegramDbConfigured()) {
    return {
      ok: true,
      configured: false,
      status: 'unconfigured',
      snapshot: sanitized,
      rev: sanitized.updatedAt,
      hash: sanitized.hash || '',
    };
  }

  try {
    const pushed = await globalTelegramDb.pushSnapshot(sanitized);
    globalTelegramWingman.hydrateCloudSnapshot(pushed.snapshot);
    if (pushed.snapshot.sections.telegramWingman?.config) {
      globalTelegramWingman.setConfig(pushed.snapshot.sections.telegramWingman.config, {
        fromCloudSnapshotUpdatedAt: pushed.snapshot.sections.telegramWingman.updatedAt,
      });
    }
    return {
      ok: true,
      configured: pushed.configured,
      status: pushed.status,
      snapshot: pushed.snapshot,
      rev: pushed.rev,
      hash: pushed.hash,
    };
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    const info = classifyTelegramError(err);
    throw new ApiHttpError(502, info.message, {
      errorCode: info.errorCode,
      rpcCode: info.rpcCode,
      recommendation: info.recommendation,
    });
  }
}

export async function applyMiruoPueCorrection(body: PueCorrectionRequestBody = {}) {
  if (!body.correction || typeof body.correction !== 'object' || !body.correction.action) {
    throw new ApiHttpError(400, 'A valid PUE correction action payload is required.');
  }
  try {
    return await applyServerPueCorrection({
      sessionId: body.sessionId,
      userId: body.userId,
      authorizedUserId: body.authorizedUserId,
      pueSnapshot: body.pueSnapshot,
      correction: body.correction,
    });
  } catch (err) {
    if (err instanceof UserCorrectionError) {
      throw new ApiHttpError(err.statusCode, err.message);
    }
    throw err;
  }
}

export interface TelegramAssistantRequestInput {
  method: 'GET' | 'POST';
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  authHeader?: string | null;
}

function parsePeerIdParam(raw: unknown): string {
  const peerId = typeof raw === 'string' ? raw.trim() : '';
  if (!peerId || peerId.length > 140) {
    throw new ApiHttpError(400, 'A valid Telegram peerId is required.');
  }
  return peerId;
}

function parseMessageIdParam(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ApiHttpError(400, 'A valid positive targetMessageId is required.');
  }
  return n;
}

function parseLimitParam(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function rethrowTelegramAssistantError(err: unknown): never {
  if (err instanceof ApiHttpError) throw err;
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  if (
    rawMessage.includes('comment section') ||
    rawMessage.includes('Comment section') ||
    rawMessage.includes('Blocked direct send')
  ) {
    throw new ApiHttpError(409, rawMessage);
  }
  const info = classifyTelegramError(err);
  throw new ApiHttpError(502, info.message || rawMessage || 'Telegram request failed.', {
    errorCode: info.errorCode,
    rpcCode: info.rpcCode,
    recommendation: info.recommendation,
  });
}

async function resolveEffectiveWingmanConfig(rawConfig?: unknown): Promise<TelegramWingmanConfig> {
  if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
    return globalTelegramWingman.setConfig(rawConfig);
  }
  // On serverless cold starts, hydrate synced targets/rules from Telegram DB if available
  const current = globalTelegramWingman.getConfig();
  if (
    isTelegramDbConfigured() &&
    !current.enabled &&
    current.lovelyTargets.length === 0 &&
    current.againstTargets.length === 0
  ) {
    try {
      const pulled = await globalTelegramDb.pullSnapshot();
      if (pulled.snapshot) {
        globalTelegramWingman.hydrateCloudSnapshot(pulled.snapshot);
      }
      if (pulled.snapshot?.sections?.telegramWingman?.config) {
        return globalTelegramWingman.setConfig(pulled.snapshot.sections.telegramWingman.config, {
          fromCloudSnapshotUpdatedAt: pulled.snapshot.sections.telegramWingman.updatedAt,
        });
      }
    } catch {
      // Non-fatal: continue with current config
    }
  }
  return sanitizeTelegramWingmanConfig(current);
}

export async function handleTelegramAssistantRequest(
  input: TelegramAssistantRequestInput,
): Promise<Record<string, unknown>> {
  const query = input.query ?? {};
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : {};
  const action =
    (typeof body.action === 'string' ? body.action.trim() : '') ||
    (typeof query.action === 'string' ? query.action.trim() : '') ||
    (input.method === 'GET' ? 'status' : '');

  try {
    if (input.method === 'GET') {
      if (action === 'status' || !action) {
        const status = await globalTelegramWingman.getStatus();
        return { ok: true, ...status };
      }
      if (action === 'dialogs') {
        const limit = parseLimitParam(query.limit, 35, 5, 80);
        const dialogs = await globalTelegramWingman.listDialogs(limit);
        return { ok: true, dialogs };
      }
      if (action === 'messages') {
        const peerId = parsePeerIdParam(query.peerId);
        const limit = parseLimitParam(query.limit, 30, 5, 60);
        const data = await globalTelegramWingman.getDialogMessages(peerId, limit);
        return { ok: true, ...data };
      }
      if (action === 'poll_cues') {
        const cronSecret = process.env.CRON_SECRET?.trim();
        if (cronSecret && input.authHeader !== `Bearer ${cronSecret}`) {
          throw new ApiHttpError(401, 'Unauthorized cue polling request.');
        }
        const config = await resolveEffectiveWingmanConfig();
        const result = await globalTelegramWingman.pollAndProcessCues(config);
        return { ok: true, ...result };
      }
      throw new ApiHttpError(400, `Unsupported GET action "${action}".`);
    }

    switch (action) {
      case 'status': {
        const status = await globalTelegramWingman.getStatus();
        return { ok: true, ...status };
      }

      case 'set_config': {
        const config = globalTelegramWingman.setConfig(body.config ?? body);
        let daemonRunning = false;
        if (config.enabled) {
          const started = await globalTelegramWingman.startNodeDaemon(config).catch(() => ({
            running: false,
          }));
          daemonRunning = started.running;
        } else {
          await globalTelegramWingman.stopNodeDaemon().catch(() => {});
        }
        return { ok: true, config, daemonRunning };
      }

      case 'list_dialogs': {
        const limit = parseLimitParam(body.limit, 35, 5, 80);
        const dialogs = await globalTelegramWingman.listDialogs(limit);
        return { ok: true, dialogs };
      }

      case 'get_messages': {
        const peerId = parsePeerIdParam(body.peerId);
        const limit = parseLimitParam(body.limit, 30, 5, 60);
        const data = await globalTelegramWingman.getDialogMessages(peerId, limit);
        return { ok: true, ...data };
      }

      case 'inspect_thread': {
        const peerId = parsePeerIdParam(body.peerId);
        const targetMessageId = parseMessageIdParam(body.targetMessageId);
        const config = await resolveEffectiveWingmanConfig(body.config);
        const inspection = await globalTelegramWingman.inspectThread({
          peerId,
          targetMessageId,
          config,
        });
        return { ok: true, inspection };
      }

      case 'generate_reply': {
        const peerId = parsePeerIdParam(body.peerId);
        const targetMessageId = parseMessageIdParam(body.targetMessageId);
        const cueText = typeof body.cueText === 'string' ? body.cueText.trim().slice(0, 800) : '';
        const modeOverride = body.modeOverride ? normalizeWingmanMode(body.modeOverride) : undefined;
        const config = await resolveEffectiveWingmanConfig(body.config);
        const generated = await globalTelegramWingman.generateDraftReply({
          peerId,
          targetMessageId,
          cueText,
          modeOverride,
          config,
        });
        return { ok: true, ...generated };
      }

      case 'send_reply': {
        const peerId = parsePeerIdParam(body.peerId);
        const targetMessageId = parseMessageIdParam(body.targetMessageId);
        const replyText = typeof body.replyText === 'string' ? body.replyText.trim().slice(0, 4000) : '';
        if (!replyText) {
          throw new ApiHttpError(400, 'Reply text cannot be empty.');
        }
        const mode = body.mode ? normalizeWingmanMode(body.mode) : undefined;
        const stealthCueMessageId =
          typeof body.stealthCueMessageId === 'number' &&
          Number.isInteger(body.stealthCueMessageId) &&
          body.stealthCueMessageId > 0
            ? body.stealthCueMessageId
            : null;
        const config = await resolveEffectiveWingmanConfig(body.config);
        const result = await globalTelegramWingman.sendWingmanReply({
          peerId,
          targetMessageId,
          replyText,
          mode,
          stealthCueMessageId,
          config,
        });
        if (!result.commentsOpen) {
          throw new ApiHttpError(
            409,
            result.commentsReason || 'Channel comment section is closed — reply was not sent.',
          );
        }
        return { ...result };
      }

      case 'poll_cues': {
        const config = await resolveEffectiveWingmanConfig(body.config);
        const result = await globalTelegramWingman.pollAndProcessCues(config);
        return { ok: true, ...result };
      }

      default:
        throw new ApiHttpError(400, `Unsupported action "${action || 'empty'}".`);
    }
  } catch (err) {
    rethrowTelegramAssistantError(err);
  }
}


