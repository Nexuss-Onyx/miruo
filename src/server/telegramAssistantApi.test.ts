import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiHttpError, handleTelegramAssistantRequest } from './miruoApi.js';
import {
  computeCloudSnapshotHash,
  createEmptyCloudSnapshot,
  hasMeaningfulCloudState,
  mergeCloudSnapshots,
  sanitizeCloudSnapshot,
} from '../utils/cloudSyncModel.js';
import { createDefaultTelegramWingmanConfig } from '../utils/telegramWingmanConfig.js';

test('handleTelegramAssistantRequest validates peerId, targetMessageId, replyText, and CRON_SECRET', async () => {
  await assert.rejects(
    () =>
      handleTelegramAssistantRequest({
        method: 'GET',
        query: { action: 'messages' },
      }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 400,
  );

  await assert.rejects(
    () =>
      handleTelegramAssistantRequest({
        method: 'POST',
        body: { action: 'inspect_thread', peerId: '-100123', targetMessageId: -5 },
      }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 400,
  );

  await assert.rejects(
    () =>
      handleTelegramAssistantRequest({
        method: 'POST',
        body: { action: 'send_reply', peerId: '-100123', targetMessageId: 12, replyText: '   ' },
      }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 400,
  );

  const prevCron = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'secret-test-token';
  try {
    await assert.rejects(
      () =>
        handleTelegramAssistantRequest({
          method: 'GET',
          query: { action: 'poll_cues' },
          authHeader: 'Bearer wrong-token',
        }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 401,
    );
  } finally {
    if (prevCron === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = prevCron;
    }
  }
});

test('handleTelegramAssistantRequest set_config updates Wingman targets and mode cleanly', async () => {
  const res = await handleTelegramAssistantRequest({
    method: 'POST',
    body: {
      action: 'set_config',
      config: {
        enabled: false,
        stealthReplaceCue: true,
        defaultMode: 'larper',
        ownerUsernames: ['@Nexuss0781', 'KianRyder'],
        lovelyTargets: ['@bestie'],
        againstTargets: ['https://t.me/rival_handle'],
        customDirective: 'Keep banter crisp.',
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.daemonRunning, false);
  const cfg = res.config as ReturnType<typeof createDefaultTelegramWingmanConfig>;
  assert.equal(cfg.defaultMode, 'larper');
  assert.deepEqual(cfg.ownerUsernames, ['Nexuss0781', 'KianRyder']);
  assert.deepEqual(cfg.lovelyTargets, ['bestie']);
  assert.deepEqual(cfg.againstTargets, ['rival_handle']);
});

test('CloudSync snapshot preserves and merges telegramWingman targets and mode cleanly', () => {
  const local = createEmptyCloudSnapshot(100);
  const remote = createEmptyCloudSnapshot(250);
  remote.sections.telegramWingman = {
    updatedAt: 250,
    config: {
      enabled: true,
      stealthReplaceCue: true,
      defaultMode: 'mate',
      ownerUsernames: ['Nexuss0781', 'KianRyder'],
      lovelyTargets: ['dear_friend'],
      againstTargets: ['troll_account'],
      customDirective: 'Back me up fast',
    },
  };

  const sanitizedRemote = sanitizeCloudSnapshot(remote);
  assert.ok(sanitizedRemote);
  assert.equal(hasMeaningfulCloudState(sanitizedRemote), true);

  const merged = mergeCloudSnapshots(local, sanitizedRemote);
  assert.equal(merged.sections.telegramWingman?.config.enabled, true);
  assert.equal(merged.sections.telegramWingman?.config.defaultMode, 'mate');
  assert.deepEqual(merged.sections.telegramWingman?.config.lovelyTargets, ['dear_friend']);
  assert.deepEqual(merged.sections.telegramWingman?.config.againstTargets, ['troll_account']);
  assert.ok(computeCloudSnapshotHash(merged));
});

import { Api } from 'telegram';
import { returnBigInt } from 'telegram/Helpers.js';
import {
  TelegramWingmanService,
  decideTelegramCueRoute,
  resolveCloudSnapshotIds,
  type TelegramCloudStateStore,
} from './telegramAssistant.js';
import { parseMiruoTelegramCue } from './telegramWingmanPrompt.js';
import { createEmptyMemorySnapshot } from '../memory/store.js';
import { createEmptyPueSnapshot, createEmptyUserUnderstandingState } from '../pue/transport.js';

test('decideTelegramCueRoute separates direct Miruo chat from third-party Wingman replies', () => {
  const plainCue = parseMiruoTelegramCue('merou what did I ask yesterday?');
  const wingmanCue = parseMiruoTelegramCue('mruo ragebait him');

  // Saved messages -> direct_chat
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'private',
      peerId: '1001',
      selfUserId: '1001',
      selfUsername: 'Nexuss0781',
      allowedOwners: ['Nexuss0781', 'KianRyder'],
      parsedCue: plainCue,
      replyToMsgId: null,
    }),
    { route: 'direct_chat', targetMessageId: null },
  );

  // Owner alt DM -> direct_chat unless explicit wingman reply
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'private',
      peerId: '2002',
      peerUsername: '@KianRyder',
      selfUserId: '1001',
      selfUsername: 'Nexuss0781',
      allowedOwners: ['Nexuss0781', 'KianRyder'],
      parsedCue: plainCue,
      replyToMsgId: null,
    }),
    { route: 'direct_chat', targetMessageId: null },
  );

  // Third-party DM -> wingman on latest incoming message
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'private',
      peerId: '3003',
      peerUsername: 'alex_friend',
      selfUserId: '1001',
      selfUsername: 'Nexuss0781',
      allowedOwners: ['Nexuss0781', 'KianRyder'],
      parsedCue: plainCue,
      replyToMsgId: null,
      latestIncomingPrivateMsgId: 88,
    }),
    { route: 'wingman', targetMessageId: 88 },
  );

  // Group direct chat without reply-to
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'group',
      peerId: '-100555',
      selfUserId: '1001',
      allowedOwners: ['Nexuss0781'],
      parsedCue: plainCue,
      replyToMsgId: null,
    }),
    { route: 'direct_chat', targetMessageId: null },
  );

  // Group reply to owner message without wingman directive -> direct_chat
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'group',
      peerId: '-100555',
      selfUserId: '1001',
      allowedOwners: ['Nexuss0781'],
      parsedCue: plainCue,
      replyToMsgId: 40,
      replyToFromOwner: true,
    }),
    { route: 'direct_chat', targetMessageId: 40 },
  );

  // Group reply to Miruo's own reply -> direct_chat
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'group',
      peerId: '-100555',
      selfUserId: '1001',
      allowedOwners: ['Nexuss0781'],
      parsedCue: plainCue,
      replyToMsgId: 42,
      isReplyToMiruo: true,
    }),
    { route: 'direct_chat', targetMessageId: 42 },
  );

  // Group reply to stranger or explicit wingman directive -> wingman
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'group',
      peerId: '-100555',
      selfUserId: '1001',
      allowedOwners: ['Nexuss0781'],
      parsedCue: plainCue,
      replyToMsgId: 50,
      replyToFromOwner: false,
    }),
    { route: 'wingman', targetMessageId: 50 },
  );
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'group',
      peerId: '-100555',
      selfUserId: '1001',
      allowedOwners: ['Nexuss0781'],
      parsedCue: wingmanCue,
      replyToMsgId: null,
      latestIncomingGroupMsgId: 55,
    }),
    { route: 'wingman', targetMessageId: 55 },
  );

  // Broadcast channel comment post -> wingman on post
  assert.deepEqual(
    decideTelegramCueRoute({
      chatKind: 'channel',
      peerId: '-100999',
      allowedOwners: ['Nexuss0781'],
      parsedCue: plainCue,
      replyToMsgId: 77,
    }),
    { route: 'wingman', targetMessageId: 77 },
  );
});

test('resolveCloudSnapshotIds resolves active pueUserId, sessionId, and enabledToolkits from cloud snapshot', () => {
  const snap = createEmptyCloudSnapshot(500);
  snap.sections.memory.sessionId = 'sess_web_1';
  snap.sections.connectors = {
    updatedAt: 500,
    userId: 'user_web_99',
    enabled: ['gmail', 'googlecalendar', 'GMAIL'],
    recent: [],
  };
  const pue = createEmptyPueSnapshot('user_web_99');
  pue.users.user_web_99 = createEmptyUserUnderstandingState('user_web_99', '2026-12-01T00:00:00.000Z');
  snap.sections.pue.snapshot = pue;

  const ids = resolveCloudSnapshotIds(snap);
  assert.equal(ids.sessionId, 'sess_web_1');
  assert.equal(ids.pueUserId, 'user_web_99');
  assert.equal(ids.composioUserId, 'user_web_99');
  assert.deepEqual(ids.enabledToolkits, ['gmail', 'googlecalendar']);
});

test('TelegramWingmanService shares web memory/stream in direct chat and prevents self-reply loops', async () => {
  const now = 1_760_000_000_000;
  let storedSnapshot = createEmptyCloudSnapshot(now);
  storedSnapshot.sections.memory = {
    updatedAt: now,
    sessionId: 'miruo-stream',
    snapshot: createEmptyMemorySnapshot(new Date(now).toISOString()),
  };
  storedSnapshot.sections.memory.snapshot.coreMemory = {
    profileSummary: 'User prefers concise technical answers.',
    communicationPreferences: ['concise'],
    activeGoals: [],
    activeProjects: ['Orion'],
    keyRelationships: [],
    priorityOpenLoops: [],
    recordRefs: [],
    tokenEstimate: 18,
  };
  storedSnapshot.sections.stream = {
    updatedAt: now,
    messages: [
      {
        id: 'web_u_1',
        role: 'user',
        content: 'My project codename is Orion.',
        createdAt: now - 5_000,
      },
      {
        id: 'web_a_1',
        role: 'assistant',
        content: 'Got it, I will remember Orion.',
        createdAt: now - 4_000,
      },
    ],
  };

  let pushCalls = 0;
  const mockCloudStore: TelegramCloudStateStore = {
    isConfigured: () => true,
    pullSnapshot: async () => ({ configured: true, snapshot: storedSnapshot }),
    pushSnapshot: async (snap) => {
      pushCalls += 1;
      storedSnapshot = snap;
      return { configured: true, snapshot: snap };
    },
  };

  const seenGeneratorInputs: Array<{
    userText: string;
    streamCount: number;
    coreMemory: string;
  }> = [];

  const service = new TelegramWingmanService({
    cloudStore: mockCloudStore,
    directChatGenerator: async (input) => {
      seenGeneratorInputs.push({
        userText: input.userText,
        streamCount: input.cloudSnapshot.sections.stream.messages.length,
        coreMemory: input.cloudSnapshot.sections.memory.snapshot.coreMemory?.profileSummary ?? '',
      });
      return {
        replyText: 'Orion deploy target is Node + Vercel, miruo test reply!',
        modelUsed: 'gemini-2.5-flash',
        userChatMsg: {
          id: input.userMessageId,
          role: 'user',
          content: input.userText,
          createdAt: input.userCreatedAt,
        },
        sessionId: 'miruo-stream',
        pueUserId: 'miruo-stream',
        preparedMemorySnapshot: input.cloudSnapshot.sections.memory.snapshot,
        preparedPueSnapshot: input.cloudSnapshot.sections.pue.snapshot,
      };
    },
    wingmanGenerator: async () => ({
      replyText: 'Wingman reply',
      effectiveMode: 'larper',
      modelUsed: 'gemini-2.5-flash',
    }),
    llmCaller: async (req) => {
      if (req.worker === 'experience_extractor') {
        return JSON.stringify({
          candidates: [
            {
              type: 'semantic',
              category: 'projects',
              summary: 'Project Orion deploys on Node + Vercel.',
              content: 'Project codename Orion deploy target is Node + Vercel.',
              sourceRefs: ['tg_u_1001_200'],
              importance: 0.8,
              confidence: 0.9,
            },
          ],
          resolvedLoopIds: [],
        });
      }
      return '{}';
    },
  });

  const selfUser = new Api.User({
    id: returnBigInt(1001),
    firstName: 'Nexuss',
    username: 'Nexuss0781',
    self: true,
  });
  const cueMessage = new Api.Message({
    id: 200,
    peerId: new Api.PeerUser({ userId: returnBigInt(1001) }),
    date: Math.floor(now / 1000),
    message: 'merou what was my project codename?',
    out: true,
  });
  Object.defineProperty(cueMessage, 'getSender', {
    value: async () => selfUser,
  });

  const sentPayloads: Array<{ message: string; replyTo?: number }> = [];
  let deletedIds: number[] = [];
  let nextSentId = 201;

  const mockClient = {
    getEntity: async () => selfUser,
    getMessages: async () => [],
    sendMessage: async (_peer: unknown, opts: { message: string; replyTo?: number }) => {
      sentPayloads.push(opts);
      const id = nextSentId++;
      return new Api.Message({
        id,
        peerId: new Api.PeerUser({ userId: returnBigInt(1001) }),
        date: Math.floor(now / 1000) + 1,
        message: opts.message,
        out: true,
      });
    },
    deleteMessages: async (_peer: unknown, ids: number[]) => {
      deletedIds = ids;
    },
  };

  const config = createDefaultTelegramWingmanConfig();
  config.enabled = true;
  config.stealthReplaceCue = true;

  const firstEvent = await service.processCueMessageWithClient({
    client: mockClient as never,
    self: selfUser,
    peerId: '1001',
    peerUsername: 'Nexuss0781',
    chatKind: 'private',
    peerTitle: 'Saved Messages',
    cueMessage,
    config,
  });

  assert.ok(firstEvent);
  assert.equal(firstEvent.status, 'sent');
  assert.equal(deletedIds.length, 0, 'Direct Miruo chat must NOT delete the owner prompt');
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].replyTo, 200);
  assert.equal(seenGeneratorInputs.length, 1);
  assert.equal(seenGeneratorInputs[0].userText, 'what was my project codename?');
  assert.equal(seenGeneratorInputs[0].streamCount, 2);
  assert.equal(seenGeneratorInputs[0].coreMemory, 'User prefers concise technical answers.');
  assert.equal(pushCalls, 1);
  assert.equal(storedSnapshot.sections.stream.messages.length, 4);
  assert.equal(storedSnapshot.sections.stream.messages[2].id, 'tg_u_1001_200');
  assert.equal(storedSnapshot.sections.stream.messages[3].id, 'tg_a_1001_201');
  assert.ok(Object.keys(storedSnapshot.sections.memory.snapshot.experiences).length >= 2);
  assert.ok(Object.keys(storedSnapshot.sections.memory.snapshot.memories).length >= 1);

  // Miruo's own reply containing the word "miruo" must NOT trigger a self-reply loop
  const miruoOwnReplyMsg = new Api.Message({
    id: 201,
    peerId: new Api.PeerUser({ userId: returnBigInt(1001) }),
    date: Math.floor(now / 1000) + 1,
    message: sentPayloads[0].message,
    out: true,
  });
  Object.defineProperty(miruoOwnReplyMsg, 'getSender', {
    value: async () => selfUser,
  });

  const loopEvent = await service.processCueMessageWithClient({
    client: mockClient as never,
    self: selfUser,
    peerId: '1001',
    peerUsername: 'Nexuss0781',
    chatKind: 'private',
    peerTitle: 'Saved Messages',
    cueMessage: miruoOwnReplyMsg,
    config,
  });
  assert.equal(loopEvent, null);
  assert.equal(sentPayloads.length, 1);
});

test('TelegramWingmanService shares memory into Wingman mode without polluting shared web stream', async () => {
  const now = 1_760_000_000_000;
  let storedSnapshot = createEmptyCloudSnapshot(now);
  storedSnapshot.sections.memory = {
    updatedAt: now,
    sessionId: 'miruo-stream',
    snapshot: createEmptyMemorySnapshot(new Date(now).toISOString()),
  };
  storedSnapshot.sections.memory.snapshot.coreMemory = {
    profileSummary: 'Keep banter crisp.',
    communicationPreferences: ['crisp'],
    activeGoals: [],
    activeProjects: [],
    keyRelationships: [],
    priorityOpenLoops: [],
    recordRefs: [],
    tokenEstimate: 10,
  };

  let wingmanReceivedMemory = false;
  let pushCalls = 0;

  const service = new TelegramWingmanService({
    cloudStore: {
      isConfigured: () => true,
      pullSnapshot: async () => ({ configured: true, snapshot: storedSnapshot }),
      pushSnapshot: async (snap) => {
        pushCalls += 1;
        storedSnapshot = snap;
        return { configured: true, snapshot: snap };
      },
    },
    wingmanGenerator: async (input) => {
      wingmanReceivedMemory = Boolean(input.memorySnapshot?.coreMemory?.profileSummary);
      return {
        replyText: 'nice try bro',
        effectiveMode: 'larper',
        modelUsed: 'gemini-2.5-flash',
      };
    },
  });

  const selfUser = new Api.User({
    id: returnBigInt(1001),
    firstName: 'Nexuss',
    username: 'Nexuss0781',
    self: true,
  });
  const strangerUser = new Api.User({
    id: returnBigInt(2002),
    firstName: 'Alex',
    username: 'alexx',
  });
  const groupChat = new Api.Chat({
    id: returnBigInt(555),
    title: 'Squad Chat',
    photo: new Api.ChatPhotoEmpty(),
    participantsCount: 5,
    date: Math.floor(now / 1000),
    version: 1,
  });

  const targetMsg = new Api.Message({
    id: 300,
    peerId: new Api.PeerChat({ chatId: returnBigInt(555) }),
    fromId: new Api.PeerUser({ userId: returnBigInt(2002) }),
    date: Math.floor(now / 1000),
    message: 'you could never deploy that today',
    out: false,
  });
  Object.defineProperty(targetMsg, 'getSender', { value: async () => strangerUser });

  const ownerCueMsg = new Api.Message({
    id: 301,
    peerId: new Api.PeerChat({ chatId: returnBigInt(555) }),
    fromId: new Api.PeerUser({ userId: returnBigInt(1001) }),
    date: Math.floor(now / 1000) + 1,
    message: 'mruo ragebait him',
    replyTo: new Api.MessageReplyHeader({ replyToMsgId: 300 }),
    out: true,
  });
  Object.defineProperty(ownerCueMsg, 'getSender', { value: async () => selfUser });

  const deletedIds: number[] = [];
  const sentMessages: Array<{ message: string; replyTo?: number }> = [];

  const mockClient = {
    getEntity: async (target: unknown) => {
      const s = String(target);
      if (s === '-555') return groupChat;
      return groupChat;
    },
    getMessages: async (_peer: unknown, opts: { ids?: number[]; minId?: number }) => {
      if (opts.ids?.includes(300)) return [targetMsg];
      if (opts.minId) return [];
      return [ownerCueMsg, targetMsg];
    },
    deleteMessages: async (_peer: unknown, ids: number[]) => {
      deletedIds.push(...ids);
    },
    sendMessage: async (_peer: unknown, opts: { message: string; replyTo?: number }) => {
      sentMessages.push(opts);
      return new Api.Message({
        id: 302,
        peerId: new Api.PeerChat({ chatId: returnBigInt(555) }),
        date: Math.floor(now / 1000) + 2,
        message: opts.message,
        out: true,
      });
    },
  };

  const config = createDefaultTelegramWingmanConfig();
  config.enabled = true;
  config.stealthReplaceCue = true;

  const evt = await service.processCueMessageWithClient({
    client: mockClient as never,
    self: selfUser,
    peerId: '-555',
    chatKind: 'group',
    peerTitle: 'Squad Chat',
    cueMessage: ownerCueMsg,
    config,
  });

  assert.ok(evt);
  assert.equal(evt.status, 'sent');
  assert.equal(wingmanReceivedMemory, true);
  assert.deepEqual(deletedIds, [301], 'Stealth cue cleanup should still delete pure Wingman cue');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].replyTo, 300);
  assert.equal(pushCalls, 0, 'Stranger Wingman chatter should NOT pollute shared web chat stream');
  assert.equal(storedSnapshot.sections.stream.messages.length, 0);
});

