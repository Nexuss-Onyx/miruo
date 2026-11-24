import test from 'node:test';
import assert from 'node:assert/strict';
import { Behavior, Type } from '@google/genai';
import {
  ApiHttpError,
  CHAT_TIER_MODELS,
  MIRUO_SYSTEM_PROMPT,
  buildLiveConnectConfig,
  buildMiruoSystemInstruction,
  buildOrderedChatModelCandidates,
  buildOrderedLiveModelCandidates,
  extractFriendlyGeminiError,
  extractSafeAuthUrlsFromToolResult,
  formatToolsForLiveTier,
  loadMiruoPersonaPrompt,
} from './miruoApi';
import { prepareServerTurnContext, runServerMemorySync } from '../memory/serverMemory';
import { FRONTIER_TIER_MODELS, TieredRateAwareRouter } from '../../lucy-ai/src/lib/rateRouter';

test('loadMiruoPersonaPrompt loads MIRUO_PERSONA.md with natural mirroring and show-dont-tell rules', () => {
  const persona = loadMiruoPersonaPrompt();
  assert.ok(persona.includes('MIRUO — Conversational Persona & Presence'));
  assert.ok(persona.includes('Show, never tell'));
  assert.ok(persona.includes('Mirroring & Calibrated Attunement'));
  assert.equal(persona, MIRUO_SYSTEM_PROMPT);
});

test('buildMiruoSystemInstruction preserves prompt without summary and appends channel mode & continuity notes cleanly', () => {
  assert.equal(buildMiruoSystemInstruction(), MIRUO_SYSTEM_PROMPT);
  assert.equal(buildMiruoSystemInstruction('   '), MIRUO_SYSTEM_PROMPT);

  const livePrompt = buildMiruoSystemInstruction('User enjoys late-night architecture talks.', 'live');
  assert.ok(livePrompt.startsWith(MIRUO_SYSTEM_PROMPT));
  assert.ok(livePrompt.includes('Active Channel Mode: LIVE VOICE'));
  assert.ok(livePrompt.includes('User enjoys late-night architecture talks.'));

  const chatPrompt = buildMiruoSystemInstruction(undefined, 'chat');
  assert.ok(chatPrompt.includes('Active Channel Mode: TEXT CHAT'));
});

test('extractFriendlyGeminiError unwraps JSON and 503 messages', () => {
  const nested = JSON.stringify({
    error: { message: JSON.stringify({ error: { message: 'Model overloaded' } }) },
  });
  assert.equal(extractFriendlyGeminiError(new Error(nested)), 'Model overloaded');
  assert.equal(
    extractFriendlyGeminiError(new Error('503 UNAVAILABLE high demand')),
    'Miruo is momentarily busy. Try sending again in a moment.',
  );
});

test('ApiHttpError stores status code and message', () => {
  const err = new ApiHttpError(503, 'Service unavailable');
  assert.equal(err.status, 503);
  assert.equal(err.message, 'Service unavailable');
});

test('buildOrderedLiveModelCandidates expands fallbackApiModel and respects excludeModels', () => {
  const router = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);
  const all = buildOrderedLiveModelCandidates({ router, tiers: FRONTIER_TIER_MODELS });
  const names = all.map((c) => c.modelName);

  assert.equal(names[0], 'gemini-3.8-live');
  assert.ok(names.includes('gemini-3.1-flash-live-preview'));
  assert.ok(names.includes('gemini-2.5-flash-native-audio-preview-12-2025'));
  assert.ok(names.includes('gemini-2.5-flash-preview-native-audio-dialog'));

  const filtered = buildOrderedLiveModelCandidates({
    router,
    tiers: FRONTIER_TIER_MODELS,
    excludeModels: new Set(['gemini-3.8-live', 'gemini-3.8-live-extended-thinking']),
  });
  assert.equal(filtered[0].modelName, 'gemini-3.1-flash-live-preview');
});

test('buildOrderedLiveModelCandidates prioritizes discovered bidiGenerateContent models while ignoring transcribe-only models', () => {
  const router = new TieredRateAwareRouter(FRONTIER_TIER_MODELS);
  const prioritized = buildOrderedLiveModelCandidates({
    router,
    tiers: FRONTIER_TIER_MODELS,
    discoveredBidiModels: [
      'models/gemini-3.5-transcribe-live',
      'models/gemini-2.5-flash-native-audio-preview-12-2025',
      'models/gemini-3.5-live-custom-dialog',
    ],
  });
  const names = prioritized.map((c) => c.modelName);

  assert.equal(names[0], 'gemini-2.5-flash-native-audio-preview-12-2025');
  assert.equal(names[1], 'gemini-3.5-live-custom-dialog');
  assert.ok(!names.includes('gemini-3.5-transcribe-live'));
});

test('buildOrderedChatModelCandidates prefers 500 RPD Flash Lite models first and places hydrogen last', () => {
  const router = new TieredRateAwareRouter(CHAT_TIER_MODELS);
  const candidates = buildOrderedChatModelCandidates({ router, tiers: CHAT_TIER_MODELS });
  const names = candidates.map((c) => c.apiModel);

  assert.deepEqual(names, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(candidates[0].rpdLimit, 500);
  assert.equal(candidates[1].rpdLimit, 500);
  assert.equal(candidates[candidates.length - 1].apiModel, 'gemini-4-hydrogen');
});

test('buildOrderedChatModelCandidates steps down silently when primary 500 RPD tiers hit RPM/cooldown', () => {
  const now = 1_000_000;
  const router = new TieredRateAwareRouter(CHAT_TIER_MODELS);
  for (let i = 0; i < 15; i++) {
    router.recordRequest('gemini-3.5-flash-lite', 500, now - i * 1000);
  }
  router.markErrorCooldown('gemini-3.1-flash-lite', 60_000, now);

  const candidates = buildOrderedChatModelCandidates({
    router,
    tiers: CHAT_TIER_MODELS,
    estimatedTokens: 500,
    now,
  });

  // Cooled down / exhausted 500 RPD tiers step down cleanly to 10 RPM flash-lite, then latest Flash
  assert.equal(candidates[0].apiModel, 'gemini-2.5-flash-lite');
  assert.equal(candidates[1].apiModel, 'gemini-3.8-flash');
});

test('buildOrderedChatModelCandidates prioritizes discovered flash-lite models and filters non-chat or paid models', () => {
  const router = new TieredRateAwareRouter(CHAT_TIER_MODELS);
  const candidates = buildOrderedChatModelCandidates({
    router,
    tiers: FRONTIER_TIER_MODELS,
  });
  assert.ok(candidates.length > 0);

  const chatCandidates = buildOrderedChatModelCandidates({
    router: new TieredRateAwareRouter(CHAT_TIER_MODELS),
    tiers: CHAT_TIER_MODELS,
    discoveredModels: [
      'models/gemini-4-hydrogen',
      'models/gemini-3.1-flash-lite',
      'models/gemini-3.8-flash-lite-tts',
      'models/gemini-4-carbon',
      'models/gemini-3.9-flash-lite',
    ],
  });
  const names = chatCandidates.map((c) => c.apiModel);

  assert.equal(names[0], 'gemini-3.1-flash-lite');
  assert.equal(names[1], 'gemini-3.9-flash-lite');
  assert.equal(names[2], 'gemini-4-hydrogen');
  assert.ok(!names.includes('gemini-3.8-flash-lite-tts'));
  assert.ok(!names.includes('gemini-4-carbon'));
});

test('formatToolsForLiveTier and buildLiveConnectConfig set NON_BLOCKING only for extended thinking live tiers', () => {
  const sampleTools = [
    {
      name: 'GMAIL_FETCH_EMAILS',
      description: 'Fetch emails',
      parameters: { type: Type.OBJECT, properties: {} },
    },
  ];

  const thinkingTier = FRONTIER_TIER_MODELS.find((t) => t.supportsThinkingConfig)!;
  const standardTier = FRONTIER_TIER_MODELS.find((t) => !t.supportsThinkingConfig)!;

  const formattedThinking = formatToolsForLiveTier(sampleTools, thinkingTier);
  assert.equal(formattedThinking[0]?.behavior, Behavior.NON_BLOCKING);

  const formattedStandard = formatToolsForLiveTier(sampleTools, standardTier);
  assert.equal(formattedStandard[0]?.behavior, undefined);

  const configWithTools = buildLiveConnectConfig(thinkingTier, 'Persona', sampleTools);
  assert.ok(Array.isArray(configWithTools.tools));
  assert.equal(configWithTools.tools?.length, 1);
});

test('extractSafeAuthUrlsFromToolResult returns only safe HTTP(S) authorization URLs', () => {
  const urls = extractSafeAuthUrlsFromToolResult({
    successful: false,
    data: {
      redirect_url: 'https://connect.composio.dev/link/ln_12345',
      nested: {
        authUrl: 'javascript:alert(1)',
        connect_url: 'http://localhost:3000/callback?ok=1',
      },
    },
  });

  assert.deepEqual(urls, [
    'https://connect.composio.dev/link/ln_12345',
    'http://localhost:3000/callback?ok=1',
  ]);
});

test('prepareServerTurnContext injects recent turns into live systemInstruction across reconnects', async () => {
  const sessionId = `live_continuity_${Date.now()}`;
  const synced = await runServerMemorySync({
    sessionId,
    turns: [
      {
        id: 't1',
        role: 'user',
        content: 'My dog is named Biscuit.',
        occurredAt: '2026-11-24T10:00:00.000Z',
        channel: 'live',
      },
      {
        id: 't2',
        role: 'assistant',
        content: 'Nice to meet Biscuit!',
        occurredAt: '2026-11-24T10:00:10.000Z',
        channel: 'live',
      },
      {
        id: 't3',
        role: 'user',
        content: 'We just moved the release checklist to Friday at 3pm.',
        occurredAt: '2026-11-24T11:30:00.000Z',
        channel: 'live',
      },
    ],
    skipLlmExtraction: true,
  });

  // Even when client reconnects with empty messages array and empty queryText, server hydrates recent L0 turns into live systemInstruction
  const prepared = await prepareServerTurnContext({
    sessionId,
    channelMode: 'live',
    baseSystemInstruction: MIRUO_SYSTEM_PROMPT,
    memorySnapshot: synced.memorySnapshot,
  });

  assert.ok(
    prepared.packed.systemInstruction.includes('release checklist to Friday at 3pm'),
    'Live systemInstruction must contain the most recent turn after reconnecting',
  );
  assert.ok(
    prepared.packed.systemInstruction.includes('Most recent conversation turns'),
  );
});

test('getMiruoHealthPayload includes version, liveWs, and liveTools status', async () => {
  const { MIRUO_APP_VERSION, getMiruoHealthPayload } = await import('./miruoApi');
  const payload = getMiruoHealthPayload({ liveWs: false });
  assert.equal(payload.ok, true);
  assert.equal(payload.version, MIRUO_APP_VERSION);
  assert.equal(payload.liveWs, false);
  assert.equal(payload.liveTools, true);
});

test('prepareServerTurnContext injects Calendar Day Transition prompt only when the calendar day changes', async () => {
  const sessionId = `day_change_chat_${Date.now()}`;
  const yesterdayMs = Date.parse('2026-11-23T22:15:00.000Z');
  const todayIso = '2026-11-24T17:00:00.000Z';
  const todayMs = Date.parse(todayIso);

  const dayChanged = await prepareServerTurnContext({
    sessionId,
    channelMode: 'chat',
    baseSystemInstruction: MIRUO_SYSTEM_PROMPT,
    clientNowIso: todayIso,
    clientTimeZone: 'UTC',
    messages: [
      {
        id: 'prev-1',
        role: 'assistant',
        content: 'Rest up, and we will pick back up whenever you are ready.',
        createdAt: yesterdayMs,
      },
      {
        id: 'curr-1',
        role: 'user',
        content: 'Good morning, let us continue.',
        createdAt: todayMs,
      },
    ],
  });

  assert.ok(dayChanged.packed.systemInstruction.includes('Calendar Day Transition:'));
  assert.ok(dayChanged.packed.systemInstruction.includes('Tuesday, November 24, 2026 (2026-11-24)'));
  assert.ok(dayChanged.packed.systemInstruction.includes('yesterday'));

  const sameDay = await prepareServerTurnContext({
    sessionId: `${sessionId}_same`,
    channelMode: 'chat',
    baseSystemInstruction: MIRUO_SYSTEM_PROMPT,
    clientNowIso: '2026-11-24T21:30:00.000Z',
    clientTimeZone: 'UTC',
    messages: [
      {
        id: 'prev-2',
        role: 'assistant',
        content: 'Earlier today we covered the draft.',
        createdAt: todayMs,
      },
      {
        id: 'curr-2',
        role: 'user',
        content: 'One more tweak.',
        createdAt: Date.parse('2026-11-24T21:30:00.000Z'),
      },
    ],
  });

  assert.ok(!sameDay.packed.systemInstruction.includes('Calendar Day Transition:'));
});

test('prepareServerTurnContext respects clientTimeZone across UTC midnight boundaries in live and chat modes', async () => {
  const sessionId = `day_change_tz_${Date.now()}`;
  // Both timestamps are 2026-11-25 in UTC, but 2026-11-24 vs 2026-11-25 in America/Los_Angeles
  const laPrevNightMs = Date.parse('2026-11-25T07:30:00.000Z'); // Nov 24 23:30 PST
  const laNextDayIso = '2026-11-25T08:15:00.000Z'; // Nov 25 00:15 PST

  const livePrepared = await prepareServerTurnContext({
    sessionId,
    channelMode: 'live',
    baseSystemInstruction: MIRUO_SYSTEM_PROMPT,
    clientNowIso: laNextDayIso,
    clientTimeZone: 'America/Los_Angeles',
    messages: [
      {
        id: 'la-1',
        role: 'user',
        content: 'Talk tomorrow!',
        createdAt: laPrevNightMs,
      },
    ],
  });

  assert.ok(livePrepared.packed.systemInstruction.includes('Calendar Day Transition:'));
  assert.ok(
    livePrepared.packed.systemInstruction.includes(
      'Wednesday, November 25, 2026 (2026-11-25, timezone: America/Los_Angeles)',
    ),
  );
});


