import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ApiHttpError,
  createChatSseStream,
  createMiruoLiveToken,
  transcribeMiruoAudio,
  type ChatRequestBody,
  type LiveTokenRequestBody,
  type TranscribeRequestBody,
} from './src/server/miruoApi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction =
  process.env.NODE_ENV === 'production' ||
  (fs.existsSync(path.resolve(__dirname, 'dist/index.html')) && process.env.NODE_ENV !== 'development');

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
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
      if (req.path.startsWith('/api')) {
        return next();
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`MIRUO server listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start MIRUO server:', err);
  process.exit(1);
});
