export type TelegramWingmanMode =
  | 'adaptive'
  | 'assistive'
  | 'mate'
  | 'larper'
  | 'lovely';

export type TelegramTargetRelationship =
  | 'lovely'
  | 'against'
  | 'owner_self'
  | 'neutral';

export const TELEGRAM_WINGMAN_CONFIG_STORAGE_KEY = 'miruo_telegram_wingman_config_v1';

export const DEFAULT_TELEGRAM_OWNER_HANDLES = ['Nexuss0781', 'KianRyder'] as const;

export const TELEGRAM_WINGMAN_MODE_OPTIONS: ReadonlyArray<{
  id: TelegramWingmanMode;
  label: string;
  shortDescription: string;
}> = [
  {
    id: 'adaptive',
    label: 'Adaptive',
    shortDescription: 'Auto-adapts to cue, reply tree, and target relationship',
  },
  {
    id: 'assistive',
    label: 'Assistive',
    shortDescription: 'Sharp, direct, helpful human-sounding answers',
  },
  {
    id: 'mate',
    label: 'Mate',
    shortDescription: 'Loyal wingman energy — always firmly on your side',
  },
  {
    id: 'larper',
    label: 'Larper / Ragebait',
    shortDescription: 'Funny roasts, witty banter, and strategic emojis',
  },
  {
    id: 'lovely',
    label: 'Lovely Mate',
    shortDescription: 'Warm, affectionate, protective tone for lovely targets',
  },
];

export interface TelegramWingmanConfig {
  enabled: boolean;
  stealthReplaceCue: boolean;
  defaultMode: TelegramWingmanMode;
  ownerUsernames: string[];
  lovelyTargets: string[];
  againstTargets: string[];
  customDirective: string;
}

export interface TelegramDialogSummary {
  peerId: string;
  title: string;
  username: string | null;
  kind: 'private' | 'group' | 'channel';
  unreadCount: number;
  lastMessageId: number | null;
  lastMessageText: string;
  lastMessageDate: number;
}

export interface TelegramChatMessageItem {
  id: number;
  date: number;
  text: string;
  isOutgoing: boolean;
  senderId: string;
  senderName: string;
  senderUsername: string | null;
  replyToMsgId: number | null;
  replyToTopId: number | null;
  commentsCount?: number;
  commentsOpen?: boolean;
}

export interface TelegramReplyTreeMessage {
  id: number;
  date: number;
  role: 'owner' | 'target' | 'channel_post';
  senderLabel: string;
  senderUsername: string | null;
  text: string;
  replyToMsgId: number | null;
}

export interface TelegramThreadInspection {
  peerId: string;
  peerTitle: string;
  chatKind: 'private' | 'group' | 'channel';
  targetMessageId: number;
  sendPeerId: string;
  sendPeerTitle: string;
  sendReplyToMsgId: number;
  commentsRequired: boolean;
  commentsOpen: boolean;
  commentsReason?: string;
  counterpartId: string;
  counterpartName: string;
  counterpartUsername: string | null;
  relationship: TelegramTargetRelationship;
  isolatedTree: TelegramReplyTreeMessage[];
  channelPostContext?: string | null;
}

export interface TelegramAssistantActivityItem {
  id: string;
  timestamp: number;
  peerId: string;
  peerTitle: string;
  chatKind: 'private' | 'group' | 'channel';
  cueMessageId?: number;
  targetMessageId: number;
  sentMessageId?: number;
  mode: TelegramWingmanMode;
  relationship: TelegramTargetRelationship;
  status: 'sent' | 'skipped_comments_closed' | 'skipped_unauthorized' | 'error';
  replyPreview: string;
  detail: string;
}

export function createDefaultTelegramWingmanConfig(): TelegramWingmanConfig {
  return {
    enabled: false,
    stealthReplaceCue: true,
    defaultMode: 'adaptive',
    ownerUsernames: [...DEFAULT_TELEGRAM_OWNER_HANDLES],
    lovelyTargets: [],
    againstTargets: [],
    customDirective: '',
  };
}

export function normalizeTelegramHandleList(
  raw: unknown,
  maxItems = 50,
): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    let clean = item.trim();
    if (!clean) continue;
    clean = clean.replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i, '');
    clean = clean.replace(/\/.*$/, '').trim();
    if (!clean) continue;
    const key = clean.replace(/^@/, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(clean.replace(/^@/, ''));
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeWingmanMode(raw: unknown): TelegramWingmanMode {
  if (
    raw === 'adaptive' ||
    raw === 'assistive' ||
    raw === 'mate' ||
    raw === 'larper' ||
    raw === 'lovely'
  ) {
    return raw;
  }
  return 'adaptive';
}

export function sanitizeTelegramWingmanConfig(raw: unknown): TelegramWingmanConfig {
  const defaults = createDefaultTelegramWingmanConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const owners = normalizeTelegramHandleList(obj.ownerUsernames, 12);

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : defaults.enabled,
    stealthReplaceCue:
      typeof obj.stealthReplaceCue === 'boolean'
        ? obj.stealthReplaceCue
        : defaults.stealthReplaceCue,
    defaultMode: normalizeWingmanMode(obj.defaultMode),
    ownerUsernames: owners.length > 0 ? owners : defaults.ownerUsernames,
    lovelyTargets: normalizeTelegramHandleList(obj.lovelyTargets, 60),
    againstTargets: normalizeTelegramHandleList(obj.againstTargets, 60),
    customDirective:
      typeof obj.customDirective === 'string'
        ? obj.customDirective.trim().slice(0, 600)
        : '',
  };
}

export function loadTelegramWingmanConfig(): TelegramWingmanConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return createDefaultTelegramWingmanConfig();
  }
  try {
    const raw = window.localStorage.getItem(TELEGRAM_WINGMAN_CONFIG_STORAGE_KEY);
    if (!raw) return createDefaultTelegramWingmanConfig();
    return sanitizeTelegramWingmanConfig(JSON.parse(raw));
  } catch {
    return createDefaultTelegramWingmanConfig();
  }
}

export function saveTelegramWingmanConfig(
  config: TelegramWingmanConfig,
): TelegramWingmanConfig {
  const clean = sanitizeTelegramWingmanConfig(config);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(
        TELEGRAM_WINGMAN_CONFIG_STORAGE_KEY,
        JSON.stringify(clean),
      );
    } catch {
      // Ignore storage quota failures
    }
  }
  return clean;
}
