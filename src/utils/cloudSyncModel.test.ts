import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactCloudSnapshotForTransport,
  computeCloudSnapshotHash,
  createEmptyCloudSnapshot,
  hasMeaningfulCloudState,
  mergeCloudSnapshots,
  sanitizeCloudSnapshot,
} from './cloudSyncModel.js';

test('sanitizeCloudSnapshot validates v1 schema and drops malformed or error messages', () => {
  assert.equal(sanitizeCloudSnapshot(null), null);
  assert.equal(sanitizeCloudSnapshot({ v: 2, sections: {} }), null);

  const sanitized = sanitizeCloudSnapshot({
    v: 1,
    updatedAt: 1000,
    sections: {
      stream: {
        updatedAt: 1000,
        messages: [
          { id: 'm1', role: 'user', content: 'hello', createdAt: 100 },
          { id: 'm2', role: 'assistant', content: 'error', createdAt: 200, isError: true },
          { id: 'bad', role: 'system', content: 'nope', createdAt: 300 },
        ],
      },
      memory: { updatedAt: 900, sessionId: 'default_stream' },
      pue: { updatedAt: 900 },
      preferences: { updatedAt: 500, themeOverride: 'dark' },
      connectors: { updatedAt: 600, userId: 'miruo_abc123', enabled: ['Gmail', 'gmail'], recent: ['Notion'] },
    },
  });

  assert.ok(sanitized);
  assert.equal(sanitized.sections.stream.messages.length, 1);
  assert.equal(sanitized.sections.stream.messages[0].id, 'm1');
  assert.equal(sanitized.sections.preferences.themeOverride, 'dark');
  assert.deepEqual(sanitized.sections.connectors.enabled, ['gmail']);
  assert.deepEqual(sanitized.sections.connectors.recent, ['notion']);
  assert.ok(sanitized.hash);
});

test('computeCloudSnapshotHash ignores updatedAt metadata and detects content changes', () => {
  const a = createEmptyCloudSnapshot(100);
  a.sections.stream.messages.push({
    id: 'm1',
    role: 'user',
    content: 'Remember my coffee order',
    createdAt: 500,
  });
  const b = createEmptyCloudSnapshot(9999);
  b.sections.stream.messages.push({
    id: 'm1',
    role: 'user',
    content: 'Remember my coffee order',
    createdAt: 500,
  });

  assert.equal(computeCloudSnapshotHash(a), computeCloudSnapshotHash(b));

  b.sections.preferences.themeOverride = 'light';
  assert.notEqual(computeCloudSnapshotHash(a), computeCloudSnapshotHash(b));
});

test('mergeCloudSnapshots preserves union of messages and latest preferences without data loss', () => {
  const local = createEmptyCloudSnapshot(200);
  local.sections.stream.updatedAt = 200;
  local.sections.stream.messages = [
    { id: 'm1', role: 'user', content: 'hi', createdAt: 10 },
    { id: 'm3', role: 'user', content: 'local new', createdAt: 30 },
  ];
  local.sections.preferences.updatedAt = 0; // untouched fresh browser preference
  local.sections.preferences.themeOverride = null;
  local.sections.connectors.updatedAt = 0;
  local.sections.connectors.userId = 'miruo_local_temp';

  const remote = createEmptyCloudSnapshot(150);
  remote.sections.stream.updatedAt = 150;
  remote.sections.stream.messages = [
    { id: 'm1', role: 'user', content: 'hi', createdAt: 10 },
    { id: 'm2', role: 'assistant', content: 'hello!', createdAt: 20 },
  ];
  remote.sections.preferences.updatedAt = 150;
  remote.sections.preferences.themeOverride = 'dark';
  remote.sections.connectors.updatedAt = 150;
  remote.sections.connectors.userId = 'miruo_remote_user';
  remote.sections.connectors.enabled = ['googlecalendar'];
  remote.sections.connectors.recent = ['gmail', 'googlecalendar'];

  const merged = mergeCloudSnapshots(local, remote);
  assert.deepEqual(
    merged.sections.stream.messages.map((m) => m.id),
    ['m1', 'm2', 'm3'],
  );
  assert.equal(merged.sections.preferences.themeOverride, 'dark');
  assert.equal(merged.sections.connectors.userId, 'miruo_remote_user');
  assert.deepEqual(merged.sections.connectors.enabled, ['googlecalendar']);
  assert.deepEqual(merged.sections.connectors.recent, ['gmail', 'googlecalendar']);
});

test('hasMeaningfulCloudState accurately distinguishes empty vs populated state', () => {
  const empty = createEmptyCloudSnapshot();
  assert.equal(hasMeaningfulCloudState(empty), false);

  empty.sections.preferences.themeOverride = 'dark';
  assert.equal(hasMeaningfulCloudState(empty), true);
});

test('compactCloudSnapshotForTransport strips huge attachment payloads when over byte limit', () => {
  const snap = createEmptyCloudSnapshot(1000);
  snap.sections.stream.messages = [
    {
      id: 'm1',
      role: 'user',
      content: 'photo 1',
      createdAt: 100,
      attachment: {
        name: 'big.png',
        mimeType: 'image/png',
        data: 'A'.repeat(20_000),
        previewUrl: 'data:image/png;base64,' + 'A'.repeat(20_000),
      },
    },
    {
      id: 'm2',
      role: 'user',
      content: 'latest text',
      createdAt: 200,
    },
  ];

  const compacted = compactCloudSnapshotForTransport(snap, 2_000);
  assert.ok(JSON.stringify(compacted).length <= 2_000);
  assert.equal(compacted.sections.stream.messages.length, 2);
  assert.equal(compacted.sections.stream.messages[0].attachment?.data, '');
  assert.equal(compacted.sections.stream.messages[0].attachment?.name, 'big.png');
});
