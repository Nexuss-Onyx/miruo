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
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  tierId: string;
  apiVersion: 'v1alpha';
  expiresAt: string;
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

const globalLiveRouter = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);

function requireApiKey(unavailableMessage: string): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new ApiHttpError(503, unavailableMessage);
  }
  return apiKey;
}

function createServerGenAIClient(apiKey: string, apiVersion?: 'v1beta' | 'v1alpha'): GoogleGenAI {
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

  const apiKey = requireApiKey('Unable to reach Miruo right now. Check your API configuration.');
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

  const apiKey = requireApiKey('Unable to transcribe audio right now. Check your API configuration.');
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

function buildLiveConnectConfig(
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

export async function createMiruoLiveToken(
  body: LiveTokenRequestBody = {},
): Promise<LiveTokenResponse> {
  const apiKey = requireApiKey('Miruo live voice service is not configured yet.');
  const ai = createServerGenAIClient(apiKey, 'v1alpha');

  const systemInstruction = buildMiruoSystemInstruction(body.contextSummary);
  const excludeIds = new Set<string>(
    Array.isArray(body.excludeIds)
      ? body.excludeIds.filter((id): id is string => typeof id === 'string')
      : [],
  );
  const cycleStep = typeof body.cycleStep === 'number' ? body.cycleStep : 0;

  let lastErr: unknown = null;

  for (let attempt = 0; attempt < FRONTIER_TIER_MODELS.length; attempt++) {
    const tier =
      attempt === 0 && cycleStep > 0
        ? globalLiveRouter.getTierByStep(cycleStep, {
            estimatedTokens: 400,
            excludeIds,
          })
        : globalLiveRouter.selectModel({
            estimatedTokens: 400,
            excludeIds,
          });

    excludeIds.add(tier.id);
    globalLiveRouter.recordRequest(tier.id, 400);

    const candidates = tier.fallbackApiModel
      ? [tier.apiModel, tier.fallbackApiModel]
      : [tier.apiModel];

    for (const modelName of candidates) {
      try {
        const expireTime = new Date(Date.now() + 30 * 60_000).toISOString();
        const newSessionExpireTime = new Date(Date.now() + 2 * 60_000).toISOString();
        const config = buildLiveConnectConfig(tier, systemInstruction);

        const authToken = await ai.authTokens.create({
          config: {
            uses: 2,
            expireTime,
            newSessionExpireTime,
            liveConnectConstraints: {
              model: modelName,
              config,
            },
          },
        });

        if (!authToken.name) {
          throw new Error('Empty auth token returned.');
        }

        return {
          token: authToken.name,
          model: modelName,
          tierId: tier.id,
          apiVersion: 'v1alpha',
          expiresAt: expireTime,
        };
      } catch (err) {
        lastErr = err;
      }
    }

    globalLiveRouter.markErrorCooldown(tier.id);
  }

  throw new ApiHttpError(
    502,
    extractFriendlyGeminiError(lastErr ?? new Error('Miruo live voice is temporarily unavailable.')),
  );
}
