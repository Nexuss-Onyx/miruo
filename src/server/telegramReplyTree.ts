import type { TelegramReplyTreeMessage } from '../utils/telegramWingmanConfig.js';

export interface RawTelegramTreeMessage {
  id: number;
  date: number;
  text: string;
  isOutgoing: boolean;
  senderId: string;
  senderLabel: string;
  senderUsername: string | null;
  replyToMsgId: number | null;
  replyToTopId: number | null;
}

export interface ExtractReplyTreeOptions {
  messages: RawTelegramTreeMessage[];
  targetMessageId: number;
  chatKind: 'private' | 'group' | 'channel';
  ownerUserIds?: readonly string[];
  ownerUsernames?: readonly string[];
  counterpartId?: string | null;
  counterpartUsername?: string | null;
  channelPostId?: number | null;
  channelPostText?: string | null;
  maxMessages?: number;
}

function normalizeHandle(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^@/, '').toLowerCase();
}

export function extractIsolatedReplyTree(
  options: ExtractReplyTreeOptions,
): TelegramReplyTreeMessage[] {
  const maxMessages = options.maxMessages ?? 24;
  const ownerIds = new Set((options.ownerUserIds ?? []).filter(Boolean));
  const ownerHandles = new Set(
    (options.ownerUsernames ?? []).map(normalizeHandle).filter(Boolean),
  );
  const counterpartId = (options.counterpartId ?? '').trim();
  const counterpartHandle = normalizeHandle(options.counterpartUsername);

  const byId = new Map<number, RawTelegramTreeMessage>();
  for (const msg of options.messages) {
    if (!msg || typeof msg.id !== 'number') continue;
    byId.set(msg.id, msg);
  }

  const isOwnerMessage = (msg: RawTelegramTreeMessage): boolean => {
    if (msg.isOutgoing) return true;
    if (msg.senderId && ownerIds.has(msg.senderId)) return true;
    const h = normalizeHandle(msg.senderUsername);
    return Boolean(h && ownerHandles.has(h));
  };

  const isCounterpartMessage = (msg: RawTelegramTreeMessage): boolean => {
    if (counterpartId && msg.senderId === counterpartId) return true;
    const h = normalizeHandle(msg.senderUsername);
    return Boolean(counterpartHandle && h && h === counterpartHandle);
  };

  const isAllowedParticipant = (msg: RawTelegramTreeMessage): boolean => {
    if (msg.id === options.targetMessageId) return true;
    if (isOwnerMessage(msg) || isCounterpartMessage(msg)) return true;
    return false;
  };

  // 1. Walk upward from targetMessageId along replyToMsgId to collect direct ancestor chain
  const ancestorIds = new Set<number>();
  let cursorId: number | null = options.targetMessageId;
  let hops = 0;
  while (cursorId !== null && hops < 40) {
    if (ancestorIds.has(cursorId)) break;
    ancestorIds.add(cursorId);
    const node = byId.get(cursorId);
    if (!node || node.replyToMsgId === null) break;
    cursorId = node.replyToMsgId;
    hops += 1;
  }

  // 2. Include connected messages in the same reply tree belonging strictly to owner or counterpart
  const selectedIds = new Set<number>();
  for (const id of ancestorIds) {
    const node = byId.get(id);
    if (!node) continue;
    if (
      id === options.targetMessageId ||
      id === options.channelPostId ||
      isAllowedParticipant(node)
    ) {
      selectedIds.add(id);
    }
  }

  // Propagate downward across replies inside this branch (only owner <-> counterpart)
  let changed = true;
  let passes = 0;
  while (changed && passes < 10) {
    changed = false;
    passes += 1;
    for (const msg of byId.values()) {
      if (selectedIds.has(msg.id)) continue;
      if (!isAllowedParticipant(msg)) continue;
      if (msg.replyToMsgId !== null && selectedIds.has(msg.replyToMsgId)) {
        selectedIds.add(msg.id);
        changed = true;
      }
    }
  }

  // 3. In a 1-on-1 private chat, if there is no explicit replyTo chain yet (only the target),
  // include up to the last 6 messages between owner and counterpart up to targetMessageId
  if (
    options.chatKind === 'private' &&
    selectedIds.size <= 1
  ) {
    const privateContext = Array.from(byId.values())
      .filter(
        (m) =>
          m.id <= options.targetMessageId &&
          isAllowedParticipant(m) &&
          m.text.trim().length > 0,
      )
      .sort((a, b) => a.date - b.date || a.id - b.id)
      .slice(-6);
    for (const m of privateContext) {
      selectedIds.add(m.id);
    }
  }

  const out: TelegramReplyTreeMessage[] = [];
  for (const id of selectedIds) {
    const msg = byId.get(id);
    if (!msg) continue;
    const cleanText = msg.text.trim();
    if (!cleanText) continue;
    if (options.channelPostId && msg.id === options.channelPostId) {
      out.push({
        id: msg.id,
        date: msg.date,
        role: 'channel_post',
        senderLabel: msg.senderLabel || 'Channel',
        senderUsername: msg.senderUsername,
        text: cleanText,
        replyToMsgId: msg.replyToMsgId,
      });
      continue;
    }
    out.push({
      id: msg.id,
      date: msg.date,
      role: isOwnerMessage(msg) ? 'owner' : 'target',
      senderLabel: msg.senderLabel || (isOwnerMessage(msg) ? 'Owner' : 'Person'),
      senderUsername: msg.senderUsername,
      text: cleanText,
      replyToMsgId: msg.replyToMsgId,
    });
  }

  return out
    .sort((a, b) => a.date - b.date || a.id - b.id)
    .slice(-maxMessages);
}

export interface ChannelCommentCheckInput {
  isBroadcastChannel: boolean;
  postHasRepliesCommentsFlag?: boolean;
  hasDiscussionGroup: boolean;
  discussionPostId?: number | null;
  discussionChatLeft?: boolean;
  discussionJoinRequestRequired?: boolean;
}

export interface ChannelCommentCheckResult {
  open: boolean;
  reason?: string;
}

export function checkChannelCommentsOpen(
  input: ChannelCommentCheckInput,
): ChannelCommentCheckResult {
  if (!input.isBroadcastChannel) {
    return { open: true };
  }
  if (input.postHasRepliesCommentsFlag === false) {
    return {
      open: false,
      reason: 'Comments are disabled on this channel post.',
    };
  }
  if (!input.hasDiscussionGroup || !input.discussionPostId) {
    return {
      open: false,
      reason: 'This channel post does not have an open discussion comment section.',
    };
  }
  if (input.discussionChatLeft && input.discussionJoinRequestRequired) {
    return {
      open: false,
      reason: 'The linked comment group requires join approval before posting.',
    };
  }
  return { open: true };
}

export function assertSafeSendTarget(params: {
  targetIsBroadcastChannel: boolean;
  commentsOpen: boolean;
  sendPeerIsBroadcastChannel: boolean;
}): void {
  if (params.targetIsBroadcastChannel && !params.commentsOpen) {
    throw new Error('CHANNEL_COMMENTS_CLOSED: Channel comment section is closed.');
  }
  if (params.sendPeerIsBroadcastChannel) {
    throw new Error('CHANNEL_DIRECT_POST_BLOCKED: Writing directly to a broadcast channel is forbidden; replies must go under its comment section.');
  }
}
