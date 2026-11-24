import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiHttpError,
  CHAT_TIER_MODELS,
  MIRUO_SYSTEM_PROMPT,
  buildMiruoSystemInstruction,
  buildOrderedChatModelCandidates,
  buildOrderedLiveModelCandidates,
  extractFriendlyGeminiError,
  loadMiruoPersonaPrompt,
} from './miruoApi';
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
    tiers: CHAT_TIER_MODELS,
    discoveredModels: [
      'models/gemini-4-hydrogen',
      'models/gemini-3.1-flash-lite',
      'models/gemini-3.8-flash-lite-tts',
      'models/gemini-4-carbon',
      'models/gemini-3.9-flash-lite',
    ],
  });
  const names = candidates.map((c) => c.apiModel);

  assert.equal(names[0], 'gemini-3.1-flash-lite');
  assert.equal(names[1], 'gemini-3.9-flash-lite');
  assert.equal(names[2], 'gemini-4-hydrogen');
  assert.ok(!names.includes('gemini-3.8-flash-lite-tts'));
  assert.ok(!names.includes('gemini-4-carbon'));
});
