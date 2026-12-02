import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionCall,
  type Part,
} from '@google/genai';
import { Api, Logger, TelegramClient, utils } from 'telegram';
import type { EntityLike } from 'telegram/define.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { returnBigInt } from 'telegram/Helpers.js';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import {
  CHAT_TIER_MODELS,
  buildConnectorSystemInstructionSection,
  buildOrderedChatModelCandidates,
  discoverGenerateContentModels,
  extractFriendlyGeminiError,
  globalChatRouter,
  loadMiruoPersonaPrompt,
  requireMiruoApiKey,
} from './miruoApi.js';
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
  getTelegramDbCredentials,
  globalTelegramDb,
  inspectTelegramEnvConfig,
  isTelegramDbConfigured,
} from './telegramDb.js';
import {
  assertSafeSendTarget,
  checkChannelCommentsOpen,
  extractIsolatedReplyTree,
  type RawTelegramTreeMessage,
} from './telegramReplyTree.js';
import {
  buildTelegramWingmanSystemInstruction,
  buildTelegramWingmanUserPrompt,
  getAllowedOwnerUsernames,
  isAuthorizedOwnerAccount,
  normalizeTelegramHandle,
  parseMiruoTelegramCue,
  resolveEffectiveWingmanMode,
  resolveTargetRelationship,
  type ParsedMiruoCue,
} from './telegramWingmanPrompt.js';
import {
  createDefaultTelegramWingmanConfig,
  normalizeWingmanMode,
  sanitizeTelegramWingmanConfig,
  type TelegramAssistantActivityItem,
  type TelegramChatMessageItem,
  type TelegramDialogSummary,
  type TelegramThreadInspection,
  type TelegramWingmanConfig,
  type TelegramWingmanMode,
} from '../utils/telegramWingmanConfig.js';
import {
  prepareServerTurnContext,
  recordCompletedTurnExperiences,
  runServerMemorySync,
} from '../memory/serverMemory.js';
import type { MemoryStoreSnapshot } from '../memory/store.js';
import { DEFAULT_STREAM_SESSION_ID } from '../memory/transport.js';
import type { BackgroundLlmCaller } from '../memory/workers.js';
import type { PueRepositorySnapshot } from '../pue/transport.js';
import {
  createEmptyCloudSnapshot,
  sanitizeCloudSnapshot,
  sanitizeMessagesForCloud,
  type MiruoCloudSnapshot,
} from '../utils/cloudSyncModel.js';
import { buildContextPayload, type ChatMessage } from '../utils/thread.js';
import { estimateTextTokens } from '../lib/rateRouter.js';

const CONNECT_TIMEOUT_MS = 15_000;
const OP_TIMEOUT_MS = 25_000;
const MAX_PROCESSED_CUE_CACHE = 400;
const MAX_ACTIVITY_ITEMS = 60;
const CUE_LOOKBACK_SECONDS = 20 * 60; // 20 minutes lookback during cue sweeps

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function formatSenderInfo(sender: unknown): {
  senderId: string;
  senderName: string;
  senderUsername: string | null;
} {
  if (!sender || typeof sender !== 'object') {
    return { senderId: '', senderName: 'Unknown', senderUsername: null };
  }
  if (sender instanceof Api.User) {
    const fullName = [sender.firstName, sender.lastName].filter(Boolean).join(' ').trim();
    return {
      senderId: sender.id ? sender.id.toString() : '',
      senderName: fullName || (sender.username ? `@${sender.username}` : 'User'),
      senderUsername: typeof sender.username === 'string' && sender.username ? sender.username : null,
    };
  }
  if (sender instanceof Api.Channel || sender instanceof Api.Chat) {
    return {
      senderId: sender.id ? sender.id.toString() : '',
      senderName: sender.title || 'Channel',
      senderUsername:
        'username' in sender && typeof sender.username === 'string' && sender.username
          ? sender.username
          : null,
    };
  }
  return { senderId: '', senderName: 'Unknown', senderUsername: null };
}

function getEntityKindAndMeta(entity: unknown): {
  peerId: string;
  title: string;
  username: string | null;
  kind: 'private' | 'group' | 'channel';
} | null {
  if (!entity || typeof entity !== 'object') return null;
  if (entity instanceof Api.ChatEmpty || entity instanceof Api.UserEmpty) return null;

  let peerId = '';
  try {
    peerId = utils.getPeerId(entity as never);
  } catch {
    return null;
  }

  if (entity instanceof Api.User) {
    const name = [entity.firstName, entity.lastName].filter(Boolean).join(' ').trim();
    return {
      peerId,
      title: name || (entity.username ? `@${entity.username}` : `User ${peerId}`),
      username: entity.username || null,
      kind: 'private',
    };
  }

  if (entity instanceof Api.Channel) {
    const isBroadcast = Boolean(entity.broadcast && !entity.megagroup);
    return {
      peerId,
      title: entity.title || `Channel ${peerId}`,
      username: entity.username || null,
      kind: isBroadcast ? 'channel' : 'group',
    };
  }

  if (entity instanceof Api.Chat) {
    return {
      peerId,
      title: entity.title || `Group ${peerId}`,
      username: null,
      kind: 'group',
    };
  }

  return null;
}

function extractMessageReplyIds(msg: Api.Message): {
  replyToMsgId: number | null;
  replyToTopId: number | null;
} {
  const header = msg.replyTo;
  if (header instanceof Api.MessageReplyHeader) {
    return {
      replyToMsgId: typeof header.replyToMsgId === 'number' ? header.replyToMsgId : null,
      replyToTopId: typeof header.replyToTopId === 'number' ? header.replyToTopId : null,
    };
  }
  return { replyToMsgId: null, replyToTopId: null };
}

async function toTreeMessage(
  msg: Api.Message,
  entitiesById: Map<string, unknown>,
): Promise<RawTelegramTreeMessage> {
  let sender: unknown = null;
  if (msg.fromId) {
    try {
      const fromPeerId = utils.getPeerId(msg.fromId);
      sender = entitiesById.get(fromPeerId) ?? null;
    } catch {
      sender = null;
    }
  }
  if (!sender && msg.peerId) {
    try {
      const peerKey = utils.getPeerId(msg.peerId);
      if (!msg.fromId && entitiesById.has(peerKey)) {
        sender = entitiesById.get(peerKey);
      }
    } catch {
      // Ignore
    }
  }
  if (!sender) {
    try {
      sender = await msg.getSender();
    } catch {
      sender = null;
    }
  }

  const info = formatSenderInfo(sender);
  const { replyToMsgId, replyToTopId } = extractMessageReplyIds(msg);
  return {
    id: msg.id,
    date: typeof msg.date === 'number' ? msg.date : 0,
    text: typeof msg.message === 'string' ? msg.message : '',
    isOutgoing: Boolean(msg.out),
    senderId: info.senderId,
    senderLabel: info.senderName,
    senderUsername: info.senderUsername,
    replyToMsgId,
    replyToTopId,
  };
}

function createWingmanGenAIClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function cleanGeneratedReplyText(raw: string): string {
  let text = raw.trim();
  if (
    (text.startsWith('"') && text.endsWith('"') && !text.slice(1, -1).includes('"')) ||
    (text.startsWith("'") && text.endsWith("'") && !text.slice(1, -1).includes("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text.slice(0, 4000);
}

export interface TelegramCloudStateStore {
  isConfigured(): boolean;
  pullSnapshot(): Promise<{ configured: boolean; snapshot: MiruoCloudSnapshot | null }>;
  pushSnapshot(snapshot: MiruoCloudSnapshot): Promise<{
    configured: boolean;
    snapshot: MiruoCloudSnapshot;
  }>;
}

export interface TelegramDirectChatGeneratorInput {
  userText: string;
  userMessageId: string;
  userCreatedAt: number;
  peerId: string;
  cloudSnapshot: MiruoCloudSnapshot;
  quotedText?: string | null;
  nowIso?: string;
}

export interface TelegramDirectChatGeneratorResult {
  replyText: string;
  modelUsed: string;
  userChatMsg: ChatMessage;
  sessionId: string;
  pueUserId: string;
  preparedMemorySnapshot: MemoryStoreSnapshot;
  preparedPueSnapshot: PueRepositorySnapshot;
}

export interface TelegramWingmanGeneratorInput {
  inspection: TelegramThreadInspection;
  cueText?: string;
  modeOverride?: TelegramWingmanMode;
  againstOwner?: boolean;
  config?: TelegramWingmanConfig;
  memorySnapshot?: MemoryStoreSnapshot | null;
  pueSnapshot?: PueRepositorySnapshot | null;
  sessionId?: string;
  pueUserId?: string;
}

export interface TelegramWingmanServiceDependencies {
  cloudStore?: TelegramCloudStateStore;
  directChatGenerator?: (
    input: TelegramDirectChatGeneratorInput,
  ) => Promise<TelegramDirectChatGeneratorResult>;
  wingmanGenerator?: (
    input: TelegramWingmanGeneratorInput,
  ) => Promise<{
    replyText: string;
    effectiveMode: TelegramWingmanMode;
    modelUsed: string;
  }>;
  llmCaller?: BackgroundLlmCaller;
}

export type TelegramCueRouteDecision =
  | {
      route: 'direct_chat';
      targetMessageId: number | null;
    }
  | {
      route: 'wingman';
      targetMessageId: number;
    }
  | {
      route: 'skip';
      reason: string;
    };

const defaultTelegramCloudStateStore: TelegramCloudStateStore = {
  isConfigured: () => isTelegramDbConfigured(),
  pullSnapshot: () => globalTelegramDb.pullSnapshot(),
  pushSnapshot: (snapshot) => globalTelegramDb.pushSnapshot(snapshot),
};

export function resolveCloudSnapshotIds(snapshot: MiruoCloudSnapshot): {
  sessionId: string;
  pueUserId: string;
  composioUserId: string;
  enabledToolkits: string[];
} {
  const sessionId = snapshot.sections.memory.sessionId?.trim() || DEFAULT_STREAM_SESSION_ID;
  const connectorUserId = normalizeUserId(snapshot.sections.connectors.userId) ?? '';
  const pueUsers = snapshot.sections.pue.snapshot.users ?? {};

  let pueUserId = connectorUserId || sessionId;
  if (connectorUserId && pueUsers[connectorUserId]) {
    pueUserId = connectorUserId;
  } else {
    const firstActiveKey = Object.keys(pueUsers).find(
      (key) => Object.keys(pueUsers[key]?.assertions ?? {}).length > 0,
    );
    if (firstActiveKey) {
      pueUserId = firstActiveKey;
    } else if (connectorUserId) {
      pueUserId = connectorUserId;
    }
  }

  return {
    sessionId,
    pueUserId,
    composioUserId: connectorUserId || 'miruo-default-user',
    enabledToolkits: normalizeToolkitSlugs(snapshot.sections.connectors.enabled),
  };
}

export function decideTelegramCueRoute(params: {
  chatKind: 'private' | 'group' | 'channel';
  peerId: string;
  peerUsername?: string | null;
  selfUserId?: string | null;
  selfUsername?: string | null;
  allowedOwners: readonly string[];
  parsedCue: ParsedMiruoCue;
  replyToMsgId: number | null;
  replyToFromOwner?: boolean;
  isReplyToMiruo?: boolean;
  latestIncomingPrivateMsgId?: number | null;
  latestIncomingGroupMsgId?: number | null;
}): TelegramCueRouteDecision {
  const {
    chatKind,
    peerId,
    peerUsername,
    selfUserId,
    selfUsername,
    allowedOwners,
    parsedCue,
    replyToMsgId,
    replyToFromOwner,
    isReplyToMiruo,
    latestIncomingPrivateMsgId,
    latestIncomingGroupMsgId,
  } = params;

  if (chatKind === 'channel') {
    if (!replyToMsgId) {
      return { route: 'skip', reason: 'Missing channel post target.' };
    }
    return { route: 'wingman', targetMessageId: replyToMsgId };
  }

  const normalizedOwners = new Set(
    allowedOwners.map((h) => normalizeTelegramHandle(h)).filter(Boolean),
  );
  const peerHandle = normalizeTelegramHandle(peerUsername);
  const selfHandle = normalizeTelegramHandle(selfUsername);

  if (chatKind === 'private') {
    const isSelfSavedMessages = Boolean(
      (selfUserId && peerId === selfUserId) ||
        (selfHandle && peerHandle && peerHandle === selfHandle) ||
        peerId === 'me',
    );
    if (isSelfSavedMessages) {
      return { route: 'direct_chat', targetMessageId: replyToMsgId ?? null };
    }

    const isOwnerAltChat = Boolean(peerHandle && normalizedOwners.has(peerHandle));
    if (isOwnerAltChat) {
      if (
        replyToMsgId &&
        !isReplyToMiruo &&
        (parsedCue.isWingmanDirective ||
          (parsedCue.modeHint !== 'adaptive' && parsedCue.modeHint !== 'assistive'))
      ) {
        return { route: 'wingman', targetMessageId: replyToMsgId };
      }
      return { route: 'direct_chat', targetMessageId: replyToMsgId ?? null };
    }

    const targetMessageId = replyToMsgId ?? latestIncomingPrivateMsgId ?? null;
    if (!targetMessageId) {
      return { route: 'skip', reason: 'No incoming third-party message to reply to in DM.' };
    }
    return { route: 'wingman', targetMessageId };
  }

  // Group / Supergroup
  if (isReplyToMiruo) {
    return { route: 'direct_chat', targetMessageId: replyToMsgId ?? null };
  }

  if (replyToMsgId) {
    if (
      replyToFromOwner &&
      !parsedCue.isWingmanDirective &&
      parsedCue.modeHint !== 'larper' &&
      parsedCue.modeHint !== 'mate' &&
      parsedCue.modeHint !== 'lovely'
    ) {
      return { route: 'direct_chat', targetMessageId: replyToMsgId };
    }
    return { route: 'wingman', targetMessageId: replyToMsgId };
  }

  if (
    (parsedCue.isWingmanDirective ||
      parsedCue.modeHint === 'larper' ||
      parsedCue.modeHint === 'mate' ||
      parsedCue.modeHint === 'lovely') &&
    latestIncomingGroupMsgId
  ) {
    return { route: 'wingman', targetMessageId: latestIncomingGroupMsgId };
  }

  return { route: 'direct_chat', targetMessageId: null };
}

export async function buildWingmanSharedMemorySnippet(params: {
  memorySnapshot?: MemoryStoreSnapshot | null;
  pueSnapshot?: PueRepositorySnapshot | null;
  sessionId?: string;
  pueUserId?: string;
  queryText: string;
}): Promise<string> {
  const hasMemories =
    Boolean(params.memorySnapshot) &&
    (Object.keys(params.memorySnapshot?.memories ?? {}).length > 0 ||
      Boolean(params.memorySnapshot?.coreMemory));
  const hasPue =
    Boolean(params.pueSnapshot) &&
    Object.values(params.pueSnapshot?.users ?? {}).some(
      (u) => Object.keys(u?.assertions ?? {}).length > 0,
    );

  if (!hasMemories && !hasPue) {
    return '';
  }

  try {
    const prepared = await prepareServerTurnContext({
      sessionId: params.sessionId || DEFAULT_STREAM_SESSION_ID,
      ...(params.pueUserId ? { userId: params.pueUserId } : {}),
      channelMode: 'chat',
      baseSystemInstruction: '',
      messages: [],
      memorySnapshot: params.memorySnapshot,
      pueSnapshot: params.pueSnapshot,
      queryText: params.queryText,
    });
    const block = prepared.packed.workspaceContextBlock?.trim() || '';
    if (!block) return '';
    return block.length > 2_200 ? `${block.slice(0, 2_197).trimEnd()}...` : block;
  } catch {
    return '';
  }
}

export async function generateSharedMiruoDirectChatReply(
  input: TelegramDirectChatGeneratorInput,
): Promise<TelegramDirectChatGeneratorResult> {
  const apiKey = requireMiruoApiKey('GEMINI_API_KEY is not configured for Telegram chat.');
  const ai = createWingmanGenAIClient(apiKey);
  const { sessionId, pueUserId, composioUserId, enabledToolkits } =
    resolveCloudSnapshotIds(input.cloudSnapshot);

  const cleanUserText = input.userText.trim();
  const cleanQuote = typeof input.quotedText === 'string' ? input.quotedText.trim() : '';
  const effectiveUserText = cleanQuote
    ? cleanUserText
      ? `[Replying to: "${cleanQuote.slice(0, 800)}"]\n\n${cleanUserText}`
      : cleanQuote.slice(0, 1200)
    : cleanUserText || 'Hey Miruo';

  const userChatMsg: ChatMessage = {
    id: input.userMessageId,
    role: 'user',
    content: effectiveUserText,
    createdAt: input.userCreatedAt,
  };

  const combinedMessages = sanitizeMessagesForCloud([
    ...input.cloudSnapshot.sections.stream.messages,
    userChatMsg,
  ]);
  const payload = buildContextPayload(combinedMessages, 16);

  let agentSession: AgentToolSession | null = null;
  if (enabledToolkits.length > 0 && isComposioConfigured()) {
    try {
      agentSession = await createAgentToolSession({
        userId: composioUserId,
        enabledToolkits,
        origin: resolveCallbackOrigin(),
      });
    } catch {
      agentSession = null;
    }
  }

  const activeConnectorList =
    agentSession && agentSession.tools.length > 0 ? enabledToolkits : [];
  const connectorSection = buildConnectorSystemInstructionSection(activeConnectorList, 'chat');
  const basePersona = connectorSection
    ? `${loadMiruoPersonaPrompt()}\n\n${connectorSection}`
    : loadMiruoPersonaPrompt();

  const prepared = await prepareServerTurnContext({
    sessionId,
    userId: pueUserId,
    channelMode: 'chat',
    baseSystemInstruction: basePersona,
    messages: payload.messages,
    contextSummary: payload.contextSummary,
    memorySnapshot: input.cloudSnapshot.sections.memory.snapshot,
    pueSnapshot: input.cloudSnapshot.sections.pue.snapshot,
    queryText: effectiveUserText,
    ...(input.nowIso ? { nowIso: input.nowIso } : {}),
  });

  const systemInstruction = prepared.packed.systemInstruction;
  const activeMessages =
    prepared.packed.recentMessages.length > 0 ? prepared.packed.recentMessages : payload.messages;

  let estimatedInputChars = systemInstruction.length;
  const contents: Content[] = activeMessages
    .map((m) => {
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
      } satisfies Content;
    })
    .filter((c) => (c.parts?.length ?? 0) > 0);

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: effectiveUserText }] });
  }

  const estimatedTokens = Math.max(
    prepared.packed.allocation.totalEstimatedTokens,
    estimateTextTokens('x'.repeat(Math.max(16, estimatedInputChars))),
  );
  const discoveredModels = await discoverGenerateContentModels(apiKey);
  const candidates = buildOrderedChatModelCandidates({
    router: globalChatRouter,
    tiers: CHAT_TIER_MODELS,
    discoveredModels,
    estimatedTokens,
  });

  const hasTools = Boolean(agentSession && agentSession.tools.length > 0);
  const executionModes = hasTools ? [true, false] : [false];
  let lastErr: unknown = null;

  for (const useTools of executionModes) {
    for (const candidate of candidates) {
      globalChatRouter.recordRequest(candidate.id, estimatedTokens);
      try {
        let replyText = '';

        if (useTools && agentSession && agentSession.tools.length > 0) {
          const history = contents.slice(0, -1);
          const latestParts = contents[contents.length - 1]?.parts ?? [{ text: effectiveUserText }];
          const chat = ai.chats.create({
            model: candidate.apiModel,
            history,
            config: {
              systemInstruction,
              tools: [{ functionDeclarations: agentSession.tools }],
              ...(candidate.supportsThinkingConfig
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          });

          let nextMessage: string | Part[] = latestParts;
          for (let round = 0; round < 8; round += 1) {
            const response = await chat.sendMessage({
              message: nextMessage,
            });
            const pendingCalls: FunctionCall[] = Array.isArray(response.functionCalls)
              ? response.functionCalls
              : [];
            if (typeof response.text === 'string' && response.text.trim()) {
              replyText = cleanGeneratedReplyText(response.text);
            }
            if (pendingCalls.length === 0) {
              break;
            }
            const responseParts: Part[] = [];
            for (const fc of pendingCalls) {
              let parsedResult: unknown;
              try {
                const rawResult = await agentSession.executeToolCall({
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
                  error: toolErr instanceof Error ? toolErr.message : 'Tool execution failed',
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
          const response = await ai.models.generateContent({
            model: candidate.apiModel,
            contents,
            config: {
              systemInstruction,
              abortSignal: AbortSignal.timeout(18_000),
              ...(candidate.supportsThinkingConfig
                ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                : {}),
            },
          });
          replyText = cleanGeneratedReplyText(response.text ?? '');
        }

        if (!replyText) {
          throw new Error('Model returned an empty reply.');
        }

        globalChatRouter.recordTokens(candidate.id, estimateTextTokens(replyText));
        return {
          replyText,
          modelUsed: candidate.apiModel,
          userChatMsg,
          sessionId,
          pueUserId,
          preparedMemorySnapshot: prepared.snapshot,
          preparedPueSnapshot: prepared.pueSnapshot,
        };
      } catch (err) {
        lastErr = err;
        globalChatRouter.markErrorCooldown(candidate.id, 60_000);
      }
    }
  }

  throw new Error(
    extractFriendlyGeminiError(lastErr ?? new Error('Unable to generate Miruo reply.')),
  );
}

export async function generateTelegramWingmanReplyText(
  params: TelegramWingmanGeneratorInput,
): Promise<{
  replyText: string;
  effectiveMode: TelegramWingmanMode;
  modelUsed: string;
}> {
  const apiKey = requireMiruoApiKey('GEMINI_API_KEY is not configured for Telegram Wingman.');
  const ai = createWingmanGenAIClient(apiKey);
  const config = sanitizeTelegramWingmanConfig(params.config);
  const parsedCue = params.cueText ? parseMiruoTelegramCue(params.cueText) : null;
  const effectiveCueText = parsedCue?.triggered ? parsedCue.cueText : (params.cueText ?? '').trim();
  const againstOwner = Boolean(params.againstOwner || parsedCue?.againstOwner);

  const effectiveMode = resolveEffectiveWingmanMode({
    defaultMode:
      params.modeOverride && params.modeOverride !== 'adaptive'
        ? params.modeOverride
        : config.defaultMode,
    cueModeHint:
      params.modeOverride && params.modeOverride !== 'adaptive'
        ? params.modeOverride
        : parsedCue?.modeHint ?? 'adaptive',
    relationship: params.inspection.relationship,
    againstOwner,
  });

  const sharedMemoryContext = await buildWingmanSharedMemorySnippet({
    memorySnapshot: params.memorySnapshot,
    pueSnapshot: params.pueSnapshot,
    sessionId: params.sessionId,
    pueUserId: params.pueUserId,
    queryText: [
      effectiveCueText,
      params.inspection.counterpartName,
      ...params.inspection.isolatedTree.map((m) => m.text),
    ]
      .filter(Boolean)
      .join(' '),
  });

  const systemInstruction = buildTelegramWingmanSystemInstruction({
    mode: effectiveMode,
    relationship: params.inspection.relationship,
    againstOwner,
    config,
  });

  const userPrompt = buildTelegramWingmanUserPrompt({
    inspection: params.inspection,
    cueText: effectiveCueText,
    againstOwner,
    sharedMemoryContext,
  });

  const estimatedTokens = estimateTextTokens(`${systemInstruction}\n${userPrompt}`);
  const discoveredModels = await discoverGenerateContentModels(apiKey);
  const candidates = buildOrderedChatModelCandidates({
    router: globalChatRouter,
    tiers: CHAT_TIER_MODELS,
    discoveredModels,
    estimatedTokens,
  });

  let lastErr: unknown = null;
  for (const candidate of candidates) {
    globalChatRouter.recordRequest(candidate.id, estimatedTokens);
    try {
      const response = await ai.models.generateContent({
        model: candidate.apiModel,
        contents: userPrompt,
        config: {
          systemInstruction,
          abortSignal: AbortSignal.timeout(18_000),
          ...(candidate.supportsThinkingConfig
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
        },
      });
      const text = cleanGeneratedReplyText(response.text ?? '');
      if (!text) {
        throw new Error('Model returned an empty reply.');
      }
      globalChatRouter.recordTokens(candidate.id, estimateTextTokens(text));
      return {
        replyText: text,
        effectiveMode,
        modelUsed: candidate.apiModel,
      };
    } catch (err) {
      lastErr = err;
      globalChatRouter.markErrorCooldown(candidate.id, 60_000);
    }
  }

  throw new Error(extractFriendlyGeminiError(lastErr ?? new Error('Unable to generate Telegram reply.')));
}

export class TelegramWingmanService {
  private activeConfig: TelegramWingmanConfig = createDefaultTelegramWingmanConfig();
  private explicitlyDisabled = false;
  private readonly processedCueKeys = new Set<string>();
  private readonly sentMiruoReplyKeys = new Set<string>();
  private readonly activityLog: TelegramAssistantActivityItem[] = [];
  private opQueue: Promise<unknown> = Promise.resolve();
  private cachedCloudSnapshot: MiruoCloudSnapshot | null = null;
  private readonly cloudStore: TelegramCloudStateStore;
  private readonly directChatGenerator: (
    input: TelegramDirectChatGeneratorInput,
  ) => Promise<TelegramDirectChatGeneratorResult>;
  private readonly wingmanGenerator: (
    input: TelegramWingmanGeneratorInput,
  ) => Promise<{
    replyText: string;
    effectiveMode: TelegramWingmanMode;
    modelUsed: string;
  }>;
  private readonly llmCaller?: BackgroundLlmCaller;

  // Optional persistent Node daemon client (used only outside serverless runtimes)
  private daemonClient: TelegramClient | null = null;
  private daemonTimer: ReturnType<typeof setInterval> | null = null;
  private daemonStarting = false;
  private daemonSelfId = '';
  private daemonSelfUsername: string | null = null;

  constructor(deps: TelegramWingmanServiceDependencies = {}) {
    this.cloudStore = deps.cloudStore ?? defaultTelegramCloudStateStore;
    this.directChatGenerator = deps.directChatGenerator ?? generateSharedMiruoDirectChatReply;
    this.wingmanGenerator = deps.wingmanGenerator ?? generateTelegramWingmanReplyText;
    this.llmCaller = deps.llmCaller;
  }

  public getConfig(): TelegramWingmanConfig {
    return this.activeConfig;
  }

  public setConfig(
    incoming: unknown,
    options?: { fromCloudSnapshotUpdatedAt?: number },
  ): TelegramWingmanConfig {
    const sanitized = sanitizeTelegramWingmanConfig(incoming);
    if (options?.fromCloudSnapshotUpdatedAt === 0 && !this.explicitlyDisabled) {
      this.activeConfig = {
        ...sanitized,
        enabled: this.activeConfig.enabled,
      };
      return this.activeConfig;
    }
    this.activeConfig = sanitized;
    this.explicitlyDisabled = !sanitized.enabled;
    return this.activeConfig;
  }

  public hydrateCloudSnapshot(snapshot: MiruoCloudSnapshot | null | undefined): void {
    const sanitized = snapshot ? sanitizeCloudSnapshot(snapshot) : null;
    if (sanitized) {
      this.cachedCloudSnapshot = sanitized;
    }
  }

  public getCachedCloudSnapshot(): MiruoCloudSnapshot | null {
    return this.cachedCloudSnapshot;
  }

  private async loadSharedCloudSnapshot(): Promise<MiruoCloudSnapshot> {
    if (this.cloudStore.isConfigured()) {
      try {
        const pulled = await this.cloudStore.pullSnapshot();
        const sanitized = pulled.snapshot ? sanitizeCloudSnapshot(pulled.snapshot) : null;
        if (sanitized) {
          this.cachedCloudSnapshot = sanitized;
          return sanitized;
        }
      } catch {
        // Fall back to in-memory snapshot if pull transiently fails
      }
    }
    if (!this.cachedCloudSnapshot) {
      this.cachedCloudSnapshot = createEmptyCloudSnapshot(Date.now());
    }
    return this.cachedCloudSnapshot;
  }

  private async persistDirectChatTurn(params: {
    cloudSnapshot: MiruoCloudSnapshot;
    sessionId: string;
    pueUserId: string;
    preparedMemorySnapshot: MemoryStoreSnapshot;
    preparedPueSnapshot: PueRepositorySnapshot;
    userChatMsg: ChatMessage;
    assistantChatMsg: ChatMessage;
  }): Promise<MiruoCloudSnapshot> {
    const now = Date.now();
    const userOccurredAt = new Date(params.userChatMsg.createdAt).toISOString();
    const assistantOccurredAt = new Date(params.assistantChatMsg.createdAt).toISOString();
    const turns = [
      {
        id: params.userChatMsg.id,
        role: 'user' as const,
        content: params.userChatMsg.content,
        occurredAt: userOccurredAt,
        channel: 'chat' as const,
      },
      {
        id: params.assistantChatMsg.id,
        role: 'assistant' as const,
        content: params.assistantChatMsg.content,
        occurredAt: assistantOccurredAt,
        channel: 'chat' as const,
      },
    ];

    let finalMemorySnapshot = recordCompletedTurnExperiences({
      sessionId: params.sessionId,
      channel: 'chat',
      turns,
      nowIso: assistantOccurredAt,
    });
    let finalPueSnapshot = params.preparedPueSnapshot;

    try {
      const syncResult = await withTimeout(
        runServerMemorySync({
          sessionId: params.sessionId,
          userId: params.pueUserId,
          authorizedUserId: params.pueUserId,
          turns,
          memorySnapshot: params.preparedMemorySnapshot,
          pueSnapshot: params.preparedPueSnapshot,
          ...(this.llmCaller ? { llmCaller: this.llmCaller } : {}),
          nowIso: assistantOccurredAt,
        }),
        10_000,
        'Telegram shared memory sync',
      );
      finalMemorySnapshot = syncResult.memorySnapshot;
      finalPueSnapshot = syncResult.pueSnapshot;
    } catch {
      // Keep deterministic L0 + prepared PUE snapshot if background LLM extraction fails or key is absent
    }

    const updated = sanitizeCloudSnapshot({
      ...params.cloudSnapshot,
      updatedAt: now,
      sections: {
        ...params.cloudSnapshot.sections,
        stream: {
          updatedAt: now,
          messages: sanitizeMessagesForCloud([
            ...params.cloudSnapshot.sections.stream.messages,
            params.userChatMsg,
            params.assistantChatMsg,
          ]),
        },
        memory: {
          updatedAt: now,
          sessionId: params.sessionId,
          snapshot: finalMemorySnapshot,
        },
        pue: {
          updatedAt: now,
          snapshot: finalPueSnapshot,
        },
      },
    });

    const finalSnapshot = updated ?? params.cloudSnapshot;
    this.cachedCloudSnapshot = finalSnapshot;

    if (this.cloudStore.isConfigured()) {
      try {
        const pushed = await this.cloudStore.pushSnapshot(finalSnapshot);
        const sanitizedPushed = sanitizeCloudSnapshot(pushed.snapshot);
        if (sanitizedPushed) {
          this.cachedCloudSnapshot = sanitizedPushed;
          return sanitizedPushed;
        }
      } catch {
        // Non-fatal: keep in-memory snapshot even if cloud push transiently fails
      }
    }

    return finalSnapshot;
  }

  public getRecentActivity(): TelegramAssistantActivityItem[] {
    return [...this.activityLog];
  }

  private recordActivity(item: TelegramAssistantActivityItem): void {
    this.activityLog.unshift(item);
    if (this.activityLog.length > MAX_ACTIVITY_ITEMS) {
      this.activityLog.length = MAX_ACTIVITY_ITEMS;
    }
  }

  private markCueProcessed(peerId: string, msgId: number): void {
    const key = `${peerId}:${msgId}`;
    this.processedCueKeys.add(key);
    if (this.processedCueKeys.size > MAX_PROCESSED_CUE_CACHE) {
      const oldest = this.processedCueKeys.values().next().value;
      if (oldest) this.processedCueKeys.delete(oldest);
    }
  }

  private isCueProcessed(peerId: string, msgId: number): boolean {
    return this.processedCueKeys.has(`${peerId}:${msgId}`);
  }

  private markSentMiruoReply(peerId: string, msgId: number): void {
    if (!msgId) return;
    const key = `${peerId}:${msgId}`;
    this.sentMiruoReplyKeys.add(key);
    if (this.sentMiruoReplyKeys.size > MAX_PROCESSED_CUE_CACHE) {
      const oldest = this.sentMiruoReplyKeys.values().next().value;
      if (oldest) this.sentMiruoReplyKeys.delete(oldest);
    }
  }

  private isKnownMiruoReply(
    peerId: string,
    msgId: number,
    cloudSnapshot?: MiruoCloudSnapshot | null,
  ): boolean {
    if (!msgId) return false;
    if (this.sentMiruoReplyKeys.has(`${peerId}:${msgId}`)) return true;
    if (!cloudSnapshot) return false;
    const expectedId = `tg_a_${peerId}_${msgId}`;
    return cloudSnapshot.sections.stream.messages.some((m) => m.id === expectedId);
  }

  private isCuePersistedInCloud(
    peerId: string,
    cueMsgId: number,
    cloudSnapshot?: MiruoCloudSnapshot | null,
  ): boolean {
    if (!cloudSnapshot) return false;
    const expectedId = `tg_u_${peerId}_${cueMsgId}`;
    return cloudSnapshot.sections.stream.messages.some((m) => m.id === expectedId);
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private createFreshClient(): TelegramClient {
    const creds = getTelegramDbCredentials();
    if (!creds) {
      throw new Error('TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION must be configured.');
    }
    return new TelegramClient(
      new StringSession(creds.session),
      creds.apiId,
      creds.apiHash,
      {
        connectionRetries: 2,
        requestRetries: 2,
        retryDelay: 500,
        autoReconnect: false,
        floodSleepThreshold: 10,
        baseLogger: new Logger(LogLevel.NONE),
      },
    );
  }

  private async withClient<T>(fn: (client: TelegramClient, self: Api.User | null) => Promise<T>): Promise<T> {
    return this.enqueueOp(async () => {
      // Reuse active daemon client when available on persistent Node runtime
      if (this.daemonClient && this.daemonClient.connected) {
        let me: Api.User | null = null;
        try {
          const rawMe = await this.daemonClient.getMe();
          me = rawMe instanceof Api.User ? rawMe : null;
        } catch {
          me = null;
        }
        return fn(this.daemonClient, me);
      }

      const client = this.createFreshClient();
      try {
        await withTimeout(client.connect(), CONNECT_TIMEOUT_MS, 'Telegram connect');
        const authorized = await withTimeout(
          client.checkAuthorization(),
          CONNECT_TIMEOUT_MS,
          'Telegram authorization',
        );
        if (!authorized) {
          throw new Error('AUTH_KEY_UNREGISTERED');
        }
        const rawMe = await withTimeout(client.getMe(), 8_000, 'Telegram getMe').catch(() => null);
        const me = rawMe instanceof Api.User ? rawMe : null;
        return await fn(client, me);
      } finally {
        await client.destroy().catch(() => {});
      }
    });
  }

  private async resolvePeerEntity(
    client: TelegramClient,
    rawPeerId: string,
  ): Promise<{
    inputPeer: Api.TypeInputPeer;
    entity: Api.TypeUser | Api.TypeChat | null;
    meta: { peerId: string; title: string; username: string | null; kind: 'private' | 'group' | 'channel' };
  }> {
    const trimmed = rawPeerId.trim();
    if (!trimmed) {
      throw new Error('A valid Telegram peerId is required.');
    }

    let entity: unknown = null;
    try {
      const target: EntityLike = /^-?\d+$/.test(trimmed)
        ? (utils.parseID(trimmed) as EntityLike)
        : trimmed.replace(/^@/, '');
      entity = await withTimeout(client.getEntity(target), OP_TIMEOUT_MS, 'Resolve peer entity');
    } catch {
      // Fallback: scan top dialogs if cold StringSession lacks accessHash
      const dialogs = await withTimeout(
        client.getDialogs({ limit: 100 }),
        OP_TIMEOUT_MS,
        'List dialogs fallback',
      );
      for (const dlg of dialogs) {
        const meta = getEntityKindAndMeta(dlg.entity);
        if (meta && (meta.peerId === trimmed || (meta.username && meta.username.toLowerCase() === trimmed.replace(/^@/, '').toLowerCase()))) {
          entity = dlg.entity;
          break;
        }
      }
    }

    if (!entity) {
      throw new Error('PEER_NOT_FOUND: Target Telegram chat was not found.');
    }

    const meta = getEntityKindAndMeta(entity);
    if (!meta) {
      throw new Error('PEER_NOT_FOUND: Target entity is empty or unsupported.');
    }

    const inputPeer = utils.getInputPeer(entity as never);
    return {
      inputPeer,
      entity: entity as Api.TypeUser | Api.TypeChat,
      meta,
    };
  }

  private async buildInspectionWithClient(params: {
    client: TelegramClient;
    self: Api.User | null;
    peerId: string;
    targetMessageId: number;
    config: TelegramWingmanConfig;
  }): Promise<TelegramThreadInspection> {
    const { client, self, peerId, targetMessageId, config } = params;
    const resolved = await this.resolvePeerEntity(client, peerId);
    const selfId = self?.id ? self.id.toString() : '';
    const selfUsername = self?.username || null;
    const ownerUserIds = selfId ? [selfId] : [];
    const ownerUsernames = getAllowedOwnerUsernames([
      ...config.ownerUsernames,
      ...(selfUsername ? [selfUsername] : []),
    ]);

    let fetchPeer: Api.TypeInputPeer = resolved.inputPeer;
    let sendPeerId = resolved.meta.peerId;
    let sendPeerTitle = resolved.meta.title;
    let sendReplyToMsgId = targetMessageId;
    let commentsRequired = false;
    let commentsOpen = true;
    let commentsReason: string | undefined;
    let channelPostContext: string | null = null;
    let channelPostId: number | null = null;
    let effectiveTargetMsgId = targetMessageId;

    const fetchedMessages: Api.Message[] = [];
    const entitiesById = new Map<string, unknown>();
    entitiesById.set(resolved.meta.peerId, resolved.entity);

    // Fetch target message from original peer first
    const targetArr = await withTimeout(
      client.getMessages(resolved.inputPeer, { ids: [targetMessageId] }),
      OP_TIMEOUT_MS,
      'Fetch target message',
    );
    const targetMsg = targetArr?.[0];
    if (!(targetMsg instanceof Api.Message)) {
      throw new Error(`Target message #${targetMessageId} was not found.`);
    }

    // Channel guard: if broadcast channel, verify comment section is open and route ONLY to comment section
    if (resolved.meta.kind === 'channel') {
      commentsRequired = true;
      channelPostId = targetMsg.id;
      channelPostContext = typeof targetMsg.message === 'string' ? targetMsg.message.trim() : null;

      let discussionRes: Api.messages.DiscussionMessage | null = null;
      try {
        discussionRes = await withTimeout(
          client.invoke(
            new Api.messages.GetDiscussionMessage({
              peer: resolved.inputPeer,
              msgId: targetMessageId,
            }),
          ),
          OP_TIMEOUT_MS,
          'Check channel comment section',
        );
      } catch {
        discussionRes = null;
      }

      const discMsg = discussionRes?.messages?.[0];
      const discChat =
        discMsg && discMsg instanceof Api.Message && discMsg.peerId
          ? discussionRes?.chats?.find((c) => {
              try {
                return utils.getPeerId(c as never) === utils.getPeerId(discMsg.peerId);
              } catch {
                return false;
              }
            }) ?? null
          : null;

      const check = checkChannelCommentsOpen({
        isBroadcastChannel: true,
        postHasRepliesCommentsFlag: Boolean(targetMsg.replies?.comments),
        hasDiscussionGroup: Boolean(discChat),
        discussionPostId: discMsg instanceof Api.Message ? discMsg.id : null,
        discussionChatLeft: discChat instanceof Api.Channel ? Boolean(discChat.left) : false,
        discussionJoinRequestRequired:
          discChat instanceof Api.Channel ? Boolean(discChat.joinRequest) : false,
      });

      commentsOpen = check.open;
      commentsReason = check.reason;

      if (check.open && discChat && discMsg instanceof Api.Message) {
        if (discChat instanceof Api.Channel && discChat.left && !discChat.joinRequest) {
          try {
            const inputDiscChan = new Api.InputChannel({
              channelId: discChat.id,
              accessHash: discChat.accessHash ?? returnBigInt(0),
            });
            await client.invoke(new Api.channels.JoinChannel({ channel: inputDiscChan }));
          } catch {
            // Best-effort join if public discussion group
          }
        }
        const discPeer = utils.getInputPeer(discChat as never);
        const discMeta = getEntityKindAndMeta(discChat);
        fetchPeer = discPeer;
        sendPeerId = discMeta?.peerId ?? utils.getPeerId(discChat as never);
        sendPeerTitle = `${resolved.meta.title} — Comments`;
        sendReplyToMsgId = discMsg.id;
        effectiveTargetMsgId = discMsg.id;
        entitiesById.set(sendPeerId, discChat);
        for (const u of discussionRes?.users ?? []) {
          try {
            entitiesById.set(utils.getPeerId(u as never), u);
          } catch {
            // Skip
          }
        }
        for (const m of discussionRes?.messages ?? []) {
          if (m instanceof Api.Message) {
            fetchedMessages.push(m);
          }
        }
        try {
          const repliesRes = await withTimeout(
            client.invoke(
              new Api.messages.GetReplies({
                peer: discPeer,
                msgId: discMsg.id,
                offsetId: 0,
                offsetDate: 0,
                addOffset: 0,
                limit: 40,
                maxId: 0,
                minId: 0,
                hash: returnBigInt(0),
              }),
            ),
            OP_TIMEOUT_MS,
            'Fetch channel comments',
          );
          if ('users' in repliesRes) {
            for (const u of repliesRes.users ?? []) {
              try {
                entitiesById.set(utils.getPeerId(u as never), u);
              } catch {
                // Ignore
              }
            }
          }
          if ('messages' in repliesRes) {
            for (const m of repliesRes.messages ?? []) {
              if (m instanceof Api.Message) {
                fetchedMessages.push(m);
              }
            }
          }
        } catch {
          // Non-fatal if thread has 0 replies yet
        }
      }
    } else {
      // Private chat or Group / Discussion supergroup
      fetchedMessages.push(targetMsg);
      const recent = await withTimeout(
        client.getMessages(resolved.inputPeer, {
          limit: 60,
          offsetId: targetMessageId + 25,
        }),
        OP_TIMEOUT_MS,
        'Fetch recent thread context',
      );
      for (const m of recent) {
        if (m instanceof Api.Message) {
          fetchedMessages.push(m);
        }
      }

      // If inside a supergroup comment thread (replyToTopId), also pull GetReplies on root post
      const targetReplyIds = extractMessageReplyIds(targetMsg);
      const threadTopId = targetReplyIds.replyToTopId;
      if (threadTopId && resolved.meta.kind === 'group') {
        channelPostId = threadTopId;
        try {
          const rootArr = await client.getMessages(resolved.inputPeer, { ids: [threadTopId] });
          if (rootArr?.[0] instanceof Api.Message) {
            fetchedMessages.push(rootArr[0]);
            if (typeof rootArr[0].message === 'string' && rootArr[0].message.trim()) {
              channelPostContext = rootArr[0].message.trim();
            }
          }
          const repliesRes = await client.invoke(
            new Api.messages.GetReplies({
              peer: resolved.inputPeer,
              msgId: threadTopId,
              offsetId: 0,
              offsetDate: 0,
              addOffset: 0,
              limit: 40,
              maxId: 0,
              minId: 0,
              hash: returnBigInt(0),
            }),
          );
          if ('users' in repliesRes) {
            for (const u of repliesRes.users ?? []) {
              try {
                entitiesById.set(utils.getPeerId(u as never), u);
              } catch {
                // Ignore
              }
            }
          }
          if ('messages' in repliesRes) {
            for (const m of repliesRes.messages ?? []) {
              if (m instanceof Api.Message) {
                fetchedMessages.push(m);
              }
            }
          }
        } catch {
          // Optional thread root enrichment
        }
      }
    }

    // Iteratively resolve missing parent replyToMsgId ancestors (up to 12 hops)
    const msgMap = new Map<number, Api.Message>();
    for (const m of fetchedMessages) {
      msgMap.set(m.id, m);
    }
    for (let hop = 0; hop < 12; hop++) {
      const missingIds = new Set<number>();
      for (const m of msgMap.values()) {
        const { replyToMsgId } = extractMessageReplyIds(m);
        if (replyToMsgId && !msgMap.has(replyToMsgId)) {
          missingIds.add(replyToMsgId);
        }
      }
      if (missingIds.size === 0) break;
      const batch = Array.from(missingIds).slice(0, 20);
      try {
        const parents = await client.getMessages(fetchPeer, { ids: batch });
        let added = 0;
        for (const p of parents) {
          if (p instanceof Api.Message && !msgMap.has(p.id)) {
            msgMap.set(p.id, p);
            added += 1;
          }
        }
        if (added === 0) break;
      } catch {
        break;
      }
    }

    const rawTreeMsgs: RawTelegramTreeMessage[] = [];
    for (const m of msgMap.values()) {
      rawTreeMsgs.push(await toTreeMessage(m, entitiesById));
    }

    const targetTreeNode =
      rawTreeMsgs.find((m) => m.id === effectiveTargetMsgId) ??
      rawTreeMsgs.find((m) => m.id === targetMessageId) ??
      null;

    // Identify the counterpart (the person we replied with)
    let counterpartId = '';
    let counterpartName = resolved.meta.kind === 'private' ? resolved.meta.title : 'Participant';
    let counterpartUsername: string | null =
      resolved.meta.kind === 'private' ? resolved.meta.username : null;

    if (targetTreeNode && !targetTreeNode.isOutgoing) {
      counterpartId = targetTreeNode.senderId;
      counterpartName = targetTreeNode.senderLabel;
      counterpartUsername = targetTreeNode.senderUsername;
    } else if (resolved.meta.kind === 'private') {
      counterpartId = resolved.meta.peerId;
    } else if (targetTreeNode?.replyToMsgId) {
      const parent = rawTreeMsgs.find((m) => m.id === targetTreeNode.replyToMsgId);
      if (parent && !parent.isOutgoing) {
        counterpartId = parent.senderId;
        counterpartName = parent.senderLabel;
        counterpartUsername = parent.senderUsername;
      }
    }

    const isolatedTree = extractIsolatedReplyTree({
      messages: rawTreeMsgs,
      targetMessageId: effectiveTargetMsgId,
      chatKind: resolved.meta.kind,
      ownerUserIds,
      ownerUsernames,
      counterpartId,
      counterpartUsername,
      channelPostId,
      channelPostText: channelPostContext,
      maxMessages: 24,
    });

    const relationship = resolveTargetRelationship({
      counterpartId,
      counterpartUsername,
      counterpartName,
      lovelyTargets: config.lovelyTargets,
      againstTargets: config.againstTargets,
      ownerUsernames,
    });

    return {
      peerId: resolved.meta.peerId,
      peerTitle: resolved.meta.title,
      chatKind: resolved.meta.kind,
      targetMessageId,
      sendPeerId,
      sendPeerTitle,
      sendReplyToMsgId,
      commentsRequired,
      commentsOpen,
      ...(commentsReason ? { commentsReason } : {}),
      counterpartId,
      counterpartName,
      counterpartUsername,
      relationship,
      isolatedTree,
      ...(channelPostContext ? { channelPostContext } : {}),
    };
  }

  public async getStatus(): Promise<{
    configured: boolean;
    geminiConfigured: boolean;
    ownerAuthorized: boolean;
    selfUsername: string | null;
    selfName: string | null;
    allowedOwners: string[];
    config: TelegramWingmanConfig;
    daemonRunning: boolean;
    recentActivity: TelegramAssistantActivityItem[];
  }> {
    const env = inspectTelegramEnvConfig();
    const geminiConfigured = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
    );
    const allowedOwners = getAllowedOwnerUsernames(this.activeConfig.ownerUsernames);

    if (!env.valid) {
      return {
        configured: false,
        geminiConfigured,
        ownerAuthorized: false,
        selfUsername: this.daemonSelfUsername,
        selfName: null,
        allowedOwners,
        config: this.activeConfig,
        daemonRunning: Boolean(this.daemonClient?.connected),
        recentActivity: this.getRecentActivity(),
      };
    }

    return this.withClient(async (_client, self) => {
      const info = formatSenderInfo(self);
      const effectiveSelfId = info.senderId || this.daemonSelfId;
      const effectiveSelfUsername = info.senderUsername ?? this.daemonSelfUsername;
      const ownerAuthorized = isAuthorizedOwnerAccount({
        senderUsername: effectiveSelfUsername,
        senderId: effectiveSelfId,
        isOutgoing: true,
        selfUserId: effectiveSelfId,
        selfUsername: effectiveSelfUsername,
        allowedOwners,
      });
      return {
        configured: true,
        geminiConfigured,
        ownerAuthorized,
        selfUsername: effectiveSelfUsername,
        selfName: info.senderName,
        allowedOwners,
        config: this.activeConfig,
        daemonRunning: Boolean(this.daemonClient?.connected),
        recentActivity: this.getRecentActivity(),
      };
    });
  }

  public async listDialogs(limit = 35): Promise<TelegramDialogSummary[]> {
    return this.withClient(async (client) => {
      const clamped = Math.max(5, Math.min(80, limit));
      const dialogs = await withTimeout(
        client.getDialogs({ limit: clamped }),
        OP_TIMEOUT_MS,
        'Fetch Telegram dialogs',
      );
      const out: TelegramDialogSummary[] = [];
      for (const dlg of dialogs) {
        const meta = getEntityKindAndMeta(dlg.entity);
        if (!meta) continue;
        const msg = dlg.message instanceof Api.Message ? dlg.message : null;
        out.push({
          peerId: meta.peerId,
          title: meta.title,
          username: meta.username,
          kind: meta.kind,
          unreadCount: typeof dlg.unreadCount === 'number' ? dlg.unreadCount : 0,
          lastMessageId: msg ? msg.id : null,
          lastMessageText: msg && typeof msg.message === 'string' ? msg.message.slice(0, 140) : '',
          lastMessageDate: msg && typeof msg.date === 'number' ? msg.date : 0,
        });
      }
      return out;
    });
  }

  public async getDialogMessages(
    peerId: string,
    limit = 30,
  ): Promise<{
    peerId: string;
    peerTitle: string;
    chatKind: 'private' | 'group' | 'channel';
    messages: TelegramChatMessageItem[];
  }> {
    return this.withClient(async (client) => {
      const resolved = await this.resolvePeerEntity(client, peerId);
      const clamped = Math.max(5, Math.min(60, limit));
      const raw = await withTimeout(
        client.getMessages(resolved.inputPeer, { limit: clamped }),
        OP_TIMEOUT_MS,
        'Fetch dialog messages',
      );

      const items: TelegramChatMessageItem[] = [];
      for (const m of raw) {
        if (!(m instanceof Api.Message)) continue;
        let sender: unknown = null;
        try {
          sender = await m.getSender();
        } catch {
          sender = null;
        }
        const info = formatSenderInfo(sender);
        const { replyToMsgId, replyToTopId } = extractMessageReplyIds(m);
        const hasRepliesObj = m.replies instanceof Api.MessageReplies ? m.replies : null;
        items.push({
          id: m.id,
          date: typeof m.date === 'number' ? m.date : 0,
          text: typeof m.message === 'string' ? m.message : '',
          isOutgoing: Boolean(m.out),
          senderId: info.senderId,
          senderName: info.senderName,
          senderUsername: info.senderUsername,
          replyToMsgId,
          replyToTopId,
          ...(resolved.meta.kind === 'channel'
            ? {
                commentsCount: hasRepliesObj?.replies ?? 0,
                commentsOpen: Boolean(hasRepliesObj?.comments),
              }
            : {}),
        });
      }
      return {
        peerId: resolved.meta.peerId,
        peerTitle: resolved.meta.title,
        chatKind: resolved.meta.kind,
        messages: items.sort((a, b) => a.date - b.date || a.id - b.id),
      };
    });
  }

  public async inspectThread(params: {
    peerId: string;
    targetMessageId: number;
    config?: TelegramWingmanConfig;
  }): Promise<TelegramThreadInspection> {
    const config = params.config ? sanitizeTelegramWingmanConfig(params.config) : this.activeConfig;
    return this.withClient((client, self) =>
      this.buildInspectionWithClient({
        client,
        self,
        peerId: params.peerId,
        targetMessageId: params.targetMessageId,
        config,
      }),
    );
  }

  public async generateDraftReply(params: {
    peerId: string;
    targetMessageId: number;
    cueText?: string;
    modeOverride?: TelegramWingmanMode;
    config?: TelegramWingmanConfig;
  }): Promise<{
    inspection: TelegramThreadInspection;
    replyText: string;
    effectiveMode: TelegramWingmanMode;
    modelUsed: string;
  }> {
    const config = params.config ? sanitizeTelegramWingmanConfig(params.config) : this.activeConfig;
    const [inspection, cloudSnapshot] = await Promise.all([
      this.inspectThread({
        peerId: params.peerId,
        targetMessageId: params.targetMessageId,
        config,
      }),
      this.loadSharedCloudSnapshot(),
    ]);
    const { sessionId, pueUserId } = resolveCloudSnapshotIds(cloudSnapshot);
    const generated = await this.wingmanGenerator({
      inspection,
      cueText: params.cueText,
      modeOverride: params.modeOverride,
      config,
      memorySnapshot: cloudSnapshot.sections.memory.snapshot,
      pueSnapshot: cloudSnapshot.sections.pue.snapshot,
      sessionId,
      pueUserId,
    });
    return {
      inspection,
      ...generated,
    };
  }

  public async sendWingmanReply(params: {
    peerId: string;
    targetMessageId: number;
    replyText: string;
    mode?: TelegramWingmanMode;
    stealthCueMessageId?: number | null;
    config?: TelegramWingmanConfig;
  }): Promise<{
    ok: boolean;
    sentMessageId: number;
    sendPeerId: string;
    sendPeerTitle: string;
    commentsOpen: boolean;
    commentsReason?: string;
  }> {
    const config = params.config ? sanitizeTelegramWingmanConfig(params.config) : this.activeConfig;
    const cleanReply = cleanGeneratedReplyText(params.replyText);
    if (!cleanReply) {
      throw new Error('Reply text cannot be empty.');
    }

    return this.withClient(async (client, self) => {
      const inspection = await this.buildInspectionWithClient({
        client,
        self,
        peerId: params.peerId,
        targetMessageId: params.targetMessageId,
        config,
      });

      const sendResolved = await this.resolvePeerEntity(client, inspection.sendPeerId);
      assertSafeSendTarget({
        targetIsBroadcastChannel: inspection.chatKind === 'channel',
        commentsOpen: inspection.commentsOpen,
        sendPeerIsBroadcastChannel: sendResolved.meta.kind === 'channel',
      });

      if (
        typeof params.stealthCueMessageId === 'number' &&
        params.stealthCueMessageId > 0 &&
        config.stealthReplaceCue
      ) {
        try {
          const origPeer = await this.resolvePeerEntity(client, params.peerId);
          const origArr = await client.getMessages(origPeer.inputPeer, {
            ids: [params.stealthCueMessageId],
          });
          const origCue = origArr?.[0];
          if (origCue instanceof Api.Message && origCue.out) {
            await client.deleteMessages(origPeer.inputPeer, [params.stealthCueMessageId], {
              revoke: true,
            });
          }
        } catch {
          // Non-fatal: continue sending reply cleanly
        }
      }

      const sent = await withTimeout(
        client.sendMessage(sendResolved.inputPeer, {
          message: cleanReply,
          replyTo: inspection.sendReplyToMsgId,
        }),
        OP_TIMEOUT_MS,
        'Send Telegram reply',
      );

      const sentMessageId = typeof sent.id === 'number' ? sent.id : 0;
      this.recordActivity({
        id: `tg_act_${Date.now()}_${sentMessageId}`,
        timestamp: Date.now(),
        peerId: inspection.sendPeerId,
        peerTitle: inspection.sendPeerTitle,
        chatKind: inspection.chatKind,
        ...(params.stealthCueMessageId ? { cueMessageId: params.stealthCueMessageId } : {}),
        targetMessageId: inspection.targetMessageId,
        sentMessageId,
        mode: normalizeWingmanMode(params.mode),
        relationship: inspection.relationship,
        status: 'sent',
        replyPreview: cleanReply.slice(0, 180),
        detail:
          inspection.chatKind === 'channel'
            ? 'Posted in open channel comment section.'
            : 'Sent reply as your account.',
      });

      return {
        ok: true,
        sentMessageId,
        sendPeerId: inspection.sendPeerId,
        sendPeerTitle: inspection.sendPeerTitle,
        commentsOpen: inspection.commentsOpen,
      };
    });
  }

  public async processCueMessageWithClient(params: {
    client: TelegramClient;
    self: Api.User | null;
    peerId: string;
    peerUsername?: string | null;
    chatKind: 'private' | 'group' | 'channel';
    peerTitle: string;
    cueMessage: Api.Message;
    config: TelegramWingmanConfig;
    sharedSnapshot?: MiruoCloudSnapshot;
  }): Promise<TelegramAssistantActivityItem | null> {
    const { client, self, peerId, peerUsername, chatKind, peerTitle, cueMessage, config } = params;
    if (
      this.isCueProcessed(peerId, cueMessage.id) ||
      this.isKnownMiruoReply(peerId, cueMessage.id, params.sharedSnapshot ?? this.cachedCloudSnapshot)
    ) {
      return null;
    }

    const text = typeof cueMessage.message === 'string' ? cueMessage.message.trim() : '';
    const parsedCue = parseMiruoTelegramCue(text);
    if (!parsedCue.triggered) {
      return null;
    }

    let sender: unknown = null;
    try {
      sender = await cueMessage.getSender();
    } catch {
      sender = null;
    }
    const senderInfo = formatSenderInfo(sender);
    const selfInfo = formatSenderInfo(self);
    const allowedOwners = getAllowedOwnerUsernames([
      ...config.ownerUsernames,
      ...(selfInfo.senderUsername ? [selfInfo.senderUsername] : []),
    ]);

    const authorized = isAuthorizedOwnerAccount({
      senderUsername: senderInfo.senderUsername,
      senderId: senderInfo.senderId,
      isOutgoing: Boolean(cueMessage.out),
      selfUserId: selfInfo.senderId,
      selfUsername: selfInfo.senderUsername,
      allowedOwners,
    });

    if (!authorized) {
      this.markCueProcessed(peerId, cueMessage.id);
      const evt: TelegramAssistantActivityItem = {
        id: `tg_unauth_${Date.now()}_${cueMessage.id}`,
        timestamp: Date.now(),
        peerId,
        peerTitle,
        chatKind,
        cueMessageId: cueMessage.id,
        targetMessageId: cueMessage.id,
        mode: config.defaultMode,
        relationship: 'neutral',
        status: 'skipped_unauthorized',
        replyPreview: '',
        detail: `Ignored cue from unauthorized user ${senderInfo.senderUsername ? `@${senderInfo.senderUsername}` : senderInfo.senderName}.`,
      };
      this.recordActivity(evt);
      return evt;
    }

    const cloudSnapshot = params.sharedSnapshot ?? (await this.loadSharedCloudSnapshot());
    if (
      this.isKnownMiruoReply(peerId, cueMessage.id, cloudSnapshot) ||
      this.isCuePersistedInCloud(peerId, cueMessage.id, cloudSnapshot)
    ) {
      this.markCueProcessed(peerId, cueMessage.id);
      return null;
    }

    const peerResolved = await this.resolvePeerEntity(client, peerId);
    const { replyToMsgId } = extractMessageReplyIds(cueMessage);

    let replyToMsg: Api.Message | null = null;
    let replyToFromOwner = false;
    let isReplyToMiruo = false;
    if (replyToMsgId) {
      isReplyToMiruo = this.isKnownMiruoReply(peerId, replyToMsgId, cloudSnapshot);
      try {
        const arr = await client.getMessages(peerResolved.inputPeer, { ids: [replyToMsgId] });
        if (arr?.[0] instanceof Api.Message) {
          replyToMsg = arr[0];
          const replySender = await replyToMsg.getSender().catch(() => null);
          const replySenderInfo = formatSenderInfo(replySender);
          replyToFromOwner = isAuthorizedOwnerAccount({
            senderUsername: replySenderInfo.senderUsername,
            senderId: replySenderInfo.senderId,
            isOutgoing: Boolean(replyToMsg.out),
            selfUserId: selfInfo.senderId,
            selfUsername: selfInfo.senderUsername,
            allowedOwners,
          });
        }
      } catch {
        replyToMsg = null;
      }
    }

    let latestIncomingPrivateMsgId: number | null = null;
    let latestIncomingGroupMsgId: number | null = null;
    if (!replyToMsgId && (chatKind === 'private' || (chatKind === 'group' && parsedCue.isWingmanDirective))) {
      try {
        const recent = await client.getMessages(peerResolved.inputPeer, {
          limit: 12,
          maxId: cueMessage.id,
        });
        const latestIncoming = recent.find(
          (m): m is Api.Message =>
            m instanceof Api.Message &&
            m.id < cueMessage.id &&
            !m.out &&
            !this.isKnownMiruoReply(peerId, m.id, cloudSnapshot),
        );
        if (latestIncoming) {
          if (chatKind === 'private') {
            latestIncomingPrivateMsgId = latestIncoming.id;
          } else {
            latestIncomingGroupMsgId = latestIncoming.id;
          }
        }
      } catch {
        // Non-fatal
      }
    }

    const decision = decideTelegramCueRoute({
      chatKind,
      peerId: peerResolved.meta.peerId || peerId,
      peerUsername: peerUsername ?? peerResolved.meta.username,
      selfUserId: selfInfo.senderId,
      selfUsername: selfInfo.senderUsername,
      allowedOwners,
      parsedCue,
      replyToMsgId,
      replyToFromOwner,
      isReplyToMiruo,
      latestIncomingPrivateMsgId,
      latestIncomingGroupMsgId,
    });

    if (decision.route === 'skip') {
      this.markCueProcessed(peerId, cueMessage.id);
      return null;
    }

    const answerTargetId =
      decision.route === 'direct_chat' ? cueMessage.id : decision.targetMessageId;

    // Stateless idempotency check: skip if an outgoing reply already answered this cue/target
    try {
      const newerMsgs = await client.getMessages(peerResolved.inputPeer, {
        limit: 8,
        minId: cueMessage.id,
      });
      const alreadyAnswered = newerMsgs.some((m) => {
        if (!(m instanceof Api.Message) || !m.out || m.id <= cueMessage.id) return false;
        const r = extractMessageReplyIds(m);
        if (this.isKnownMiruoReply(peerId, m.id, cloudSnapshot)) {
          return r.replyToMsgId === answerTargetId || r.replyToMsgId === cueMessage.id;
        }
        const mCue = parseMiruoTelegramCue(typeof m.message === 'string' ? m.message : '');
        return !mCue.triggered && r.replyToMsgId === answerTargetId;
      });
      if (alreadyAnswered) {
        this.markCueProcessed(peerId, cueMessage.id);
        return null;
      }
    } catch {
      // Continue safely
    }

    this.markCueProcessed(peerId, cueMessage.id);

    if (decision.route === 'direct_chat') {
      try {
        const userCreatedAt =
          typeof cueMessage.date === 'number' && cueMessage.date > 0
            ? cueMessage.date * 1000
            : Date.now();
        const quotedText =
          replyToMsg && typeof replyToMsg.message === 'string' && replyToMsg.message.trim()
            ? replyToMsg.message.trim()
            : null;

        const generated = await this.directChatGenerator({
          userText: parsedCue.cueText,
          userMessageId: `tg_u_${peerId}_${cueMessage.id}`,
          userCreatedAt,
          peerId,
          cloudSnapshot,
          quotedText,
          nowIso: new Date(userCreatedAt).toISOString(),
        });

        const sent = await withTimeout(
          client.sendMessage(peerResolved.inputPeer, {
            message: generated.replyText,
            replyTo: cueMessage.id,
          }),
          OP_TIMEOUT_MS,
          'Send Telegram Miruo direct chat reply',
        );

        const sentMessageId = typeof sent.id === 'number' ? sent.id : 0;
        this.markSentMiruoReply(peerId, sentMessageId);

        const assistantCreatedAt = Math.max(userCreatedAt + 1, Date.now());
        const assistantChatMsg: ChatMessage = {
          id: `tg_a_${peerId}_${sentMessageId || `${cueMessage.id}_reply`}`,
          role: 'assistant',
          content: generated.replyText,
          createdAt: assistantCreatedAt,
        };

        await this.persistDirectChatTurn({
          cloudSnapshot,
          sessionId: generated.sessionId,
          pueUserId: generated.pueUserId,
          preparedMemorySnapshot: generated.preparedMemorySnapshot,
          preparedPueSnapshot: generated.preparedPueSnapshot,
          userChatMsg: generated.userChatMsg,
          assistantChatMsg,
        });

        const directEvent: TelegramAssistantActivityItem = {
          id: `tg_chat_${Date.now()}_${sentMessageId}`,
          timestamp: assistantCreatedAt,
          peerId: peerResolved.meta.peerId || peerId,
          peerTitle,
          chatKind,
          cueMessageId: cueMessage.id,
          targetMessageId: cueMessage.id,
          sentMessageId,
          mode: 'assistive',
          relationship: 'owner_self',
          status: 'sent',
          replyPreview: generated.replyText.slice(0, 180),
          detail: 'Replied in Miruo direct chat with shared memory.',
        };
        this.recordActivity(directEvent);
        return directEvent;
      } catch (err) {
        const info = classifyTelegramError(err);
        const errEvent: TelegramAssistantActivityItem = {
          id: `tg_err_${Date.now()}_${cueMessage.id}`,
          timestamp: Date.now(),
          peerId,
          peerTitle,
          chatKind,
          cueMessageId: cueMessage.id,
          targetMessageId: cueMessage.id,
          mode: 'assistive',
          relationship: 'owner_self',
          status: 'error',
          replyPreview: '',
          detail: info.message || (err instanceof Error ? err.message : 'Unable to send reply.'),
        };
        this.recordActivity(errEvent);
        return errEvent;
      }
    }

    const targetMessageId = decision.targetMessageId;
    try {
      const inspection = await this.buildInspectionWithClient({
        client,
        self,
        peerId,
        targetMessageId,
        config,
      });

      if (inspection.chatKind === 'channel' && !inspection.commentsOpen) {
        const closedEvent: TelegramAssistantActivityItem = {
          id: `tg_closed_${Date.now()}_${cueMessage.id}`,
          timestamp: Date.now(),
          peerId,
          peerTitle,
          chatKind: inspection.chatKind,
          cueMessageId: cueMessage.id,
          targetMessageId,
          mode: config.defaultMode,
          relationship: inspection.relationship,
          status: 'skipped_comments_closed',
          replyPreview: '',
          detail: inspection.commentsReason || 'Channel comment section is closed — write blocked.',
        };
        this.recordActivity(closedEvent);
        return closedEvent;
      }

      const { sessionId, pueUserId } = resolveCloudSnapshotIds(cloudSnapshot);
      const generated = await this.wingmanGenerator({
        inspection,
        cueText: parsedCue.cueText,
        modeOverride: parsedCue.modeHint,
        againstOwner: parsedCue.againstOwner,
        config,
        memorySnapshot: cloudSnapshot.sections.memory.snapshot,
        pueSnapshot: cloudSnapshot.sections.pue.snapshot,
        sessionId,
        pueUserId,
      });

      const sendResolved = await this.resolvePeerEntity(client, inspection.sendPeerId);
      assertSafeSendTarget({
        targetIsBroadcastChannel: inspection.chatKind === 'channel',
        commentsOpen: inspection.commentsOpen,
        sendPeerIsBroadcastChannel: sendResolved.meta.kind === 'channel',
      });

      if (config.stealthReplaceCue && parsedCue.isPureCommandCue && cueMessage.out) {
        try {
          await client.deleteMessages(peerResolved.inputPeer, [cueMessage.id], { revoke: true });
        } catch {
          // Best-effort stealth cue cleanup
        }
      }

      const sent = await withTimeout(
        client.sendMessage(sendResolved.inputPeer, {
          message: generated.replyText,
          replyTo: inspection.sendReplyToMsgId,
        }),
        OP_TIMEOUT_MS,
        'Send Telegram cue reply',
      );

      const sentMessageId = typeof sent.id === 'number' ? sent.id : 0;
      this.markSentMiruoReply(inspection.sendPeerId, sentMessageId);
      const sentEvent: TelegramAssistantActivityItem = {
        id: `tg_sent_${Date.now()}_${sentMessageId}`,
        timestamp: Date.now(),
        peerId: inspection.sendPeerId,
        peerTitle: inspection.sendPeerTitle,
        chatKind: inspection.chatKind,
        cueMessageId: cueMessage.id,
        targetMessageId,
        sentMessageId,
        mode: generated.effectiveMode,
        relationship: inspection.relationship,
        status: 'sent',
        replyPreview: generated.replyText.slice(0, 180),
        detail:
          inspection.chatKind === 'channel'
            ? 'Replied inside open channel comment section.'
            : 'Auto-replied as your account.',
      };
      this.recordActivity(sentEvent);
      return sentEvent;
    } catch (err) {
      const info = classifyTelegramError(err);
      const errEvent: TelegramAssistantActivityItem = {
        id: `tg_err_${Date.now()}_${cueMessage.id}`,
        timestamp: Date.now(),
        peerId,
        peerTitle,
        chatKind,
        cueMessageId: cueMessage.id,
        targetMessageId,
        mode: config.defaultMode,
        relationship: 'neutral',
        status: 'error',
        replyPreview: '',
        detail: info.message || (err instanceof Error ? err.message : 'Unable to send reply.'),
      };
      this.recordActivity(errEvent);
      return errEvent;
    }
  }

  public async pollAndProcessCues(configInput?: TelegramWingmanConfig): Promise<{
    scannedDialogs: number;
    processedCount: number;
    events: TelegramAssistantActivityItem[];
  }> {
    const config = configInput
      ? sanitizeTelegramWingmanConfig(configInput)
      : this.activeConfig;
    const cutoffUnix = Math.floor(Date.now() / 1000) - CUE_LOOKBACK_SECONDS;

    return this.withClient(async (client, self) => {
      const dialogs = await withTimeout(
        client.getDialogs({ limit: 18 }),
        OP_TIMEOUT_MS,
        'Poll dialogs for cues',
      );

      const targets: Array<{
        meta: { peerId: string; title: string; username: string | null; kind: 'private' | 'group' | 'channel' };
        inputPeer: Api.TypeInputPeer;
      }> = [];

      const seenPeerIds = new Set<string>();
      for (const dlg of dialogs) {
        const meta = getEntityKindAndMeta(dlg.entity);
        if (!meta) continue;
        seenPeerIds.add(meta.peerId);
        targets.push({ meta, inputPeer: utils.getInputPeer(dlg.entity as never) });
      }

      const selfPeerId = self?.id ? self.id.toString() : '';
      if (self && (!selfPeerId || !seenPeerIds.has(selfPeerId))) {
        try {
          const meMeta = getEntityKindAndMeta(self);
          if (meMeta && !seenPeerIds.has(meMeta.peerId)) {
            targets.unshift({
              meta: meMeta,
              inputPeer: utils.getInputPeer(self as never),
            });
          }
        } catch {
          // Non-fatal
        }
      }

      const events: TelegramAssistantActivityItem[] = [];
      let scannedDialogs = 0;
      let sharedSnapshot: MiruoCloudSnapshot | null = null;

      for (const target of targets) {
        scannedDialogs += 1;
        let recentMsgs: Api.Message[] = [];
        try {
          const raw = await client.getMessages(target.inputPeer, { limit: 6 });
          recentMsgs = raw.filter((m): m is Api.Message => m instanceof Api.Message);
        } catch {
          continue;
        }

        const candidateCues = recentMsgs
          .filter((m) => {
            if (typeof m.date === 'number' && m.date < cutoffUnix) return false;
            const rawText = typeof m.message === 'string' ? m.message : '';
            if (rawText.trim().startsWith('#MIRUO_DB_V1')) return false;
            const parsed = parseMiruoTelegramCue(rawText);
            return (
              parsed.triggered &&
              !this.isCueProcessed(target.meta.peerId, m.id) &&
              !this.isKnownMiruoReply(target.meta.peerId, m.id, this.cachedCloudSnapshot)
            );
          })
          .sort((a, b) => a.id - b.id);

        if (candidateCues.length > 0 && !sharedSnapshot) {
          sharedSnapshot = await this.loadSharedCloudSnapshot();
        }

        for (const cueMsg of candidateCues) {
          const evt = await this.processCueMessageWithClient({
            client,
            self,
            peerId: target.meta.peerId,
            peerUsername: target.meta.username,
            chatKind: target.meta.kind,
            peerTitle: target.meta.title,
            cueMessage: cueMsg,
            config,
            ...(sharedSnapshot ? { sharedSnapshot } : {}),
          });
          if (evt) {
            events.push(evt);
            sharedSnapshot = this.cachedCloudSnapshot ?? sharedSnapshot;
          }
          if (events.length >= 4) break;
        }
        if (events.length >= 4) break;
      }

      return {
        scannedDialogs,
        processedCount: events.filter((e) => e.status === 'sent').length,
        events,
      };
    });
  }

  public async bootstrapNodeDaemon(): Promise<{ running: boolean }> {
    const isServerless =
      process.env.VERCEL === '1' || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined;
    if (
      isServerless ||
      process.env.NODE_ENV === 'test' ||
      process.env.TELEGRAM_ASSISTANT_AUTOSTART === 'false' ||
      !isTelegramDbConfigured()
    ) {
      return { running: false };
    }

    let configToUse = this.activeConfig;
    let shouldAutoEnable = !this.explicitlyDisabled;

    if (this.cloudStore.isConfigured()) {
      try {
        const pulled = await this.cloudStore.pullSnapshot();
        if (pulled.snapshot) {
          this.hydrateCloudSnapshot(pulled.snapshot);
          const wingSec = pulled.snapshot.sections.telegramWingman;
          if (wingSec) {
            configToUse = sanitizeTelegramWingmanConfig(wingSec.config);
            if (wingSec.updatedAt > 0 && !configToUse.enabled) {
              shouldAutoEnable = false;
              this.explicitlyDisabled = true;
            }
          }
        }
      } catch {
        // Non-fatal: still start listener with active config when not explicitly disabled
      }
    }

    if (!shouldAutoEnable && !configToUse.enabled) {
      return { running: false };
    }

    return this.startNodeDaemon({
      ...configToUse,
      enabled: true,
    });
  }

  public async startNodeDaemon(configInput?: TelegramWingmanConfig): Promise<{ running: boolean }> {
    const isServerless =
      process.env.VERCEL === '1' || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined;
    if (isServerless) {
      return { running: false };
    }
    if (configInput) {
      this.setConfig(configInput);
    }
    if (!this.activeConfig.enabled) {
      await this.stopNodeDaemon();
      return { running: false };
    }
    if (this.daemonClient?.connected || this.daemonStarting) {
      return { running: Boolean(this.daemonClient?.connected) };
    }
    const creds = getTelegramDbCredentials();
    if (!creds) {
      return { running: false };
    }

    this.daemonStarting = true;
    try {
      const client = this.createFreshClient();
      await withTimeout(client.connect(), CONNECT_TIMEOUT_MS, 'Daemon connect');
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.destroy().catch(() => {});
        return { running: false };
      }
      const rawMe = await client.getMe().catch(() => null);
      const me = rawMe instanceof Api.User ? rawMe : null;
      this.daemonSelfId = me?.id ? me.id.toString() : '';
      this.daemonSelfUsername = me?.username || null;

      client.addEventHandler(
        (event: NewMessageEvent) => {
          const msg = event.message;
          if (!(msg instanceof Api.Message)) return;
          const rawText = typeof msg.message === 'string' ? msg.message : '';
          if (rawText.trim().startsWith('#MIRUO_DB_V1')) return;
          const parsed = parseMiruoTelegramCue(rawText);
          if (!parsed.triggered) return;

          void this.enqueueOp(async () => {
            if (!this.activeConfig.enabled || !this.daemonClient?.connected) return;
            let chatMeta: {
              peerId: string;
              title: string;
              username: string | null;
              kind: 'private' | 'group' | 'channel';
            } | null = null;
            try {
              const chat = await msg.getChat();
              const meta = getEntityKindAndMeta(chat);
              if (meta) chatMeta = meta;
            } catch {
              chatMeta = null;
            }
            if (!chatMeta && msg.peerId) {
              try {
                const pid = utils.getPeerId(msg.peerId);
                const resolved = await this.resolvePeerEntity(this.daemonClient, pid);
                chatMeta = resolved.meta;
              } catch {
                chatMeta = null;
              }
            }
            if (!chatMeta) return;

            await this.processCueMessageWithClient({
              client: this.daemonClient,
              self: me,
              peerId: chatMeta.peerId,
              peerUsername: chatMeta.username,
              chatKind: chatMeta.kind,
              peerTitle: chatMeta.title,
              cueMessage: msg,
              config: this.activeConfig,
            });
          }).catch(() => {});
        },
        new NewMessage({}),
      );

      this.daemonClient = client;
      this.daemonTimer = setInterval(() => {
        if (!this.activeConfig.enabled) return;
        void this.pollAndProcessCues(this.activeConfig).catch(() => {});
      }, 25_000);
      if (typeof this.daemonTimer.unref === 'function') {
        this.daemonTimer.unref();
      }
      return { running: true };
    } finally {
      this.daemonStarting = false;
    }
  }

  public async stopNodeDaemon(): Promise<void> {
    if (this.daemonTimer) {
      clearInterval(this.daemonTimer);
      this.daemonTimer = null;
    }
    const client = this.daemonClient;
    this.daemonClient = null;
    this.daemonSelfId = '';
    this.daemonSelfUsername = null;
    if (client) {
      await client.destroy().catch(() => {});
    }
  }
}

export const globalTelegramWingman = new TelegramWingmanService();
