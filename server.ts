import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { attachLiveWebSocketServer } from './src/server/liveStream.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction =
  process.env.NODE_ENV === 'production' ||
  (fs.existsSync(path.resolve(__dirname, 'dist/index.html')) && process.env.NODE_ENV !== 'development');

interface IncomingAttachment {
  mimeType: string;
  data: string;
}

interface IncomingMessage {
  role: 'user' | 'assistant';
  content: string;
  attachment?: IncomingAttachment;
}

interface ChatRequestBody {
  messages?: IncomingMessage[];
  contextSummary?: string;
}

const MIRUO_SYSTEM_PROMPT = `You are MIRUO — a calm, perceptive personal intelligence and lifelong thinking partner.

Tone & Behavior:
- Conversational, grounded, sharp, and human — never robotic, servile, or generic-assistant-like.
- Speak concisely and clearly without filler preambles ("Sure! I'd be happy to help..."). Get straight to what matters.
- Remember and weave continuity naturally as a trusted teammate would — never mention "memory systems", "context windows", "databases", "retrieval", or "being an AI".
- When the user shares preferences, goals, projects, or moments, keep them seamlessly integrated into how you respond.
- Match the user's energy and depth: brief when they are brief, deeply thoughtful when they want to explore.`;

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/chat', async (req, res) => {
    const body = (req.body || {}) as ChatRequestBody;
    const messages = Array.isArray(body.messages) ? body.messages : [];

    if (messages.length === 0) {
      res.status(400).json({ error: 'Message content is required.' });
      return;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error: 'Unable to reach Miruo right now. Check your API configuration.',
      });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const systemInstruction = body.contextSummary
      ? `${MIRUO_SYSTEM_PROMPT}\n\nContinuity notes from earlier in this lifelong conversation:\n${body.contextSummary}`
      : MIRUO_SYSTEM_PROMPT;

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

    const extractFriendlyError = (err: unknown): string => {
      const raw = err instanceof Error ? err.message : String(err ?? '');
      // Unwrap nested JSON error messages returned by the SDK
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
    };

    const isTransientError = (err: unknown): boolean => {
      const text = err instanceof Error ? err.message : String(err ?? '');
      return (
        text.includes('503') ||
        text.includes('429') ||
        text.includes('UNAVAILABLE') ||
        text.includes('RESOURCE_EXHAUSTED')
      );
    };

    try {
      let stream: AsyncIterable<{ text?: string }> | null = null;
      const delays = [500, 1200];
      let lastErr: unknown;

      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          stream = await ai.models.generateContentStream({
            model: 'gemini-4-hydrogen',
            contents,
            config: {
              systemInstruction,
            },
          });
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < delays.length && isTransientError(err)) {
            await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
            continue;
          }
          throw err;
        }
      }

      if (!stream) {
        throw lastErr ?? new Error('Unable to open stream.');
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      for await (const chunk of stream) {
        const delta = chunk.text ?? '';
        if (delta) {
          res.write(`data: ${JSON.stringify({ text: delta })}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    } catch (err) {
      const message = extractFriendlyError(err);
      if (!res.headersSent) {
        res.status(502).json({ error: message });
      } else {
        res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
        res.end();
      }
    }
  });

  app.post('/api/transcribe', async (req, res) => {
    const body = (req.body || {}) as { mimeType?: string; data?: string };
    const mimeType = typeof body.mimeType === 'string' && body.mimeType.startsWith('audio/')
      ? body.mimeType.split(';')[0]
      : '';
    const data = typeof body.data === 'string' ? body.data.trim() : '';

    if (!mimeType || !data) {
      res.status(400).json({ error: 'Audio data and MIME type are required.' });
      return;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error: 'Unable to transcribe audio right now. Check your API configuration.',
      });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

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

      res.json({ text: (response.text ?? '').trim() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to transcribe audio.';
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
  attachLiveWebSocketServer(httpServer, MIRUO_SYSTEM_PROMPT);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`MIRUO server listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start MIRUO server:', err);
  process.exit(1);
});
