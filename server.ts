import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  GoogleGenAI,
  InteractionStatus,
  type LiveServerMessage,
} from '@google/genai';
import {
  ApiHttpError,
  applyMiruoPueCorrection,
  buildLiveConnectConfig,
  buildOrderedLiveModelCandidates,
  createChatSseStream,
  createMiruoLiveToken,
  createServerGenAIClient,
  discoverBidiLiveModels,
  extractFriendlyGeminiError,
  globalLiveRouter,
  loadMiruoPersonaPrompt,
  requireMiruoApiKey,
  syncMiruoMemory,
  transcribeMiruoAudio,
  type ChatRequestBody,
  type LiveTokenRequestBody,
  type MemorySyncRequestBody,
  type PueCorrectionRequestBody,
  type TranscribeRequestBody,
} from './src/server/miruoApi.js';
import {
  buildOAuthCallbackHtml,
  checkConnectorStatus,
  disconnectConnector,
  initiateConnectorAuth,
  isComposioConfigured,
  listComposioCategories,
  listComposioToolkits,
  normalizeToolkitSlug,
  normalizeToolkitSlugs,
  normalizeUserId,
  resolveCallbackOrigin,
} from './src/server/composioServer.js';
import {
  prepareServerTurnContext,
  runServerMemorySync,
} from './src/memory/serverMemory.js';
import type { MemoryStoreSnapshot } from './src/memory/store.js';
import type { PueRepositorySnapshot } from './src/pue/transport.js';
import {
  estimateAudioChunkTokens,
  estimateTextTokens,
  FRONTIER_TIER_MODELS,
  type TierModelConfig,
} from './lucy-ai/src/lib/rateRouter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction =
  process.env.NODE_ENV === 'production' ||
  (fs.existsSync(path.resolve(__dirname, 'dist/index.html')) && process.env.NODE_ENV !== 'development');

interface StartSessionPayload {
  type: 'start';
  cycleStep?: number;
  contextSummary?: string;
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
}

interface CycleModelPayload {
  type: 'cycle_model';
  cycleStep?: number;
  contextSummary?: string;
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
}

interface AudioPayload {
  type: 'audio';
  data: string;
}

interface TextPayload {
  type: 'text';
  text: string;
  contextSummary?: string;
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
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

function sendSafe(ws: WebSocket, data: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, liveWs: true });
  });

  app.post('/api/chat', async (req, res) => {
    try {
      const stream = await createChatSseStream((req.body || {}) as ChatRequestBody);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message = err instanceof Error ? err.message : 'Unable to reach Miruo right now.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/transcribe', async (req, res) => {
    try {
      const result = await transcribeMiruoAudio((req.body || {}) as TranscribeRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message = err instanceof Error ? err.message : 'Unable to transcribe audio.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/live-token', async (req, res) => {
    try {
      const result = await createMiruoLiveToken((req.body || {}) as LiveTokenRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message =
          err instanceof Error ? err.message : 'Miruo live voice service is temporarily unavailable.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/memory-sync', async (req, res) => {
    try {
      const result = await syncMiruoMemory((req.body || {}) as MemorySyncRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message = err instanceof Error ? err.message : 'Unable to sync background memory.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/pue-correction', async (req, res) => {
    try {
      const result = await applyMiruoPueCorrection((req.body || {}) as PueCorrectionRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to apply understanding correction.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.get('/api/composio/categories', async (_req, res) => {
    if (!isComposioConfigured()) {
      res.json({ configured: false, categories: [] });
      return;
    }
    try {
      const categories = await listComposioCategories();
      res.json({ configured: true, categories });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load categories.';
      res.status(502).json({ configured: true, categories: [], error: message });
    }
  });

  app.get('/api/composio/toolkits', async (req, res) => {
    if (!isComposioConfigured()) {
      res.json({
        configured: false,
        pinnedItems: [],
        items: [],
        cursor: null,
        totalPages: 1,
      });
      return;
    }
    const userId = normalizeUserId(req.query.userId);
    if (!userId) {
      res.status(400).json({ error: 'Invalid userId.' });
      return;
    }
    try {
      const search = typeof req.query.search === 'string' ? req.query.search : undefined;
      const category = typeof req.query.category === 'string' ? req.query.category : undefined;
      const connectedOnly = req.query.connectedOnly === 'true';
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const rawLimit =
        typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 20;
      const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
      const origin = resolveCallbackOrigin(req.query.clientOrigin);
      const recentSlugs =
        typeof req.query.recent === 'string' && req.query.recent.trim()
          ? normalizeToolkitSlugs(req.query.recent.split(','))
          : [];

      const data = await listComposioToolkits({
        userId,
        origin,
        search,
        category,
        connectedOnly,
        cursor,
        limit,
        recentSlugs,
      });
      res.json({
        configured: true,
        ...data,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load Composio connectors.';
      res.status(502).json({
        configured: true,
        pinnedItems: [],
        items: [],
        cursor: null,
        totalPages: 1,
        error: message,
      });
    }
  });

  app.post('/api/composio/connect', async (req, res) => {
    if (!isComposioConfigured()) {
      res.status(503).json({
        error: 'Composio API key is not configured. Add COMPOSIO_API_KEY in Settings > Secrets.',
      });
      return;
    }
    const body = (req.body ?? {}) as {
      userId?: unknown;
      toolkitSlug?: unknown;
      clientOrigin?: unknown;
    };
    const userId = normalizeUserId(body.userId);
    const toolkitSlug = normalizeToolkitSlug(body.toolkitSlug);
    if (!userId || !toolkitSlug) {
      res.status(400).json({ error: 'Valid userId and toolkitSlug are required.' });
      return;
    }
    try {
      const origin = resolveCallbackOrigin(body.clientOrigin);
      const result = await initiateConnectorAuth({ userId, toolkitSlug, origin });
      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to start connector authorization.';
      res.status(502).json({ error: message });
    }
  });

  app.get(['/api/composio/callback', '/api/composio/callback/'], (req, res) => {
    const toolkit = typeof req.query.toolkit === 'string' ? req.query.toolkit : '';
    const error = typeof req.query.error === 'string' ? req.query.error : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const ok = !error && status.toLowerCase() !== 'failed';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildOAuthCallbackHtml({ toolkit, ok, error }));
  });

  app.get('/api/composio/status', async (req, res) => {
    if (!isComposioConfigured()) {
      res.json({ configured: false, isConnected: false });
      return;
    }
    const userId = normalizeUserId(req.query.userId);
    const toolkitSlug = normalizeToolkitSlug(req.query.toolkitSlug);
    if (!userId || !toolkitSlug) {
      res.status(400).json({ error: 'Valid userId and toolkitSlug are required.' });
      return;
    }
    try {
      const origin = resolveCallbackOrigin(req.query.clientOrigin);
      const status = await checkConnectorStatus({ userId, origin, toolkitSlug });
      res.json({ configured: true, ...status });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to check connector status.';
      res.status(502).json({ configured: true, isConnected: false, error: message });
    }
  });

  app.delete('/api/composio/connections/:connectionId', async (req, res) => {
    if (!isComposioConfigured()) {
      res.status(503).json({ error: 'Composio API key is not configured.' });
      return;
    }
    const connectionId =
      typeof req.params.connectionId === 'string' ? req.params.connectionId.trim() : '';
    if (!/^[a-zA-Z0-9_-]{4,120}$/.test(connectionId)) {
      res.status(400).json({ error: 'Invalid connectionId.' });
      return;
    }
    const userId = normalizeUserId(
      req.query.userId ?? (req.body as { userId?: unknown } | undefined)?.userId,
    );
    if (!userId) {
      res.status(400).json({ error: 'Invalid userId.' });
      return;
    }
    try {
      const deleted = await disconnectConnector({ userId, connectionId });
      if (!deleted) {
        res.status(404).json({ error: 'Connected account not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to disconnect app.';
      res.status(502).json({ error: message });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/live')) {
        return next();
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/live' });

  wss.on('connection', (clientWs) => {
    let liveSession: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    let activeTier: TierModelConfig | null = null;
    let sessionPromise: Promise<void> | null = null;
    let sessionGeneration = 0;
    let isClosing = false;
    let awaitingTurnResponse = false;
    let receivedTurnOutput = false;
    let receivedAnyMessage = false;
    let lastPendingText: string | null = null;
    let lastContextSummary = '';
    let lastSessionId = 'default_stream';
    let lastMemorySnapshot: MemoryStoreSnapshot | undefined;
    let lastPueSnapshot: PueRepositorySnapshot | undefined;
    let turnInputTranscript = '';
    let turnOutputTranscript = '';
    let turnSeq = 0;
    let failoverInProgress = false;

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

    const scheduleLiveTurnMemorySync = (userText: string, assistantText: string) => {
      const cleanUser = userText.trim();
      const cleanAssistant = assistantText.trim();
      if (!cleanUser && !cleanAssistant) return;

      turnSeq += 1;
      const nowIso = new Date().toISOString();
      const turns = [
        ...(cleanUser
          ? [
              {
                id: `live_u_${Date.now()}_${turnSeq}`,
                role: 'user' as const,
                content: cleanUser,
                occurredAt: nowIso,
                channel: 'live' as const,
              },
            ]
          : []),
        ...(cleanAssistant
          ? [
              {
                id: `live_a_${Date.now()}_${turnSeq}`,
                role: 'assistant' as const,
                content: cleanAssistant,
                occurredAt: nowIso,
                channel: 'live' as const,
              },
            ]
          : []),
      ];

      void runServerMemorySync({
        sessionId: lastSessionId,
        turns,
        memorySnapshot: lastMemorySnapshot,
        pueSnapshot: lastPueSnapshot,
        queued: true,
        nowIso,
      })
        .then((synced) => {
          lastMemorySnapshot = synced.memorySnapshot;
          lastPueSnapshot = synced.pueSnapshot;
          sendSafe(clientWs, {
            type: 'memory_sync',
            memorySnapshot: synced.memorySnapshot,
            pueSnapshot: synced.pueSnapshot,
            pueProfileDeleted: synced.pueProfileDeleted,
          });
        })
        .catch(() => {
          // Non-blocking: live voice flow never fails on background cognition
        });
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
      cycleStep = 0,
      contextSummary = lastContextSummary,
    ): Promise<void> => {
      const apiKey = requireMiruoApiKey('Miruo live voice service is not configured yet.');
      const ai = createServerGenAIClient(apiKey, 'v1beta');
      const prepared = await prepareServerTurnContext({
        sessionId: lastSessionId,
        channelMode: 'live',
        baseSystemInstruction: loadMiruoPersonaPrompt(),
        contextSummary,
        memorySnapshot: lastMemorySnapshot,
        pueSnapshot: lastPueSnapshot,
        ...(replayText ? { queryText: replayText } : {}),
      });
      lastSessionId = prepared.sessionId;
      lastMemorySnapshot = prepared.snapshot;
      lastPueSnapshot = prepared.pueSnapshot;
      const systemInstruction = prepared.packed.systemInstruction;
      const discoveredBidiModels = await discoverBidiLiveModels(apiKey);
      const candidates = buildOrderedLiveModelCandidates({
        router: globalLiveRouter,
        tiers: FRONTIER_TIER_MODELS,
        discoveredBidiModels,
        excludeIds,
        cycleStep,
      });

      let lastError: unknown = null;

      for (const candidate of candidates) {
        const tier = candidate.tier;
        globalLiveRouter.recordRequest(tier.id, estimatedTokens);

        try {
          const config = buildLiveConnectConfig(tier, systemInstruction);
          const myGeneration = ++sessionGeneration;
          receivedAnyMessage = false;

          const connectedSession = await ai.live.connect({
            model: candidate.modelName,
            config,
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosing || myGeneration !== sessionGeneration) return;
                receivedAnyMessage = true;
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
                  turnInputTranscript = `${turnInputTranscript} ${content.inputTranscription.text}`.trim();
                  globalLiveRouter.recordTokens(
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
                  turnOutputTranscript = `${turnOutputTranscript}${content.outputTranscription.text}`.trimStart();
                  globalLiveRouter.recordTokens(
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
                    globalLiveRouter.recordTokens(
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
                    turnOutputTranscript = `${turnOutputTranscript}${part.text}`.trimStart();
                    globalLiveRouter.recordTokens(tier.id, estimateTextTokens(part.text));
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
                  const completedUser = turnInputTranscript || lastPendingText || '';
                  const completedAssistant = turnOutputTranscript;
                  turnInputTranscript = '';
                  turnOutputTranscript = '';
                  lastPendingText = null;
                  scheduleLiveTurnMemorySync(completedUser, completedAssistant);
                  sendSafe(clientWs, { type: 'turn_complete' });
                }
              },
              onerror: async (errEvent) => {
                if (isClosing || failoverInProgress || myGeneration !== sessionGeneration) return;
                globalLiveRouter.markErrorCooldown(tier.id);
                if (
                  (!receivedAnyMessage || (awaitingTurnResponse && !receivedTurnOutput)) &&
                  !failoverInProgress
                ) {
                  failoverInProgress = true;
                  closeUpstream();
                  try {
                    await connectWithFailover(
                      estimatedTokens,
                      new Set([tier.id]),
                      lastPendingText,
                      0,
                      lastContextSummary,
                    );
                  } catch (failErr) {
                    sendSafe(clientWs, {
                      type: 'error',
                      message: extractFriendlyGeminiError(
                        failErr ?? errEvent?.message ?? 'Miruo could not complete that response.',
                      ),
                    });
                  } finally {
                    failoverInProgress = false;
                  }
                } else {
                  sendSafe(clientWs, {
                    type: 'error',
                    message:
                      errEvent?.message || 'Miruo live voice connection was interrupted. Please try again.',
                  });
                }
              },
              onclose: async (closeEvent) => {
                if (isClosing || failoverInProgress || myGeneration !== sessionGeneration) return;
                const abnormalClose = Boolean(
                  closeEvent && closeEvent.code !== 1000 && closeEvent.code !== 1001,
                );
                if (
                  (abnormalClose && !receivedAnyMessage) ||
                  (awaitingTurnResponse && !receivedTurnOutput)
                ) {
                  failoverInProgress = true;
                  globalLiveRouter.markErrorCooldown(tier.id);
                  liveSession = null;
                  try {
                    await connectWithFailover(
                      estimatedTokens,
                      new Set([tier.id]),
                      lastPendingText,
                      0,
                      lastContextSummary,
                    );
                    return;
                  } catch {
                    // Fall through to closed notice
                  } finally {
                    failoverInProgress = false;
                  }
                }
                sendSafe(clientWs, {
                  type: 'closed',
                  ...(abnormalClose && closeEvent?.reason ? { reason: closeEvent.reason } : {}),
                });
              },
            },
          });

          liveSession = connectedSession;
          activeTier = tier;
          if (replayText) {
            dispatchTextToSession(connectedSession, replayText);
          }
          return;
        } catch (err) {
          lastError = err;
          globalLiveRouter.markErrorCooldown(tier.id);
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
      if (!globalLiveRouter.canServe(activeTier, estimatedTokens)) {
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
        turnInputTranscript = '';
        turnOutputTranscript = '';
        lastContextSummary = typeof msg.contextSummary === 'string' ? msg.contextSummary : '';
        if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
          lastSessionId = msg.sessionId.trim();
        }
        if (msg.memorySnapshot && msg.memorySnapshot.schemaVersion === 2) {
          lastMemorySnapshot = msg.memorySnapshot;
        }
        if (msg.pueSnapshot && msg.pueSnapshot.schemaVersion === 1) {
          lastPueSnapshot = msg.pueSnapshot;
        }

        const cycleStep = typeof msg.cycleStep === 'number' ? msg.cycleStep : 0;

        const startOp = (async () => {
          await connectWithFailover(400, new Set(), null, cycleStep, lastContextSummary);
          sendSafe(clientWs, { type: 'ready' });
        })();
        sessionPromise = startOp;
        try {
          await startOp;
        } catch (err) {
          sendSafe(clientWs, {
            type: 'error',
            message: extractFriendlyGeminiError(err),
          });
        }
        return;
      }

      if (msg.type === 'cycle_model') {
        if (sessionPromise) {
          await sessionPromise.catch(() => {});
        }
        const currentId = activeTier?.id ?? null;
        const excludeIds = currentId ? new Set([currentId]) : new Set<string>();
        if (typeof msg.contextSummary === 'string') {
          lastContextSummary = msg.contextSummary;
        }
        if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
          lastSessionId = msg.sessionId.trim();
        }
        if (msg.memorySnapshot && msg.memorySnapshot.schemaVersion === 2) {
          lastMemorySnapshot = msg.memorySnapshot;
        }
        if (msg.pueSnapshot && msg.pueSnapshot.schemaVersion === 1) {
          lastPueSnapshot = msg.pueSnapshot;
        }

        isClosing = true;
        closeUpstream();
        isClosing = false;
        awaitingTurnResponse = false;
        receivedTurnOutput = false;
        lastPendingText = null;
        turnInputTranscript = '';
        turnOutputTranscript = '';

        const switchOp = connectWithFailover(
          400,
          excludeIds,
          null,
          typeof msg.cycleStep === 'number' ? msg.cycleStep : 0,
          lastContextSummary,
        ).catch(() => {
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
          globalLiveRouter.recordTokens(activeTier.id, tokens);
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
        turnInputTranscript = msg.text;
        turnOutputTranscript = '';
        if (typeof msg.contextSummary === 'string') {
          lastContextSummary = msg.contextSummary;
        }
        if (typeof msg.sessionId === 'string' && msg.sessionId.trim()) {
          lastSessionId = msg.sessionId.trim();
        }
        if (msg.memorySnapshot && msg.memorySnapshot.schemaVersion === 2) {
          lastMemorySnapshot = msg.memorySnapshot;
        }
        if (msg.pueSnapshot && msg.pueSnapshot.schemaVersion === 1) {
          lastPueSnapshot = msg.pueSnapshot;
        }

        try {
          await ensureCapacityForTurn(tokens);
          if (!liveSession || !activeTier) {
            throw new Error('No active session');
          }
          globalLiveRouter.recordRequest(activeTier.id, tokens);
          dispatchTextToSession(liveSession, msg.text);
        } catch {
          if (activeTier) {
            globalLiveRouter.markErrorCooldown(activeTier.id);
          }
          try {
            const exclude = activeTier ? new Set([activeTier.id]) : new Set<string>();
            isClosing = true;
            closeUpstream();
            isClosing = false;
            await connectWithFailover(tokens, exclude, msg.text, 0, lastContextSummary);
          } catch (err) {
            awaitingTurnResponse = false;
            sendSafe(clientWs, {
              type: 'error',
              message: extractFriendlyGeminiError(err),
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

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`MIRUO server listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start MIRUO server:', err);
  process.exit(1);
});
