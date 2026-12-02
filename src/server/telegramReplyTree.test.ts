import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSafeSendTarget,
  checkChannelCommentsOpen,
  extractIsolatedReplyTree,
  type RawTelegramTreeMessage,
} from './telegramReplyTree.js';

test('extractIsolatedReplyTree isolates ONLY the reply tree between owner and target person in a busy group', () => {
  const messages: RawTelegramTreeMessage[] = [
    {
      id: 10,
      date: 100,
      text: 'unrelated group topic from random person',
      isOutgoing: false,
      senderId: '999',
      senderLabel: 'Random Guy',
      senderUsername: 'randomguy',
      replyToMsgId: null,
      replyToTopId: null,
    },
    {
      id: 11,
      date: 110,
      text: 'hey @Nexuss0781 what do you think of my take?',
      isOutgoing: false,
      senderId: '200',
      senderLabel: 'Target Person',
      senderUsername: 'targetperson',
      replyToMsgId: null,
      replyToTopId: null,
    },
    {
      id: 12,
      date: 120,
      text: 'random interruption from someone else',
      isOutgoing: false,
      senderId: '888',
      senderLabel: 'Another Stranger',
      senderUsername: 'stranger2',
      replyToMsgId: 11,
      replyToTopId: null,
    },
    {
      id: 13,
      date: 130,
      text: 'honestly your take makes zero sense lol',
      isOutgoing: true,
      senderId: '1',
      senderLabel: 'Nexuss',
      senderUsername: 'Nexuss0781',
      replyToMsgId: 11,
      replyToTopId: null,
    },
    {
      id: 14,
      date: 140,
      text: 'nah prove me wrong then',
      isOutgoing: false,
      senderId: '200',
      senderLabel: 'Target Person',
      senderUsername: 'targetperson',
      replyToMsgId: 13,
      replyToTopId: null,
    },
    {
      id: 15,
      date: 150,
      text: 'side chatter from third party',
      isOutgoing: false,
      senderId: '999',
      senderLabel: 'Random Guy',
      senderUsername: 'randomguy',
      replyToMsgId: 14,
      replyToTopId: null,
    },
  ];

  const tree = extractIsolatedReplyTree({
    messages,
    targetMessageId: 14,
    chatKind: 'group',
    ownerUserIds: ['1'],
    ownerUsernames: ['Nexuss0781', 'KianRyder'],
    counterpartId: '200',
    counterpartUsername: 'targetperson',
  });

  assert.deepEqual(
    tree.map((m) => m.id),
    [11, 13, 14],
  );
  assert.equal(tree.some((m) => m.text.includes('random') || m.text.includes('side chatter')), false);
});

test('extractIsolatedReplyTree keeps private 1-on-1 context when target message has no replyTo parent', () => {
  const messages: RawTelegramTreeMessage[] = [
    {
      id: 1,
      date: 100,
      text: 'yo are you busy tonight?',
      isOutgoing: false,
      senderId: '500',
      senderLabel: 'Friend',
      senderUsername: 'friend',
      replyToMsgId: null,
      replyToTopId: null,
    },
    {
      id: 2,
      date: 110,
      text: 'depends what is up',
      isOutgoing: true,
      senderId: '1',
      senderLabel: 'Nexuss',
      senderUsername: 'Nexuss0781',
      replyToMsgId: null,
      replyToTopId: null,
    },
    {
      id: 3,
      date: 120,
      text: 'grabbing dinner around 8',
      isOutgoing: false,
      senderId: '500',
      senderLabel: 'Friend',
      senderUsername: 'friend',
      replyToMsgId: null,
      replyToTopId: null,
    },
  ];

  const tree = extractIsolatedReplyTree({
    messages,
    targetMessageId: 3,
    chatKind: 'private',
    ownerUserIds: ['1'],
    ownerUsernames: ['Nexuss0781'],
    counterpartId: '500',
    counterpartUsername: 'friend',
  });

  assert.deepEqual(
    tree.map((m) => m.id),
    [1, 2, 3],
  );
});

test('checkChannelCommentsOpen and assertSafeSendTarget block closed channel comments and direct channel posts', () => {
  assert.deepEqual(
    checkChannelCommentsOpen({
      isBroadcastChannel: true,
      postHasRepliesCommentsFlag: false,
      hasDiscussionGroup: false,
    }),
    { open: false, reason: 'Comments are disabled on this channel post.' },
  );

  assert.deepEqual(
    checkChannelCommentsOpen({
      isBroadcastChannel: true,
      postHasRepliesCommentsFlag: true,
      hasDiscussionGroup: true,
      discussionPostId: 404,
    }),
    { open: true },
  );

  assert.throws(
    () =>
      assertSafeSendTarget({
        targetIsBroadcastChannel: true,
        commentsOpen: false,
        sendPeerIsBroadcastChannel: false,
      }),
    /CHANNEL_COMMENTS_CLOSED/,
  );

  assert.throws(
    () =>
      assertSafeSendTarget({
        targetIsBroadcastChannel: true,
        commentsOpen: true,
        sendPeerIsBroadcastChannel: true,
      }),
    /CHANNEL_DIRECT_POST_BLOCKED/,
  );

  assert.doesNotThrow(() =>
    assertSafeSendTarget({
      targetIsBroadcastChannel: true,
      commentsOpen: true,
      sendPeerIsBroadcastChannel: false,
    }),
  );
});
