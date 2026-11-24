import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiHttpError,
  MIRUO_SYSTEM_PROMPT,
  buildMiruoSystemInstruction,
  extractFriendlyGeminiError,
} from './miruoApi';

test('buildMiruoSystemInstruction preserves prompt without summary', () => {
  assert.equal(buildMiruoSystemInstruction(), MIRUO_SYSTEM_PROMPT);
  assert.equal(buildMiruoSystemInstruction('   '), MIRUO_SYSTEM_PROMPT);
});

test('buildMiruoSystemInstruction appends continuity notes cleanly', () => {
  const result = buildMiruoSystemInstruction('User likes calm minimalist UI.');
  assert.ok(result.startsWith(MIRUO_SYSTEM_PROMPT));
  assert.ok(result.includes('User likes calm minimalist UI.'));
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
