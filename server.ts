import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  FunctionResponseScheduling,
  GoogleGenAI,
  InteractionStatus,
  type LiveServerMessage,
} from '@google/genai';
import {
  ApiHttpError,
  applyMiruoPueCorrection,
  buildConnectorSystemInstructionSection,
  buildLiveConnectConfig,
  buildOrderedLiveModelCandidates,
  createChatSseStream,
  createMiruoLiveToken,
  createServerGenAIClient,
  discoverBidiLiveModels,
  executeMiruoLiveTools,
  extractFriendlyGeminiError,
  extractSafeAuthUrlsFromToolResult,
  getMiruoCloudSyncState,
  getMiruoHealthPayload,
  globalLiveRouter,
  handleTelegramAssistantRequest,
  loadMiruoPersonaPrompt,
  requireMiruoApiKey,
  syncMiruoCloudState,
  syncMiruoMemory,
  transcribeMiruoAudio,
  type ChatRequestBody,
  type CloudSyncRequestBody,
  type LiveTokenRequestBody,
  type LiveToolRequestBody,
  type MemorySyncRequestBody,
  type PueCorrectionRequestBody,
  type TranscribeRequestBody,
} from './src/server/miruoApi.js';
import {
  type AgentToolSession,
  buildOAuthCallbackHtml,
  checkConnectorStatus,
  createAgentToolSession,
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
import { globalTelegramWingman } from './src/server/telegramAssistant.js';
import {
  getCalendarDayKeyInTimeZone,
  prepareServerTurnContext,
  runServerMemorySync,
  type ServerTurnIncomingMessage,
} from './src/memory/serverMemory.js';
import type { ListenMemoryTransportSnapshot } from './src/listen/contextAdapter.js';
import type { ListenSourceCitation } from './src/listen/search.js';
import type { MemoryStoreSnapshot } from './src/memory/store.js';
import type { PueRepositorySnapshot } from './src/pue/transport.js';
import {
  attachListenTranscriptionSocket,
  handleListenActionRequest,
} from './src/server/listenApi.js';
import {
  estimateAudioChunkTokens,
  estimateTextTokens,
  FRONTIER_TIER_MODELS,
  type TierModelConfig,
} from './src/lib/rateRouter.js';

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
  messages?: ServerTurnIncomingMessage[];
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  userId?: string;
  enabledToolkits?: string[];
  clientOrigin?: string;
  clientNowIso?: string;
  clientTimeZone?: string;
}

interface CycleModelPayload {
  type: 'cycle_model';
  cycleStep?: number;
  contextSummary?: string;
  messages?: ServerTurnIncomingMessage[];
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  userId?: string;
  enabledToolkits?: string[];
  clientOrigin?: string;
  clientNowIso?: string;
  clientTimeZone?: string;
}

interface AudioPayload {
  type: 'audio';
  data: string;
}

interface TextPayload {
  type: 'text';
  text: string;
  contextSummary?: string;
  messages?: ServerTurnIncomingMessage[];
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
  userId?: string;
  enabledToolkits?: string[];
  clientOrigin?: string;
  clientNowIso?: string;
  clientTimeZone?: string;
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

  app.get(['/api/health', '/api/version'], (_req, res) => {
    res.json(getMiruoHealthPayload({ liveWs: true }));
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
      if (req.query.mode === 'tool') {
        const result = await executeMiruoLiveTools((req.body || {}) as LiveToolRequestBody);
        res.json(result);
        return;
      }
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

  app.post('/api/live-tool', async (req, res) => {
    try {
      const result = await executeMiruoLiveTools((req.body || {}) as LiveToolRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to run connected app tools right now.';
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

  app.get('/api/cloud-sync', async (req, res) => {
    try {
      const verify = req.query.verify === '1';
      const diagnose = req.query.diagnose === '1';
      const result = await getMiruoCloudSyncState({ verify, diagnose });
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to read cloud sync state.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/cloud-sync', async (req, res) => {
    try {
      const result = await syncMiruoCloudState((req.body || {}) as CloudSyncRequestBody);
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to sync local state to cloud.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.get('/api/telegram-assistant', async (req, res) => {
    try {
      const query: Record<string, string | undefined> = {};
      for (const [key, val] of Object.entries(req.query)) {
        if (typeof val === 'string') {
          query[key] = val;
        }
      }
      const result = await handleTelegramAssistantRequest({
        method: 'GET',
        query,
        authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to reach Telegram Wingman.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/telegram-assistant', async (req, res) => {
    try {
      const query: Record<string, string | undefined> = {};
      for (const [key, val] of Object.entries(req.query)) {
        if (typeof val === 'string') {
          query[key] = val;
        }
      }
      const result = await handleTelegramAssistantRequest({
        method: 'POST',
        query,
        body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
        authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message, ...(err.details ?? {}) });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to process Telegram Wingman request.';
        res.status(502).json({ error: message });
      }
    }
  });

  app.post('/api/listen', async (req, res) => {
    try {
      const result = await handleListenActionRequest(req.body || {});
      res.json(result);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        const message =
          err instanceof Error ? err.message : 'Unable to process Listen transcription request.';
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
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/live') ||
        req.path.startsWith('/listen-transcribe')
      ) {
        return next();
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const listenWss = new WebSocketServer({ noServer: true });

  listenWss.on('connection', (clientWs) => {
    attachListenTranscriptionSocket(clientWs);
  });

  httpServer.on('upgrade', (request, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname === '/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
      return;
    }

    if (pathname === '/listen-transcribe') {
      listenWss.handleUpgrade(request, socket, head, (ws) => {
        listenWss.emit('connection', ws, request);
      });
      return;
    }

    socket.destroy();
  });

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
    let lastMessages: ServerTurnIncomingMessage[] = [];
    let lastSessionId = 'default_stream';
    let lastMemorySnapshot: MemoryStoreSnapshot | undefined;
    let lastPueSnapshot: PueRepositorySnapshot | undefined;
    let lastListenSnapshot: ListenMemoryTransportSnapshot | undefined;
    let lastPinnedListenSessionId: string | null = null;
    let lastListenCitations: ListenSourceCitation[] = [];
    let lastUserId = 'miruo-default-user';
    let lastEnabledToolkits: string[] = [];
    let lastClientOrigin = resolveCallbackOrigin(undefined);
    let lastClientNowIso: string | undefined;
    let lastClientTimeZone: string | undefined;
    let activeSessionDayKey: string | null = null;
    let activeAgentSession: AgentToolSession | null = null;
    let turnInputTranscript = '';
    let turnOutputTranscript = '';
    let turnSeq = 0;
    let failoverInProgress = false;

    const applyClientContextUpdate = (payload: {
      contextSummary?: string;
      messages?: ServerTurnIncomingMessage[];
      sessionId?: string;
      memorySnapshot?: MemoryStoreSnapshot;
      pueSnapshot?: PueRepositorySnapshot;
      listenSnapshot?: ListenMemoryTransportSnapshot;
      pinnedListenSessionId?: string | null;
      userId?: string;
      enabledToolkits?: string[];
      clientOrigin?: string;
      clientNowIso?: string;
      clientTimeZone?: string;
    }) => {
      if (typeof payload.contextSummary === 'string') {
        lastContextSummary = payload.contextSummary;
      }
      if (Array.isArray(payload.messages)) {
        lastMessages = payload.messages;
      }
      if (typeof payload.sessionId === 'string' && payload.sessionId.trim()) {
        lastSessionId = payload.sessionId.trim();
      }
      if (payload.memorySnapshot && payload.memorySnapshot.schemaVersion === 2) {
        lastMemorySnapshot = payload.memorySnapshot;
      }
      if (payload.pueSnapshot && payload.pueSnapshot.schemaVersion === 1) {
        lastPueSnapshot = payload.pueSnapshot;
      }
      if (
        payload.listenSnapshot &&
        payload.listenSnapshot.schemaVersion === 1 &&
        Array.isArray(payload.listenSnapshot.sessions)
      ) {
        lastListenSnapshot = payload.listenSnapshot;
      }
      if (payload.pinnedListenSessionId !== undefined) {
        lastPinnedListenSessionId =
          typeof payload.pinnedListenSessionId === 'string' && payload.pinnedListenSessionId.trim()
            ? payload.pinnedListenSessionId.trim()
            : null;
      }
      const normalizedUser = normalizeUserId(payload.userId);
      if (normalizedUser) {
        lastUserId = normalizedUser;
      }
      if (Array.isArray(payload.enabledToolkits)) {
        lastEnabledToolkits = normalizeToolkitSlugs(payload.enabledToolkits);
      }
      if (typeof payload.clientOrigin === 'string' && payload.clientOrigin.trim()) {
        lastClientOrigin = resolveCallbackOrigin(payload.clientOrigin);
      }
      if (typeof payload.clientNowIso === 'string' && payload.clientNowIso.trim()) {
        lastClientNowIso = payload.clientNowIso.trim();
      }
      if (typeof payload.clientTimeZone === 'string' && payload.clientTimeZone.trim()) {
        lastClientTimeZone = payload.clientTimeZone.trim();
      }
    };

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
        userId: lastUserId,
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

      activeAgentSession = null;
      if (lastEnabledToolkits.length > 0 && isComposioConfigured()) {
        try {
          activeAgentSession = await createAgentToolSession({
            userId: lastUserId,
            enabledToolkits: lastEnabledToolkits,
            origin: lastClientOrigin,
          });
        } catch (err) {
          console.warn(
            'Composio WS live session initialization skipped:',
            err instanceof Error ? err.message : err,
          );
        }
      }

      const activeToolkits =
        activeAgentSession && activeAgentSession.tools.length > 0 ? lastEnabledToolkits : [];
      const connectorSection = buildConnectorSystemInstructionSection(activeToolkits, 'live');
      const basePersona = connectorSection
        ? `${loadMiruoPersonaPrompt()}\n\n${connectorSection}`
        : loadMiruoPersonaPrompt();

      const prepared = await prepareServerTurnContext({
        sessionId: lastSessionId,
        userId: lastUserId,
        channelMode: 'live',
        baseSystemInstruction: basePersona,
        messages: lastMessages.length > 0 ? lastMessages : undefined,
        contextSummary,
        memorySnapshot: lastMemorySnapshot,
        pueSnapshot: lastPueSnapshot,
        listenSnapshot: lastListenSnapshot,
        pinnedListenSessionId: lastPinnedListenSessionId,
        ...(lastClientNowIso ? { clientNowIso: lastClientNowIso } : {}),
        ...(lastClientTimeZone ? { clientTimeZone: lastClientTimeZone } : {}),
        ...(replayText ? { queryText: replayText } : {}),
      });
      const parsedClientNow = lastClientNowIso ? Date.parse(lastClientNowIso) : Number.NaN;
      const effectiveNowMs = Number.isFinite(parsedClientNow) ? parsedClientNow : Date.now();
      activeSessionDayKey = getCalendarDayKeyInTimeZone(effectiveNowMs, lastClientTimeZone);
      lastSessionId = prepared.sessionId;
      lastMemorySnapshot = prepared.snapshot;
      lastPueSnapshot = prepared.pueSnapshot;
      lastListenCitations = prepared.listenCitations;
      if (lastListenCitations.length > 0) {
        sendSafe(clientWs, {
          type: 'listen_citations',
          citations: lastListenCitations,
        });
      }
      const systemInstruction = prepared.packed.systemInstruction;
      const liveTools = activeAgentSession?.tools ?? [];
      const allowedToolNames = new Set(
        liveTools.map((t) => (typeof t.name === 'string' ? t.name : '')).filter(Boolean),
      );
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
          const config = buildLiveConnectConfig(tier, systemInstruction, liveTools);
          const myGeneration = ++sessionGeneration;
          receivedAnyMessage = false;

          const connectedSession = await ai.live.connect({
            model: candidate.modelName,
            config,
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosing || myGeneration !== sessionGeneration) return;
                receivedAnyMessage = true;

                if (message.toolCallCancellation) {
                  sendSafe(clientWs, { type: 'tool_status', status: null });
                }

                const functionCalls = message.toolCall?.functionCalls;
                if (Array.isArray(functionCalls) && functionCalls.length > 0 && activeAgentSession) {
                  const sessionForTools = activeAgentSession;
                  const useNonBlocking = Boolean(tier.supportsThinkingConfig);
                  sendSafe(clientWs, {
                    type: 'tool_status',
                    status: 'Working with connected apps...',
                  });
                  void (async () => {
                    try {
                      const responses = await Promise.all(
                        functionCalls.slice(0, 10).map(async (fc) => {
                          const name = typeof fc.name === 'string' ? fc.name.trim() : '';
                          const id = typeof fc.id === 'string' ? fc.id : undefined;
                          const args =
                            fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args)
                              ? (fc.args as Record<string, unknown>)
                              : {};

                          if (!name || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(name) || !allowedToolNames.has(name)) {
                            return {
                              ...(id ? { id } : {}),
                              name: name || 'unknown_tool',
                              response: {
                                result: { error: 'Requested connector tool is not enabled for this session.' },
                              },
                              ...(useNonBlocking
                                ? { scheduling: FunctionResponseScheduling.WHEN_IDLE }
                                : {}),
                            };
                          }

                          let parsedResult: unknown;
                          try {
                            const rawResult = await sessionForTools.executeToolCall({ name, args });
                            try {
                              parsedResult = JSON.parse(rawResult);
                            } catch {
                              parsedResult = rawResult;
                            }
                            for (const url of extractSafeAuthUrlsFromToolResult(parsedResult)) {
                              sendSafe(clientWs, { type: 'tool_auth_url', url });
                            }
                          } catch (toolErr) {
                            parsedResult = {
                              error:
                                toolErr instanceof Error ? toolErr.message : 'Tool execution failed',
                            };
                          }

                          return {
                            ...(id ? { id } : {}),
                            name,
                            response: { result: parsedResult },
                            ...(useNonBlocking
                              ? { scheduling: FunctionResponseScheduling.WHEN_IDLE }
                              : {}),
                          };
                        }),
                      );

                      if (!isClosing && myGeneration === sessionGeneration && liveSession === connectedSession) {
                        connectedSession.sendToolResponse({ functionResponses: responses });
                      }
                    } finally {
                      if (!isClosing && myGeneration === sessionGeneration) {
                        sendSafe(clientWs, { type: 'tool_status', status: null });
                      }
                    }
                  })();
                }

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
        lastMessages = Array.isArray(msg.messages) ? msg.messages : [];
        lastEnabledToolkits = Array.isArray(msg.enabledToolkits)
          ? normalizeToolkitSlugs(msg.enabledToolkits)
          : [];
        applyClientContextUpdate(msg);

        const cycleStep = typeof msg.cycleStep === 'number' ? msg.cycleStep : 0;

        const startOp = (async () => {
          await connectWithFailover(400, new Set(), null, cycleStep, lastContextSummary);
          sendSafe(clientWs, {
            type: 'ready',
            listenCitations: lastListenCitations,
          });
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
        applyClientContextUpdate(msg);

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
        applyClientContextUpdate(msg);

        const parsedTurnNow = msg.clientNowIso ? Date.parse(msg.clientNowIso) : Number.NaN;
        const turnNowMs = Number.isFinite(parsedTurnNow) ? parsedTurnNow : Date.now();
        const turnDayKey = getCalendarDayKeyInTimeZone(turnNowMs, lastClientTimeZone);
        if (activeSessionDayKey && turnDayKey !== activeSessionDayKey) {
          try {
            isClosing = true;
            closeUpstream();
            isClosing = false;
            await connectWithFailover(tokens, new Set(), msg.text, 0, lastContextSummary);
            return;
          } catch (err) {
            awaitingTurnResponse = false;
            sendSafe(clientWs, {
              type: 'error',
              message: extractFriendlyGeminiError(err),
            });
            return;
          }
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
    void globalTelegramWingman.bootstrapNodeDaemon().catch(() => {});
  });

  const stopDaemonOnSignal = () => {
    void globalTelegramWingman.stopNodeDaemon();
  };
  process.once('SIGINT', stopDaemonOnSignal);
  process.once('SIGTERM', stopDaemonOnSignal);
}

createServer().catch((err) => {
  console.error('Failed to start MIRUO server:', err);
  process.exit(1);
});
