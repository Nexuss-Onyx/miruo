import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatListenStatusTriggerLabel,
  matchesListenStatusSelections,
  summarizeListenStatusCounts,
  toggleListenStatusSelection,
} from './statusFilter';

test('toggleListenStatusSelection selects and unselects statuses in canonical order', () => {
  const s1 = toggleListenStatusSelection([], 'partial');
  assert.deepEqual(s1, ['partial']);

  const s2 = toggleListenStatusSelection(s1, 'ready');
  assert.deepEqual(s2, ['ready', 'partial']);

  const s3 = toggleListenStatusSelection(s2, 'processing');
  assert.deepEqual(s3, ['ready', 'processing', 'partial']);

  const s4 = toggleListenStatusSelection(s3, 'ready');
  assert.deepEqual(s4, ['processing', 'partial']);

  const s5 = toggleListenStatusSelection(['partial'], 'partial');
  assert.deepEqual(s5, []);
});

test('matchesListenStatusSelections returns all when empty and filters multi-selected buckets', () => {
  assert.equal(matchesListenStatusSelections('ready', []), true);
  assert.equal(matchesListenStatusSelections('transcribing', []), true);
  assert.equal(matchesListenStatusSelections('partial', []), true);

  assert.equal(matchesListenStatusSelections('ready', ['ready', 'partial']), true);
  assert.equal(matchesListenStatusSelections('partial', ['ready', 'partial']), true);
  assert.equal(matchesListenStatusSelections('structuring', ['ready', 'partial']), false);
  assert.equal(matchesListenStatusSelections('recording', ['processing']), true);
});

test('summarizeListenStatusCounts totals ready, processing, and partial sessions accurately', () => {
  const counts = summarizeListenStatusCounts([
    { status: 'ready' },
    { status: 'ready' },
    { status: 'recording' },
    { status: 'transcribing' },
    { status: 'structuring' },
    { status: 'finalizing' },
    { status: 'partial' },
  ]);

  assert.deepEqual(counts, {
    ready: 2,
    processing: 4,
    partial: 1,
    total: 7,
  });
});

test('formatListenStatusTriggerLabel formats 0, 1, 2, and all selections cleanly', () => {
  assert.equal(formatListenStatusTriggerLabel([]), 'Status');
  assert.equal(formatListenStatusTriggerLabel(['ready']), 'Ready');
  assert.equal(formatListenStatusTriggerLabel(['processing']), 'Processing');
  assert.equal(formatListenStatusTriggerLabel(['ready', 'partial']), '2 selected');
  assert.equal(formatListenStatusTriggerLabel(['ready', 'processing', 'partial']), 'All');
});
