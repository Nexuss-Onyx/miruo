import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeRecentConnectors,
  sanitizeConnectorList,
} from './connectors';

test('sanitizeConnectorList trims, lowercases, dedupes, and filters invalid slugs', () => {
  assert.deepEqual(
    sanitizeConnectorList(['Gmail', ' slack ', 'gmail', 'bad slug!', 42, 'notion']),
    ['gmail', 'slack', 'notion'],
  );
});

test('mergeRecentConnectors keeps newest connectors first without duplicates and respects cap', () => {
  assert.deepEqual(
    mergeRecentConnectors(['github', 'gmail'], ['gmail', 'slack', 'notion'], 3),
    ['github', 'gmail', 'slack'],
  );
});
