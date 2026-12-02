import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTelegramWingmanSystemInstruction,
  buildTelegramWingmanUserPrompt,
  isAuthorizedOwnerAccount,
  parseMiruoTelegramCue,
  resolveEffectiveWingmanMode,
  resolveTargetRelationship,
} from './telegramWingmanPrompt.js';
import { createDefaultTelegramWingmanConfig } from '../utils/telegramWingmanConfig.js';

test('isAuthorizedOwnerAccount allows only @Nexuss0781, @KianRyder, and session self while blocking strangers', () => {
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: 'Nexuss0781', isOutgoing: false }),
    true,
  );
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: '@KianRyder', isOutgoing: false }),
    true,
  );
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: 'kianryder', isOutgoing: false }),
    true,
  );
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: 'random_stranger', isOutgoing: false }),
    false,
  );
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: null, senderId: '999', selfUserId: '111', isOutgoing: false }),
    false,
  );
  assert.equal(
    isAuthorizedOwnerAccount({ senderUsername: null, senderId: '111', selfUserId: '111', isOutgoing: true }),
    true,
  );
});

test('parseMiruoTelegramCue parses modes, against-owner triggers, and stealth command flag', () => {
  const none = parseMiruoTelegramCue('just a normal message');
  assert.equal(none.triggered, false);

  const rage = parseMiruoTelegramCue('miruo ragebait him with emojis');
  assert.equal(rage.triggered, true);
  assert.equal(rage.isPureCommandCue, true);
  assert.equal(rage.modeHint, 'larper');
  assert.equal(rage.againstOwner, false);
  assert.equal(rage.cueText, 'ragebait him with emojis');

  const typoRage = parseMiruoTelegramCue('miruo regabait and joke on this');
  assert.equal(typoRage.triggered, true);
  assert.equal(typoRage.modeHint, 'larper');

  const lovely = parseMiruoTelegramCue('miruo be lovely and sweet');
  assert.equal(lovely.triggered, true);
  assert.equal(lovely.modeHint, 'lovely');

  const mate = parseMiruoTelegramCue('miruo side with me on this');
  assert.equal(mate.triggered, true);
  assert.equal(mate.modeHint, 'mate');

  const assist = parseMiruoTelegramCue('miruo help answer clearly');
  assert.equal(assist.triggered, true);
  assert.equal(assist.modeHint, 'assistive');

  const againstMe = parseMiruoTelegramCue('miruo go against me and roast me');
  assert.equal(againstMe.triggered, true);
  assert.equal(againstMe.againstOwner, true);
  assert.equal(againstMe.modeHint, 'larper');
});

test('resolveTargetRelationship and resolveEffectiveWingmanMode adapt to lovely, against, and owner cues', () => {
  assert.equal(
    resolveTargetRelationship({
      counterpartUsername: '@KianRyder',
      lovelyTargets: ['bestie'],
      againstTargets: ['rival'],
    }),
    'owner_self',
  );
  assert.equal(
    resolveTargetRelationship({
      counterpartUsername: 'https://t.me/bestie',
      lovelyTargets: ['bestie'],
      againstTargets: ['rival'],
    }),
    'lovely',
  );
  assert.equal(
    resolveTargetRelationship({
      counterpartUsername: 'rival',
      lovelyTargets: ['bestie'],
      againstTargets: ['@Rival'],
    }),
    'against',
  );

  assert.equal(
    resolveEffectiveWingmanMode({
      defaultMode: 'adaptive',
      cueModeHint: 'adaptive',
      relationship: 'lovely',
    }),
    'lovely',
  );
  assert.equal(
    resolveEffectiveWingmanMode({
      defaultMode: 'adaptive',
      cueModeHint: 'adaptive',
      relationship: 'against',
    }),
    'larper',
  );
  assert.equal(
    resolveEffectiveWingmanMode({
      defaultMode: 'adaptive',
      cueModeHint: 'assistive',
      relationship: 'against',
    }),
    'assistive',
  );
});

test('system and user prompts lock creator/private conversation privacy and isolate reply tree', () => {
  const sys = buildTelegramWingmanSystemInstruction({
    mode: 'larper',
    relationship: 'against',
    config: createDefaultTelegramWingmanConfig(),
  });
  assert.match(sys, /Tadiyos/i);
  assert.match(sys, /Nexuss/i);
  assert.match(sys, /NEVER reveal/i);
  assert.match(sys, /LARPER/i);

  const userPrompt = buildTelegramWingmanUserPrompt({
    inspection: {
      peerId: '-100123',
      peerTitle: 'Squad Chat',
      chatKind: 'group',
      targetMessageId: 50,
      sendPeerId: '-100123',
      sendPeerTitle: 'Squad Chat',
      sendReplyToMsgId: 50,
      commentsRequired: false,
      commentsOpen: true,
      counterpartId: '777',
      counterpartName: 'Alex',
      counterpartUsername: 'alexx',
      relationship: 'against',
      isolatedTree: [
        {
          id: 40,
          date: 1000,
          role: 'owner',
          senderLabel: 'Nexuss',
          senderUsername: 'Nexuss0781',
          text: 'you sure about that?',
          replyToMsgId: null,
        },
        {
          id: 50,
          date: 1005,
          role: 'target',
          senderLabel: 'Alex',
          senderUsername: 'alexx',
          text: '100% bro',
          replyToMsgId: 40,
        },
      ],
    },
    cueText: 'ragebait him funny',
  });
  assert.match(userPrompt, /Isolated Reply Tree/);
  assert.match(userPrompt, /NEVER quote or mention this instruction/);

  const promptWithSharedMemory = buildTelegramWingmanUserPrompt({
    inspection: {
      peerId: '-100123',
      peerTitle: 'Squad Chat',
      chatKind: 'group',
      targetMessageId: 50,
      sendPeerId: '-100123',
      sendPeerTitle: 'Squad Chat',
      sendReplyToMsgId: 50,
      commentsRequired: false,
      commentsOpen: true,
      counterpartId: '777',
      counterpartName: 'Alex',
      counterpartUsername: 'alexx',
      relationship: 'against',
      isolatedTree: [
        {
          id: 50,
          date: 1005,
          role: 'target',
          senderLabel: 'Alex',
          senderUsername: 'alexx',
          text: '100% bro',
          replyToMsgId: null,
        },
      ],
    },
    cueText: 'reply casually',
    sharedMemoryContext: 'User prefers concise TypeScript solutions.',
  });
  assert.match(promptWithSharedMemory, /Confidential Owner Background Context/);
  assert.match(promptWithSharedMemory, /Confidential/i);
  assert.match(promptWithSharedMemory, /concise TypeScript solutions/);
});

test('parseMiruoTelegramCue triggers on miruo, merou, meruo, mruo, and close typos without false positives', () => {
  const positives: Array<[string, string]> = [
    ['miruo what is on my schedule today', 'what is on my schedule today'],
    ['merou check my notes', 'check my notes'],
    ['meruo summarize that', 'summarize that'],
    ['mruo help me draft this', 'help me draft this'],
    ['mirou tell me', 'tell me'],
    ['miuro wait a second', 'wait a second'],
    ['mriuo quick question', 'quick question'],
    ['meuro whats next', 'whats next'],
    ['mirup check this out', 'check this out'],
    ['miryo how are we looking', 'how are we looking'],
    ['miruuuo hi there', 'hi there'],
    ['meeerou wake up', 'wake up'],
    ['@Meruo: what did I tell you earlier?', 'what did I tell you earlier?'],
    ['/mruo recall yesterday', 'recall yesterday'],
    ['hey miru! what do you think?', 'hey what do you think?'],
  ];

  for (const [input, expectedCue] of positives) {
    const parsed = parseMiruoTelegramCue(input);
    assert.equal(parsed.triggered, true, `Expected trigger for "${input}"`);
    assert.equal(parsed.cueText, expectedCue, `Unexpected stripped cue for "${input}"`);
    assert.equal(parsed.matchedTokens.length >= 1, true);
  }

  const negatives = [
    'tell me more about this',
    'that was a mere coincidence',
    'mario and luigi',
    'marco polo in the pool',
    'maria sent the file',
    'open the miro board',
    'micro optimization check',
    'macro level view',
    'metro station exit',
    'minor detail only',
    'major update deployed',
    'do not mourn too long',
    'check the menu please',
    'send a quick memo',
    '#MIRUO_DB_V1 {"v":1,"rev":123,"hash":"abc"}',
  ];

  for (const input of negatives) {
    const parsed = parseMiruoTelegramCue(input);
    assert.equal(parsed.triggered, false, `Expected NO trigger for "${input}"`);
  }

  assert.equal(parseMiruoTelegramCue('merou what do I have tomorrow?').isWingmanDirective, false);
  assert.equal(parseMiruoTelegramCue('mruo ragebait him funny').isWingmanDirective, true);
  assert.equal(parseMiruoTelegramCue('merou reply to him smartly').isWingmanDirective, true);
  assert.equal(parseMiruoTelegramCue('miruo go against me right now').isWingmanDirective, true);
});

