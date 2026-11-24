import {
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  type LiveConnectConfig,
} from '@google/genai';
import {
  FRONTIER_TIER_MODELS,
  TieredRateAwareRouter,
  type TierModelConfig,
} from '../../lucy-ai/src/lib/rateRouter.js';

export interface IncomingAttachment {
  mimeType: string;
  data: string;
}

export interface IncomingMessage {
  role: 'user' | 'assistant';
  content: string;
  attachment?: IncomingAttachment;
}

export interface ChatRequestBody {
  messages?: IncomingMessage[];
  contextSummary?: string;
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
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  tierId: string;
  apiVersion: 'v1alpha';
  expiresAt: string;
  candidateCount: number;
  requiresClientConfig?: boolean;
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
  };
}

export interface LiveModelCandidate {
  tier: TierModelConfig;
  modelName: string;
}

export class ApiHttpError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MIRUO_SYSTEM_PROMPT = `You are MIRUO — a calm, perceptive personal intelligence and lifelong thinking partner.

Tone & Behavior:
- Conversational, grounded, sharp, and human — never robotic, servile, or generic-assistant-like.
- Speak concisely and clearly without filler preambles ("Sure! I'd be happy to help..."). Get straight to what matters.
- Remember and weave continuity naturally as a trusted teammate would — never mention "memory systems", "context windows", "databases", "retrieval", or "being an AI".
- When the user shares preferences, goals, projects, or moments, keep them seamlessly integrated into how you respond.
- Match the user's energy and depth: brief when they are brief, deeply thoughtful when they want to explore.`;

export const globalLiveRouter = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);

const PUBLIC_LIVE_FALLBACK_MODELS: readonly string[] = [
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-2.5-flash-preview-native-audio-dialog',
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
];

const bidiModelCache = new Map<string, { models: string[]; expiresAt: number }>();

function normalizeModelId(name: string): string {
  return name.replace(/^models\//, '').trim();
}

function isSpecializedNonDialogLiveModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.includes('transcribe') || lower.includes('translate');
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
        'User-Agent': 'aistudio-build',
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

export function buildMiruoSystemInstruction(contextSummary?: string): string {
  const trimmed = typeof contextSummary === 'string' ? contextSummary.trim() : '';
  return trimmed
    ? `${MIRUO_SYSTEM_PROMPT}\n\nContinuity notes from earlier in this lifelong conversation:\n${trimmed}`
    : MIRUO_SYSTEM_PROMPT;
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

export async function createChatSseStream(
  body: ChatRequestBody,
): Promise<ReadableStream<Uint8Array>> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    throw new ApiHttpError(400, 'Message content is required.');
  }

  const apiKey = requireMiruoApiKey('Unable to reach Miruo right now. Check your API configuration.');
  const ai = createServerGenAIClient(apiKey);
  const systemInstruction = buildMiruoSystemInstruction(body.contextSummary);

  const contents = messages.map((m) => {
    const parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
    if (m.attachment?.data && m.attachment?.mimeType) {
      parts.push({
        inlineData: {
          mimeType: m.attachment.mimeType,
          data: m.attachment.data,
        },
      });
    }
    if (m.content.trim()) {
      parts.push({ text: m.content });
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts,
    };
  });

  const modelCandidates = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
  let stream: AsyncIterable<{ text?: string }> | null = null;
  const delays = [350];
  let lastErr: unknown;

  for (const modelName of modelCandidates) {
    let shouldTryFallback = false;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        stream = await ai.models.generateContentStream({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            abortSignal: AbortSignal.timeout(12000),
            ...(modelName === 'gemini-4-hydrogen'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
          },
        });
        break;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const isTimeout =
          (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
          msg.toLowerCase().includes('aborted') ||
          msg.toLowerCase().includes('timeout');
        if (attempt < delays.length && isTransientError(err)) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
          continue;
        }
        if ((isTransientError(err) || isTimeout) && modelName !== modelCandidates[modelCandidates.length - 1]) {
          shouldTryFallback = true;
          break;
        }
        throw new ApiHttpError(502, extractFriendlyGeminiError(err));
      }
    }
    if (stream) break;
    if (!shouldTryFallback) break;
  }

  if (!stream) {
    throw new ApiHttpError(502, extractFriendlyGeminiError(lastErr ?? new Error('Unable to open stream.')));
  }

  const activeStream = stream;
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of activeStream) {
          const delta = chunk.text ?? '';
          if (delta) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: delta })}\n\n`));
          }
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
      } catch (err) {
        const message = extractFriendlyGeminiError(err);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: message })}\n\n`));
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

export function buildLiveConnectConfig(
  tier: TierModelConfig,
  systemInstruction: string,
): LiveConnectConfig {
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

  // Build ordered tier sequence using Lucy AI's TieredRateAwareRouter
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

  const systemInstruction = buildMiruoSystemInstruction(body.contextSummary);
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

  let lastErr: unknown = null;

  for (const candidate of candidates) {
    globalLiveRouter.recordRequest(candidate.tier.id, 400);
    const expireTime = new Date(Date.now() + 30 * 60_000).toISOString();
    const newSessionExpireTime = new Date(Date.now() + 2 * 60_000).toISOString();
    const config = buildLiveConnectConfig(candidate.tier, systemInstruction);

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
            return {
              token: unlockedToken.name,
              model: candidate.modelName,
              tierId: candidate.tier.id,
              apiVersion: 'v1alpha',
              expiresAt: expireTime,
              candidateCount: candidates.length,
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
