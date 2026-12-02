import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertChannelParticipantWriteAccess,
  buildTelegramCaptionMeta,
  classifyTelegramError,
  decodeSnapshotBuffer,
  DEFAULT_TELEGRAM_DB_PEER,
  DEFAULT_TELEGRAM_DB_USERNAME,
  encodeSnapshotBuffer,
  extractTelegramUsernameTarget,
  getTelegramDbCredentials,
  inspectTelegramEnvConfig,
  matchEntityForPeerTarget,
  parseTelegramCaptionMeta,
  parseTelegramPeerTarget,
  sanitizeTelegramError,
  selectPeerFromResolvedUsername,
  TelegramCloudDatabase,
  type TelegramStorageListing,
  type TelegramStorageTransport,
} from './telegramDb.js';
import { Api, utils } from 'telegram';
import { returnBigInt } from 'telegram/Helpers.js';
import { createEmptyCloudSnapshot } from '../utils/cloudSyncModel.js';

function createMockTransport() {
  const stored: Array<{
    messageId: number;
    payload: Buffer;
    fileName: string;
    caption: string;
  }> = [];
  let nextId = 100;
  let uploads = 0;
  const deletedIds: number[] = [];

  const transport: TelegramStorageTransport = {
    async verifyConnection() {
      return true;
    },
    async fetchLatestRecord(): Promise<TelegramStorageListing> {
      const sorted = [...stored].sort((a, b) => b.messageId - a.messageId);
      if (sorted.length === 0) {
        return { latest: null, olderMessageIds: [] };
      }
      const newest = sorted[0];
      return {
        latest: {
          messageId: newest.messageId,
          meta: parseTelegramCaptionMeta(newest.caption),
          payload: newest.payload,
        },
        olderMessageIds: sorted.slice(2).map((item) => item.messageId),
      };
    },
    async uploadRecord(params) {
      uploads += 1;
      const messageId = nextId++;
      stored.push({
        messageId,
        payload: params.payload,
        fileName: params.fileName,
        caption: params.caption,
      });
      return { messageId };
    },
    async deleteMessages(ids) {
      deletedIds.push(...ids);
      for (const id of ids) {
        const idx = stored.findIndex((item) => item.messageId === id);
        if (idx >= 0) stored.splice(idx, 1);
      }
    },
  };

  return {
    transport,
    stored,
    deletedIds,
    getUploads: () => uploads,
  };
}

test('caption metadata encodes and parses cleanly', () => {
  const caption = buildTelegramCaptionMeta(1700000000000, 'abcdef1234567890');
  const parsed = parseTelegramCaptionMeta(caption);
  assert.deepEqual(parsed, {
    v: 1,
    rev: 1700000000000,
    hash: 'abcdef1234567890',
  });
  assert.equal(parseTelegramCaptionMeta('unrelated message'), null);
});

test('encodeSnapshotBuffer and decodeSnapshotBuffer handle plain JSON and gzipped large snapshots', () => {
  const small = createEmptyCloudSnapshot(100);
  small.sections.stream.messages.push({
    id: 'm1',
    role: 'user',
    content: 'short note',
    createdAt: 100,
  });
  const encodedSmall = encodeSnapshotBuffer(small);
  assert.equal(encodedSmall.fileName, 'miruo-cloud-db-v1.json');
  const decodedSmall = decodeSnapshotBuffer(encodedSmall.payload);
  assert.equal(decodedSmall?.sections.stream.messages[0].content, 'short note');

  const large = createEmptyCloudSnapshot(200);
  for (let i = 0; i < 450; i++) {
    large.sections.stream.messages.push({
      id: `m_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}: ` + 'miruo persistent memory test '.repeat(4),
      createdAt: 1000 + i,
    });
  }
  const encodedLarge = encodeSnapshotBuffer(large);
  assert.equal(encodedLarge.fileName, 'miruo-cloud-db-v1.json.gz');
  const decodedLarge = decodeSnapshotBuffer(encodedLarge.payload);
  assert.equal(decodedLarge?.sections.stream.messages.length, 450);
});

test('TelegramCloudDatabase handles unconfigured state silently', async () => {
  const db = new TelegramCloudDatabase(() => null);
  const pulled = await db.pullSnapshot();
  assert.equal(pulled.configured, false);
  assert.equal(pulled.snapshot, null);

  const pushed = await db.pushSnapshot(createEmptyCloudSnapshot(10));
  assert.equal(pushed.configured, false);
  assert.equal(pushed.status, 'unconfigured');
});

test('TelegramCloudDatabase pushes, deduplicates identical snapshots, merges remote updates, and prunes old revisions', async () => {
  const mock = createMockTransport();
  const db = new TelegramCloudDatabase(() => mock.transport);

  const snap1 = createEmptyCloudSnapshot(100);
  snap1.sections.stream.updatedAt = 100;
  snap1.sections.stream.messages.push({
    id: 'm1',
    role: 'user',
    content: 'first message',
    createdAt: 100,
  });

  const push1 = await db.pushSnapshot(snap1);
  assert.equal(push1.configured, true);
  assert.equal(push1.status, 'synced');
  assert.equal(mock.getUploads(), 1);

  // Pushing identical content should be skipped cleanly
  const pushDup = await db.pushSnapshot(snap1);
  assert.equal(pushDup.status, 'unchanged');
  assert.equal(mock.getUploads(), 1);

  // Simulate another device pushing m2 only — server should merge m1 + m2
  const device2Snap = createEmptyCloudSnapshot(200);
  device2Snap.sections.stream.updatedAt = 200;
  device2Snap.sections.stream.messages.push({
    id: 'm2',
    role: 'assistant',
    content: 'second device message',
    createdAt: 200,
  });

  const push2 = await db.pushSnapshot(device2Snap);
  assert.equal(push2.status, 'synced');
  assert.deepEqual(
    push2.snapshot.sections.stream.messages.map((m) => m.id),
    ['m1', 'm2'],
  );

  // Push two more distinct revisions so pruning deletes older revisions beyond latest 2
  const snap3 = createEmptyCloudSnapshot(300);
  snap3.sections.stream.messages.push({
    id: 'm3',
    role: 'user',
    content: 'third message',
    createdAt: 300,
  });
  await db.pushSnapshot(snap3);

  const snap4 = createEmptyCloudSnapshot(400);
  snap4.sections.stream.messages.push({
    id: 'm4',
    role: 'user',
    content: 'fourth message',
    createdAt: 400,
  });
  await db.pushSnapshot(snap4);

  assert.ok(mock.deletedIds.length >= 1);

  const pulled = await db.pullSnapshot();
  assert.equal(pulled.configured, true);
  assert.deepEqual(
    pulled.snapshot?.sections.stream.messages.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4'],
  );
});

test('sanitizeTelegramError never leaks credentials and translates known Telegram errors', () => {
  const prevSession = process.env.TELEGRAM_SESSION;
  const prevHash = process.env.TELEGRAM_API_HASH;
  const prevId = process.env.TELEGRAM_API_ID;
  process.env.TELEGRAM_API_ID = '123456';
  process.env.TELEGRAM_API_HASH = 'secret_api_hash_value';
  process.env.TELEGRAM_SESSION = 'secret_session_string_value';

  try {
    const leaked = sanitizeTelegramError(
      new Error('Failed with secret_session_string_value and secret_api_hash_value'),
    );
    assert.equal(leaked.includes('secret_session_string_value'), false);
    assert.equal(leaked.includes('secret_api_hash_value'), false);

    assert.equal(
      sanitizeTelegramError(new Error('AUTH_KEY_UNREGISTERED')),
      'Telegram session is invalid or expired.',
    );
    assert.equal(
      sanitizeTelegramError(new Error('FLOOD_WAIT_30')),
      'Telegram rate limit reached; sync will retry automatically.',
    );
    assert.equal(
      sanitizeTelegramError(new Error('PEER_NOT_FOUND: Target channel missing')),
      'Configured Telegram storage channel was not found for this account.',
    );
    assert.equal(
      sanitizeTelegramError(Object.assign(new Error('Forbidden'), { errorMessage: 'CHAT_WRITE_FORBIDDEN' })),
      'Telegram account lacks access to post in the storage channel.',
    );
    assert.equal(
      sanitizeTelegramError(Object.assign(new Error('RPC'), { errorMessage: 'USER_BANNED_IN_CHANNEL' })),
      'Telegram account lacks access to post in the storage channel.',
    );
    assert.equal(
      sanitizeTelegramError(Object.assign(new Error('RPC'), { errorMessage: 'RPC_TEMP_FAILURE' })),
      'Unable to sync with Telegram cloud storage (RPC_TEMP_FAILURE).',
    );
  } finally {
    if (prevSession === undefined) delete process.env.TELEGRAM_SESSION;
    else process.env.TELEGRAM_SESSION = prevSession;
    if (prevHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = prevHash;
    if (prevId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = prevId;
  }
});

test('default storage target uses https://t.me/trustedpay1 and numeric -100 IDs still parse to PeerChannel ID', () => {
  assert.equal(DEFAULT_TELEGRAM_DB_PEER, 'https://t.me/trustedpay1');
  assert.equal(parseTelegramPeerTarget(DEFAULT_TELEGRAM_DB_PEER), 'trustedpay1');

  const parsed = parseTelegramPeerTarget('-1004327844302');
  assert.notEqual(typeof parsed, 'string');
  assert.equal(utils.getPeerId(utils.getPeer(parsed as never)), '-1004327844302');
  assert.equal(parseTelegramPeerTarget('me'), 'me');

  const prevSession = process.env.TELEGRAM_SESSION;
  const prevHash = process.env.TELEGRAM_API_HASH;
  const prevId = process.env.TELEGRAM_API_ID;
  const prevPeer = process.env.TELEGRAM_DB_PEER;
  process.env.TELEGRAM_API_ID = '123456';
  process.env.TELEGRAM_API_HASH = 'hash';
  process.env.TELEGRAM_SESSION = 'sess';
  delete process.env.TELEGRAM_DB_PEER;

  try {
    const creds = getTelegramDbCredentials();
    assert.equal(creds?.peer, 'https://t.me/trustedpay1');
  } finally {
    if (prevSession === undefined) delete process.env.TELEGRAM_SESSION;
    else process.env.TELEGRAM_SESSION = prevSession;
    if (prevHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = prevHash;
    if (prevId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = prevId;
    if (prevPeer === undefined) delete process.env.TELEGRAM_DB_PEER;
    else process.env.TELEGRAM_DB_PEER = prevPeer;
  }
});

test('matchEntityForPeerTarget resolves private Channel, migrated Chat, and safely skips min/empty entities', () => {
  const channel = new Api.Channel({
    id: returnBigInt('4327844302'),
    title: 'Miruo DB',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    accessHash: returnBigInt('998877665544'),
  });
  const resolved = matchEntityForPeerTarget(channel, '-1004327844302');
  assert.ok(resolved instanceof Api.InputPeerChannel);
  assert.equal(resolved.channelId.toString(), '4327844302');
  assert.equal(resolved.accessHash.toString(), '998877665544');

  const minChannel = new Api.Channel({
    id: returnBigInt('4327844302'),
    title: 'Miruo DB Min',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    min: true,
  });
  assert.equal(matchEntityForPeerTarget(minChannel, '-1004327844302'), null);

  const migratedChat = new Api.Chat({
    id: returnBigInt('555111'),
    title: 'Old Group',
    photo: new Api.ChatPhotoEmpty(),
    participantsCount: 1,
    date: 1700000000,
    version: 1,
    migratedTo: new Api.InputChannel({
      channelId: returnBigInt('4327844302'),
      accessHash: returnBigInt('777888999'),
    }),
  });
  const migratedResolved = matchEntityForPeerTarget(migratedChat, '-555111');
  assert.ok(migratedResolved instanceof Api.InputPeerChannel);
  assert.equal(migratedResolved.channelId.toString(), '4327844302');

  assert.equal(matchEntityForPeerTarget(new Api.ChatEmpty({ id: returnBigInt('1') }), '-1004327844302'), null);
});

test('public group/channel username normalization and resolved peer selection handle t.me/trustedpay1', () => {
  assert.equal(DEFAULT_TELEGRAM_DB_USERNAME, 'trustedpay1');
  assert.equal(extractTelegramUsernameTarget('https://t.me/trustedpay1'), 'trustedpay1');
  assert.equal(extractTelegramUsernameTarget('t.me/trustedpay1/'), 'trustedpay1');
  assert.equal(extractTelegramUsernameTarget('@trustedpay1'), 'trustedpay1');
  assert.equal(extractTelegramUsernameTarget('-1004327844302'), null);

  assert.equal(parseTelegramPeerTarget('https://t.me/trustedpay1'), 'trustedpay1');
  assert.equal(parseTelegramPeerTarget('t.me/trustedpay1'), 'trustedpay1');
  assert.equal(parseTelegramPeerTarget('@trustedpay1'), 'trustedpay1');

  const exactChannel = new Api.Channel({
    id: returnBigInt('4327844302'),
    title: 'Trusted-pay',
    username: 'trustedpay1',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    megagroup: true,
    accessHash: returnBigInt('112233445566'),
  });

  const matchedLink = matchEntityForPeerTarget(exactChannel, 'https://t.me/trustedpay1');
  assert.ok(matchedLink instanceof Api.InputPeerChannel);
  assert.equal(matchedLink.channelId.toString(), '4327844302');

  const exactSelection = selectPeerFromResolvedUsername(
    {
      peer: new Api.PeerChannel({ channelId: returnBigInt('4327844302') }),
      chats: [exactChannel],
      users: [],
    },
    '-1004327844302',
    DEFAULT_TELEGRAM_DB_USERNAME,
  );
  assert.ok(exactSelection.matchedPeer instanceof Api.InputPeerChannel);
  assert.equal(exactSelection.matchedPeer.channelId.toString(), '4327844302');

  const altChannel = new Api.Channel({
    id: returnBigInt('9876543210'),
    title: 'Paradox Storage',
    username: 'paraddb',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    accessHash: returnBigInt('5544332211'),
  });
  const fallbackSelection = selectPeerFromResolvedUsername(
    {
      peer: new Api.PeerChannel({ channelId: returnBigInt('9876543210') }),
      chats: [altChannel],
      users: [],
    },
    DEFAULT_TELEGRAM_DB_PEER,
    DEFAULT_TELEGRAM_DB_USERNAME,
  );
  assert.equal(fallbackSelection.matchedPeer, null);
  assert.ok(fallbackSelection.channelPeer instanceof Api.InputPeerChannel);
  assert.equal(fallbackSelection.channelPeer.channelId.toString(), '9876543210');

  const minResolved = selectPeerFromResolvedUsername(
    {
      peer: new Api.PeerChannel({ channelId: returnBigInt('4327844302') }),
      chats: [
        new Api.Channel({
          id: returnBigInt('4327844302'),
          title: 'Paradox Storage',
          username: 'paraddb',
          photo: new Api.ChatPhotoEmpty(),
          date: 1700000000,
          min: true,
        }),
      ],
      users: [],
    },
    DEFAULT_TELEGRAM_DB_PEER,
    DEFAULT_TELEGRAM_DB_USERNAME,
  );
  assert.equal(minResolved.matchedPeer, null);
  assert.equal(minResolved.channelPeer, null);
});

test('inspectTelegramEnvConfig detects missing vs invalid environment variables cleanly', () => {
  const prevId = process.env.TELEGRAM_API_ID;
  const prevHash = process.env.TELEGRAM_API_HASH;
  const prevSession = process.env.TELEGRAM_SESSION;
  const prevPeer = process.env.TELEGRAM_DB_PEER;

  try {
    delete process.env.TELEGRAM_API_ID;
    delete process.env.TELEGRAM_API_HASH;
    delete process.env.TELEGRAM_SESSION;
    delete process.env.TELEGRAM_DB_PEER;

    const missing = inspectTelegramEnvConfig();
    assert.equal(missing.configured, false);
    assert.equal(missing.valid, false);
    assert.deepEqual(missing.missingVars, [
      'TELEGRAM_API_ID',
      'TELEGRAM_API_HASH',
      'TELEGRAM_SESSION',
    ]);
    assert.equal(missing.targetPeer, DEFAULT_TELEGRAM_DB_PEER);

    process.env.TELEGRAM_API_ID = 'not-a-number';
    process.env.TELEGRAM_API_HASH = 'hash';
    process.env.TELEGRAM_SESSION = 'sess';
    const invalid = inspectTelegramEnvConfig();
    assert.equal(invalid.configured, true);
    assert.equal(invalid.valid, false);
    assert.deepEqual(invalid.invalidVars, ['TELEGRAM_API_ID']);

    process.env.TELEGRAM_API_ID = '123456';
    const ok = inspectTelegramEnvConfig();
    assert.equal(ok.configured, true);
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.missingVars, []);
    assert.deepEqual(ok.invalidVars, []);
  } finally {
    if (prevId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = prevId;
    if (prevHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = prevHash;
    if (prevSession === undefined) delete process.env.TELEGRAM_SESSION;
    else process.env.TELEGRAM_SESSION = prevSession;
    if (prevPeer === undefined) delete process.env.TELEGRAM_DB_PEER;
    else process.env.TELEGRAM_DB_PEER = prevPeer;
  }
});

test('classifyTelegramError classifies RPC codes cleanly and redacts secrets', () => {
  const prevHash = process.env.TELEGRAM_API_HASH;
  const prevSession = process.env.TELEGRAM_SESSION;
  process.env.TELEGRAM_API_HASH = 'secret_hash_abc';
  process.env.TELEGRAM_SESSION = 'secret_sess_xyz';

  try {
    const dup = classifyTelegramError(new Error('AUTH_KEY_DUPLICATED with secret_sess_xyz'));
    assert.equal(dup.errorCode, 'AUTH_EXPIRED');
    assert.equal(dup.message.includes('secret_sess_xyz'), false);
    assert.match(dup.recommendation, /another login/i);

    const flood = classifyTelegramError(new Error('FLOOD_WAIT_45'));
    assert.equal(flood.errorCode, 'FLOOD_WAIT');
    assert.match(flood.recommendation, /45s/);

    const net = classifyTelegramError(new Error('ECONNRESET while connecting'));
    assert.equal(net.errorCode, 'NETWORK_ERROR');

    const peer = classifyTelegramError(new Error('PEER_NOT_FOUND: missing after scan'));
    assert.equal(peer.errorCode, 'PEER_NOT_FOUND');

    const denied = classifyTelegramError(
      Object.assign(new Error('Forbidden secret_hash_abc'), { errorMessage: 'CHAT_WRITE_FORBIDDEN' }),
    );
    assert.equal(denied.errorCode, 'ACCESS_DENIED');
    assert.equal(denied.rpcCode, 'CHAT_WRITE_FORBIDDEN');
    assert.equal(denied.message.includes('secret_hash_abc'), false);
  } finally {
    if (prevHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = prevHash;
    if (prevSession === undefined) delete process.env.TELEGRAM_SESSION;
    else process.env.TELEGRAM_SESSION = prevSession;
  }
});

test('TelegramCloudDatabase.diagnose reports unconfigured, invalid config, transport failures, and healthy checks', async () => {
  const prevId = process.env.TELEGRAM_API_ID;
  const prevHash = process.env.TELEGRAM_API_HASH;
  const prevSession = process.env.TELEGRAM_SESSION;

  try {
    delete process.env.TELEGRAM_API_ID;
    delete process.env.TELEGRAM_API_HASH;
    delete process.env.TELEGRAM_SESSION;

    const unconfiguredDb = new TelegramCloudDatabase(() => null);
    const unconfReport = await unconfiguredDb.diagnose();
    assert.equal(unconfReport.ok, false);
    assert.equal(unconfReport.configured, false);
    assert.equal(unconfReport.errorCode, 'NOT_CONFIGURED');
    assert.ok((unconfReport.missingVars?.length ?? 0) >= 3);

    process.env.TELEGRAM_API_ID = 'abc';
    process.env.TELEGRAM_API_HASH = 'hash';
    process.env.TELEGRAM_SESSION = 'sess';
    const invalidReport = await unconfiguredDb.diagnose();
    assert.equal(invalidReport.ok, false);
    assert.equal(invalidReport.errorCode, 'INVALID_CONFIG');

    process.env.TELEGRAM_API_ID = '123456';
    const failingMock = createMockTransport();
    failingMock.transport.verifyConnection = async () => {
      throw new Error('PEER_NOT_FOUND: missing');
    };
    const failingDb = new TelegramCloudDatabase(() => failingMock.transport);
    const failReport = await failingDb.diagnose();
    assert.equal(failReport.ok, false);
    assert.equal(failReport.configured, true);
    assert.equal(failReport.errorCode, 'PEER_NOT_FOUND');

    const healthyMock = createMockTransport();
    const healthyDb = new TelegramCloudDatabase(() => healthyMock.transport);
    const okReport = await healthyDb.diagnose();
    assert.equal(okReport.ok, true);
    assert.equal(okReport.configured, true);
    assert.equal(okReport.errorCode, null);
  } finally {
    if (prevId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = prevId;
    if (prevHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = prevHash;
    if (prevSession === undefined) delete process.env.TELEGRAM_SESSION;
    else process.env.TELEGRAM_SESSION = prevSession;
  }
});

test('assertChannelParticipantWriteAccess validates creator, admin postMessages, broadcast subscribers, and banned users', () => {
  const broadcastChannel = new Api.Channel({
    id: returnBigInt('4327844302'),
    title: 'Paradox Storage',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    broadcast: true,
    accessHash: returnBigInt('12345'),
  });

  // Creator is allowed
  assert.doesNotThrow(() =>
    assertChannelParticipantWriteAccess(
      broadcastChannel,
      new Api.ChannelParticipantCreator({
        userId: returnBigInt('1'),
        adminRights: new Api.ChatAdminRights({ postMessages: true }),
      }),
    ),
  );

  // Admin with postMessages is allowed
  assert.doesNotThrow(() =>
    assertChannelParticipantWriteAccess(
      broadcastChannel,
      new Api.ChannelParticipantAdmin({
        userId: returnBigInt('2'),
        promotedBy: returnBigInt('1'),
        date: 1700000000,
        adminRights: new Api.ChatAdminRights({ postMessages: true }),
      }),
    ),
  );

  // Admin without postMessages in broadcast channel is denied
  assert.throws(
    () =>
      assertChannelParticipantWriteAccess(
        broadcastChannel,
        new Api.ChannelParticipantAdmin({
          userId: returnBigInt('3'),
          promotedBy: returnBigInt('1'),
          date: 1700000000,
          adminRights: new Api.ChatAdminRights({ postMessages: false }),
        }),
      ),
    /CHAT_ADMIN_REQUIRED/,
  );

  // Regular subscriber in broadcast channel is denied
  assert.throws(
    () =>
      assertChannelParticipantWriteAccess(
        broadcastChannel,
        new Api.ChannelParticipant({
          userId: returnBigInt('4'),
          date: 1700000000,
        }),
      ),
    /CHAT_WRITE_FORBIDDEN/,
  );

  // Banned participant is denied
  assert.throws(
    () =>
      assertChannelParticipantWriteAccess(
        broadcastChannel,
        new Api.ChannelParticipantBanned({
          peer: new Api.PeerUser({ userId: returnBigInt('5') }),
          kickedBy: returnBigInt('1'),
          date: 1700000000,
          bannedRights: new Api.ChatBannedRights({ untilDate: 0, sendMessages: true }),
        }),
      ),
    /USER_BANNED_IN_CHANNEL/,
  );

  const notMember = classifyTelegramError(
    Object.assign(new Error('USER_NOT_PARTICIPANT'), { errorMessage: 'USER_NOT_PARTICIPANT' }),
  );
  assert.equal(notMember.errorCode, 'ACCESS_DENIED');
  assert.equal(notMember.rpcCode, 'USER_NOT_PARTICIPANT');

  const guestSendForbidden = classifyTelegramError(
    Object.assign(new Error('CHAT_GUEST_SEND_FORBIDDEN'), { errorMessage: 'CHAT_GUEST_SEND_FORBIDDEN' }),
  );
  assert.equal(guestSendForbidden.errorCode, 'ACCESS_DENIED');
  assert.equal(guestSendForbidden.rpcCode, 'CHAT_GUEST_SEND_FORBIDDEN');

  const publicMegagroup = new Api.Channel({
    id: returnBigInt('123456789'),
    title: 'Trusted-pay',
    username: 'trustedpay1',
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    broadcast: false,
    megagroup: true,
    accessHash: returnBigInt('12345'),
    defaultBannedRights: new Api.ChatBannedRights({
      untilDate: 0,
      sendMessages: false,
    }),
  });
  assert.doesNotThrow(() =>
    assertChannelParticipantWriteAccess(
      publicMegagroup,
      new Api.ChannelParticipant({
        userId: returnBigInt('4'),
        date: 1700000000,
      }),
    ),
  );
});
