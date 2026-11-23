import type http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  GoogleGenAI,
  InteractionStatus,
  LiveConnectConfig,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
} from '@google/genai';
import {
  estimateAudioChunkTokens,
  estimateTextTokens,
  FRONTIER_TIER_MODELS,
  TieredRateAwareRouter,
  TierModelConfig,
} from '../../lucy-ai/src/lib/rateRouter.ts';

interface StartSessionPayload {
  type: 'start';
  cycleStep?: number;
  contextSummary?: string;
}

interface CycleModelPayload {
  type: 'cycle_model';
  cycleStep?: number;
}

interface AudioPayload {
  type: 'audio';
  data: string;
}

interface TextPayload {
  type: 'text';
  text: string;
}

interface StopPayload {
  type: 'stop';
}

type ClientWsMessage =
  | StartSessionPayload
  | CycleModelPayload
  | AudioPayload
  | TextPayload
  | StopPayload;

const globalRouter = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);

function createLiveGenAIClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('Miruo live voice service is not configured yet.');
  }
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

function buildLiveConfig(tier: TierModelConfig, systemInstruction: string): LiveConnectConfig {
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

function sendSafe(ws: WebSocket, data: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

export function attachLiveWebSocketServer(
  server: http.Server,
  baseSystemInstruction: string,
): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/live' });

  wss.on('connection', (clientWs) => {
    let liveSession: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    let activeTier: TierModelConfig | null = null;
    let sessionPromise: Promise<void> | null = null;
    let sessionGeneration = 0;
    let isClosing = false;
    let awaitingTurnResponse = false;
    let receivedTurnOutput = false;
    let lastPendingText: string | null = null;
    let failoverInProgress = false;
    let sessionSystemInstruction = baseSystemInstruction;

    const closeUpstream = () => {
      sessionGeneration += 1;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore teardown errors
        }
        liveSession = null;
      }
    };

    const dispatchTextToSession = (
      session: Awaited<ReturnType<GoogleGenAI['live']['connect']>>,
      text: string,
    ) => {
      try {
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        });
      } catch {
        session.sendRealtimeInput({ text });
      }
    };

    const connectWithFailover = async (
      estimatedTokens: number,
      excludeIds: Set<string> = new Set(),
      replayText: string | null = null,
      preferredTier: TierModelConfig | null = null,
    ): Promise<void> => {
      const ai = createLiveGenAIClient();
      let lastError: unknown = null;

      for (let attempt = 0; attempt < FRONTIER_TIER_MODELS.length; attempt++) {
        const tier =
          attempt === 0 && preferredTier && !excludeIds.has(preferredTier.id)
            ? preferredTier
            : globalRouter.selectModel({
                estimatedTokens,
                excludeIds,
              });
        excludeIds.add(tier.id);
        globalRouter.recordRequest(tier.id, estimatedTokens);

        const tryConnect = async (apiModelName: string) => {
          const config = buildLiveConfig(tier, sessionSystemInstruction);
          const myGeneration = ++sessionGeneration;
          const connectedSession = await ai.live.connect({
            model: apiModelName,
            config,
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosing || myGeneration !== sessionGeneration) return;
                const content = message.serverContent;
                if (!content) return;

                if (content.interrupted) {
                  sendSafe(clientWs, { type: 'interrupted' });
                }

                if (content.interimInputTranscription?.text) {
                  sendSafe(clientWs, {
                    type: 'interim_input_transcript',
                    text: content.interimInputTranscription.text,
                  });
                }

                if (content.inputTranscription?.text) {
                  globalRouter.recordTokens(
                    tier.id,
                    estimateTextTokens(content.inputTranscription.text),
                  );
                  sendSafe(clientWs, {
                    type: 'input_transcript',
                    text: content.inputTranscription.text,
                  });
                }

                if (content.outputTranscription?.text) {
                  receivedTurnOutput = true;
                  globalRouter.recordTokens(
                    tier.id,
                    estimateTextTokens(content.outputTranscription.text),
                  );
                  sendSafe(clientWs, {
                    type: 'output_transcript',
                    text: content.outputTranscription.text,
                  });
                }

                for (const part of content.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    receivedTurnOutput = true;
                    globalRouter.recordTokens(
                      tier.id,
                      estimateAudioChunkTokens(part.inlineData.data.length),
                    );
                    sendSafe(clientWs, {
                      type: 'audio',
                      data: part.inlineData.data,
                    });
                  }
                  if (part.text) {
                    receivedTurnOutput = true;
                    globalRouter.recordTokens(tier.id, estimateTextTokens(part.text));
                    sendSafe(clientWs, {
                      type: 'output_text',
                      text: part.text,
                    });
                  }
                }

                if (content.interactionStatus) {
                  sendSafe(clientWs, {
                    type: 'interaction_status',
                    status:
                      content.interactionStatus === InteractionStatus.IN_PROGRESS
                        ? 'in_progress'
                        : 'idle',
                  });
                }

                if (content.turnComplete) {
                  awaitingTurnResponse = false;
                  lastPendingText = null;
                  sendSafe(clientWs, { type: 'turn_complete' });
                }
              },
              onerror: async () => {
                if (isClosing || failoverInProgress || myGeneration !== sessionGeneration) return;
                globalRouter.markErrorCooldown(tier.id);
                if (awaitingTurnResponse && !receivedTurnOutput && !failoverInProgress) {
                  failoverInProgress = true;
                  closeUpstream();
                  try {
                    await connectWithFailover(
                      estimatedTokens,
                      new Set([tier.id]),
                      lastPendingText,
                    );
                  } catch {
                    sendSafe(clientWs, {
                      type: 'error',
                      message: 'Miruo could not complete that response. Please try again.',
                    });
                  } finally {
                    failoverInProgress = false;
                  }
                } else {
                  sendSafe(clientWs, {
                    type: 'error',
                    message: 'Miruo voice connection was interrupted. Please try again.',
                  });
                }
              },
              onclose: async () => {
                if (isClosing || failoverInProgress || myGeneration !== sessionGeneration) return;
                if (awaitingTurnResponse && !receivedTurnOutput) {
                  failoverInProgress = true;
                  globalRouter.markErrorCooldown(tier.id);
                  liveSession = null;
                  try {
                    await connectWithFailover(
                      estimatedTokens,
                      new Set([tier.id]),
                      lastPendingText,
                    );
                    return;
                  } catch {
                    // Fall through to closed notice
                  } finally {
                    failoverInProgress = false;
                  }
                }
                sendSafe(clientWs, { type: 'closed' });
              },
            },
          });
          return connectedSession;
        };

        try {
          let session: Awaited<ReturnType<GoogleGenAI['live']['connect']>>;
          try {
            session = await tryConnect(tier.apiModel);
          } catch (primaryErr) {
            if (tier.fallbackApiModel) {
              session = await tryConnect(tier.fallbackApiModel);
            } else {
              throw primaryErr;
            }
          }
          liveSession = session;
          activeTier = tier;
          if (replayText) {
            dispatchTextToSession(session, replayText);
          }
          return;
        } catch (err) {
          lastError = err;
          globalRouter.markErrorCooldown(tier.id);
        }
      }

      throw lastError instanceof Error
        ? lastError
        : new Error('Miruo live voice is temporarily unavailable. Please try again.');
    };

    const ensureCapacityForTurn = async (estimatedTokens: number) => {
      if (!activeTier || !liveSession) {
        await connectWithFailover(estimatedTokens);
        return;
      }
      if (!globalRouter.canServe(activeTier, estimatedTokens)) {
        const currentId = activeTier.id;
        isClosing = true;
        closeUpstream();
        isClosing = false;
        await connectWithFailover(estimatedTokens, new Set([currentId]));
      }
    };

    clientWs.on('message', async (raw) => {
      let msg: ClientWsMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientWsMessage;
      } catch {
        sendSafe(clientWs, { type: 'error', message: 'Invalid message format.' });
        return;
      }

      if (msg.type === 'start') {
        isClosing = true;
        closeUpstream();
        isClosing = false;
        awaitingTurnResponse = false;
        receivedTurnOutput = false;
        lastPendingText = null;

        sessionSystemInstruction =
          typeof msg.contextSummary === 'string' && msg.contextSummary.trim()
            ? `${baseSystemInstruction}\n\nContinuity notes from earlier in this lifelong conversation:\n${msg.contextSummary.trim()}`
            : baseSystemInstruction;

        const cycleStep = typeof msg.cycleStep === 'number' ? msg.cycleStep : 0;
        const preferred = globalRouter.getTierByStep(cycleStep, {
          estimatedTokens: 400,
        });

        const startOp = (async () => {
          await connectWithFailover(400, new Set(), null, preferred);
          sendSafe(clientWs, { type: 'ready' });
        })();
        sessionPromise = startOp;
        try {
          await startOp;
        } catch {
          sendSafe(clientWs, {
            type: 'error',
            message: 'Miruo live voice could not connect right now. Please try again in a moment.',
          });
        }
        return;
      }

      if (msg.type === 'cycle_model') {
        if (sessionPromise) {
          await sessionPromise.catch(() => {});
        }
        const currentId = activeTier?.id ?? null;
        const nextTier = globalRouter.selectNextTier(currentId, {
          estimatedTokens: 400,
        });
        const excludeIds = currentId ? new Set([currentId]) : new Set<string>();

        isClosing = true;
        closeUpstream();
        isClosing = false;
        awaitingTurnResponse = false;
        receivedTurnOutput = false;
        lastPendingText = null;

        const switchOp = connectWithFailover(400, excludeIds, null, nextTier).catch(() => {
          // Silent failover under the hood
        });
        sessionPromise = switchOp;
        await switchOp;
        return;
      }

      if (msg.type === 'audio') {
        if (sessionPromise) {
          await sessionPromise.catch(() => {});
        }
        const tokens = estimateAudioChunkTokens(msg.data.length);
        try {
          await ensureCapacityForTurn(tokens);
          if (!liveSession || !activeTier) return;
          globalRouter.recordTokens(activeTier.id, tokens);
          liveSession.sendRealtimeInput({
            audio: {
              data: msg.data,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } catch {
          sendSafe(clientWs, {
            type: 'error',
            message: 'Unable to stream audio right now. Please try again.',
          });
        }
        return;
      }

      if (msg.type === 'text') {
        if (sessionPromise) {
          await sessionPromise.catch(() => {});
        }
        const tokens = estimateTextTokens(msg.text);
        awaitingTurnResponse = true;
        receivedTurnOutput = false;
        lastPendingText = msg.text;

        try {
          await ensureCapacityForTurn(tokens);
          if (!liveSession || !activeTier) {
            throw new Error('No active session');
          }
          globalRouter.recordRequest(activeTier.id, tokens);
          dispatchTextToSession(liveSession, msg.text);
        } catch {
          if (activeTier) {
            globalRouter.markErrorCooldown(activeTier.id);
          }
          try {
            const exclude = activeTier ? new Set([activeTier.id]) : new Set<string>();
            isClosing = true;
            closeUpstream();
            isClosing = false;
            await connectWithFailover(tokens, exclude, msg.text);
          } catch {
            awaitingTurnResponse = false;
            sendSafe(clientWs, {
              type: 'error',
              message: 'Miruo could not respond right now. Please try again.',
            });
          }
        }
        return;
      }

      if (msg.type === 'stop') {
        isClosing = true;
        awaitingTurnResponse = false;
        closeUpstream();
        isClosing = false;
        sendSafe(clientWs, { type: 'closed' });
      }
    });

    clientWs.on('close', () => {
      isClosing = true;
      closeUpstream();
    });
  });

  return wss;
}
