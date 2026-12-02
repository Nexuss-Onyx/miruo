import {
  createEmptyMemorySnapshot,
  type MemoryStoreSnapshot,
} from '../memory/store.js';
import {
  buildCompactMemoryTransportSnapshot,
  DEFAULT_STREAM_SESSION_ID,
  isValidMemorySnapshot,
  mergeMemorySnapshots,
} from '../memory/transport.js';
import {
  buildCompactPueTransportSnapshot,
  createEmptyPueSnapshot,
  isValidPueSnapshot,
  mergePueSnapshots,
  type PueRepositorySnapshot,
} from '../pue/transport.js';
import { mergeRecentConnectors, sanitizeConnectorList } from './connectors.js';
import {
  createDefaultTelegramWingmanConfig,
  sanitizeTelegramWingmanConfig,
  type TelegramWingmanConfig,
} from './telegramWingmanConfig.js';
import type { ChatMessage, ThemePolarity } from './thread.js';

export const CLOUD_SYNC_SCHEMA_VERSION = 1 as const;
export const CLOUD_SYNC_META_STORAGE_KEY = 'miruo_cloud_sync_meta_v1';
export const MAX_CLOUD_SYNC_PAYLOAD_BYTES = 2_800_000;

export interface MiruoCloudSectionTimestamps {
  stream: number;
  memory: number;
  pue: number;
  preferences: number;
  connectors: number;
  telegramWingman: number;
}

export interface MiruoCloudSyncMeta {
  lastSyncedHash: string;
  lastSyncedAt: number;
  sectionUpdatedAt: MiruoCloudSectionTimestamps;
}

export interface MiruoCloudSnapshot {
  v: typeof CLOUD_SYNC_SCHEMA_VERSION;
  updatedAt: number;
  hash?: string;
  sections: {
    stream: {
      updatedAt: number;
      messages: ChatMessage[];
    };
    memory: {
      updatedAt: number;
      sessionId: string;
      snapshot: MemoryStoreSnapshot;
    };
    pue: {
      updatedAt: number;
      snapshot: PueRepositorySnapshot;
    };
    preferences: {
      updatedAt: number;
      themeOverride: ThemePolarity | null;
    };
    connectors: {
      updatedAt: number;
      userId: string;
      enabled: string[];
      recent: string[];
    };
    telegramWingman?: {
      updatedAt: number;
      config: TelegramWingmanConfig;
    };
  };
}

export function createEmptyCloudSyncMeta(): MiruoCloudSyncMeta {
  return {
    lastSyncedHash: '',
    lastSyncedAt: 0,
    sectionUpdatedAt: {
      stream: 0,
      memory: 0,
      pue: 0,
      preferences: 0,
      connectors: 0,
      telegramWingman: 0,
    },
  };
}

export function createEmptyCloudSnapshot(updatedAt = 0): MiruoCloudSnapshot {
  return {
    v: CLOUD_SYNC_SCHEMA_VERSION,
    updatedAt,
    sections: {
      stream: {
        updatedAt: 0,
        messages: [],
      },
      memory: {
        updatedAt: 0,
        sessionId: DEFAULT_STREAM_SESSION_ID,
        snapshot: createEmptyMemorySnapshot(),
      },
      pue: {
        updatedAt: 0,
        snapshot: createEmptyPueSnapshot(),
      },
      preferences: {
        updatedAt: 0,
        themeOverride: null,
      },
      connectors: {
        updatedAt: 0,
        userId: '',
        enabled: [],
        recent: [],
      },
      telegramWingman: {
        updatedAt: 0,
        config: createDefaultTelegramWingmanConfig(),
      },
    },
  };
}

function normalizeTimestamp(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeMessage(item: unknown): ChatMessage | null {
  if (!item || typeof item !== 'object') return null;
  const candidate = item as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    !candidate.id.trim() ||
    (candidate.role !== 'user' && candidate.role !== 'assistant') ||
    typeof candidate.content !== 'string' ||
    typeof candidate.createdAt !== 'number' ||
    !Number.isFinite(candidate.createdAt)
  ) {
    return null;
  }
  if (candidate.isError === true) {
    return null;
  }

  const out: ChatMessage = {
    id: candidate.id,
    role: candidate.role,
    content: candidate.content,
    createdAt: candidate.createdAt,
  };

  if (candidate.attachment && typeof candidate.attachment === 'object') {
    const att = candidate.attachment as Record<string, unknown>;
    if (typeof att.name === 'string' && typeof att.mimeType === 'string') {
      out.attachment = {
        name: att.name,
        mimeType: att.mimeType,
        data: typeof att.data === 'string' ? att.data : '',
        previewUrl: typeof att.previewUrl === 'string' ? att.previewUrl : '',
      };
    }
  }

  if (typeof candidate.listenSessionId === 'string' && candidate.listenSessionId.trim()) {
    out.listenSessionId = candidate.listenSessionId.trim();
  }

  if (Array.isArray(candidate.listenCitations) && candidate.listenCitations.length > 0) {
    out.listenCitations = candidate.listenCitations as ChatMessage['listenCitations'];
  }

  return out;
}

export function sanitizeMessagesForCloud(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, ChatMessage>();
  for (const item of raw) {
    const normalized = normalizeMessage(item);
    if (!normalized) continue;
    if (
      !normalized.content.trim() &&
      !normalized.attachment &&
      !normalized.listenSessionId
    ) {
      continue;
    }
    byId.set(normalized.id, normalized);
  }
  return Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
}

function normalizeSessionId(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim() && raw.trim().length <= 120) {
    return raw.trim();
  }
  return DEFAULT_STREAM_SESSION_ID;
}

function normalizeUserId(raw: unknown): string {
  if (typeof raw === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(raw.trim())) {
    return raw.trim();
  }
  return '';
}

function normalizeThemeOverride(raw: unknown): ThemePolarity | null {
  return raw === 'light' || raw === 'dark' ? raw : null;
}

export function sanitizeCloudSnapshot(raw: unknown): MiruoCloudSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.v !== CLOUD_SYNC_SCHEMA_VERSION) {
    return null;
  }
  if (!obj.sections || typeof obj.sections !== 'object' || Array.isArray(obj.sections)) {
    return null;
  }
  const sections = obj.sections as Record<string, unknown>;
  const streamSec =
    sections.stream && typeof sections.stream === 'object'
      ? (sections.stream as Record<string, unknown>)
      : {};
  const memorySec =
    sections.memory && typeof sections.memory === 'object'
      ? (sections.memory as Record<string, unknown>)
      : {};
  const pueSec =
    sections.pue && typeof sections.pue === 'object'
      ? (sections.pue as Record<string, unknown>)
      : {};
  const prefSec =
    sections.preferences && typeof sections.preferences === 'object'
      ? (sections.preferences as Record<string, unknown>)
      : {};
  const connSec =
    sections.connectors && typeof sections.connectors === 'object'
      ? (sections.connectors as Record<string, unknown>)
      : {};
  const wingmanSec =
    sections.telegramWingman && typeof sections.telegramWingman === 'object'
      ? (sections.telegramWingman as Record<string, unknown>)
      : {};

  const memorySnapshot = isValidMemorySnapshot(memorySec.snapshot)
    ? memorySec.snapshot
    : createEmptyMemorySnapshot();
  const pueSnapshot = isValidPueSnapshot(pueSec.snapshot)
    ? pueSec.snapshot
    : createEmptyPueSnapshot();

  const sanitized: MiruoCloudSnapshot = {
    v: CLOUD_SYNC_SCHEMA_VERSION,
    updatedAt: normalizeTimestamp(obj.updatedAt, 0),
    sections: {
      stream: {
        updatedAt: normalizeTimestamp(streamSec.updatedAt, 0),
        messages: sanitizeMessagesForCloud(streamSec.messages),
      },
      memory: {
        updatedAt: normalizeTimestamp(memorySec.updatedAt, 0),
        sessionId: normalizeSessionId(memorySec.sessionId),
        snapshot: JSON.parse(JSON.stringify(memorySnapshot)) as MemoryStoreSnapshot,
      },
      pue: {
        updatedAt: normalizeTimestamp(pueSec.updatedAt, 0),
        snapshot: JSON.parse(JSON.stringify(pueSnapshot)) as PueRepositorySnapshot,
      },
      preferences: {
        updatedAt: normalizeTimestamp(prefSec.updatedAt, 0),
        themeOverride: normalizeThemeOverride(prefSec.themeOverride),
      },
      connectors: {
        updatedAt: normalizeTimestamp(connSec.updatedAt, 0),
        userId: normalizeUserId(connSec.userId),
        enabled: sanitizeConnectorList(connSec.enabled, 100),
        recent: sanitizeConnectorList(connSec.recent, 20),
      },
      telegramWingman: {
        updatedAt: normalizeTimestamp(wingmanSec.updatedAt, 0),
        config: sanitizeTelegramWingmanConfig(wingmanSec.config),
      },
    },
  };

  sanitized.hash = computeCloudSnapshotHash(sanitized);
  return sanitized;
}

/**
 * Deterministic 64-bit hex digest (two 32-bit FNV-1a lanes) over the actual
 * persisted data payload, ignoring metadata timestamps so unchanged state
 * never triggers redundant Telegram writes.
 */
export function computeCloudSnapshotHash(snapshot: MiruoCloudSnapshot): string {
  const canonicalPayload = JSON.stringify({
    v: snapshot.v,
    messages: snapshot.sections.stream.messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      listenSessionId: m.listenSessionId ?? null,
      listenCitations: m.listenCitations ?? null,
      attachment: m.attachment
        ? {
            name: m.attachment.name,
            mimeType: m.attachment.mimeType,
            dataLen: m.attachment.data.length,
            hasPreview: Boolean(m.attachment.previewUrl),
          }
        : null,
    })),
    sessionId: snapshot.sections.memory.sessionId,
    memory: {
      experiences: Object.keys(snapshot.sections.memory.snapshot.experiences ?? {}).sort(),
      memories: Object.entries(snapshot.sections.memory.snapshot.memories ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, m]) => [id, m.version, m.updatedAt]),
      temporalNodes: Object.entries(snapshot.sections.memory.snapshot.temporalNodes ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, n]) => [id, n.version, n.updatedAt]),
      sessions: Object.entries(snapshot.sections.memory.snapshot.sessions ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, s]) => [id, s.updatedAt, s.shortTermRefs.length]),
      coreSummary: snapshot.sections.memory.snapshot.coreMemory
        ? [
            snapshot.sections.memory.snapshot.coreMemory.profileSummary,
            snapshot.sections.memory.snapshot.coreMemory.recordRefs.length,
          ]
        : null,
    },
    pue: {
      users: Object.entries(snapshot.sections.pue.snapshot.users ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([uid, u]) => [
          uid,
          u.revisionNumber,
          u.updatedAt,
          Object.keys(u.assertions ?? {}).length,
          Object.keys(u.proposals ?? {}).length,
          u.corrections?.length ?? 0,
        ]),
    },
    themeOverride: snapshot.sections.preferences.themeOverride,
    connectors: {
      userId: snapshot.sections.connectors.userId,
      enabled: snapshot.sections.connectors.enabled,
      recent: snapshot.sections.connectors.recent,
    },
    telegramWingman: sanitizeTelegramWingmanConfig(snapshot.sections.telegramWingman?.config),
  });

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonicalPayload.length; i++) {
    const code = canonicalPayload.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function hasMeaningfulCloudState(snapshot: MiruoCloudSnapshot): boolean {
  if (snapshot.sections.stream.messages.length > 0) return true;
  if (Object.keys(snapshot.sections.memory.snapshot.experiences ?? {}).length > 0) return true;
  if (Object.keys(snapshot.sections.memory.snapshot.memories ?? {}).length > 0) return true;
  if (Object.keys(snapshot.sections.memory.snapshot.temporalNodes ?? {}).length > 0) return true;
  if (Object.keys(snapshot.sections.memory.snapshot.sessions ?? {}).length > 0) return true;
  if (snapshot.sections.memory.snapshot.coreMemory) return true;
  if (Object.keys(snapshot.sections.pue.snapshot.users ?? {}).length > 0) return true;
  if (snapshot.sections.preferences.themeOverride !== null) return true;
  if (snapshot.sections.connectors.enabled.length > 0) return true;
  if (snapshot.sections.connectors.recent.length > 0) return true;
  const wing = snapshot.sections.telegramWingman?.config;
  if (
    wing &&
    (wing.enabled ||
      wing.lovelyTargets.length > 0 ||
      wing.againstTargets.length > 0 ||
      wing.defaultMode !== 'adaptive' ||
      Boolean(wing.customDirective))
  ) {
    return true;
  }
  return false;
}

function pickRichMessage(a: ChatMessage, b: ChatMessage): ChatMessage {
  const aAtt = a.attachment?.data?.length ?? 0;
  const bAtt = b.attachment?.data?.length ?? 0;
  if (bAtt > aAtt) return b;
  if (aAtt > bAtt) return a;
  const aCit = a.listenCitations?.length ?? 0;
  const bCit = b.listenCitations?.length ?? 0;
  if (bCit > aCit) return b;
  if (aCit > bCit) return a;
  return b.content.length > a.content.length ? b : a;
}

export function mergeCloudSnapshots(
  local: MiruoCloudSnapshot,
  remote: MiruoCloudSnapshot,
): MiruoCloudSnapshot {
  const mergedMessagesMap = new Map<string, ChatMessage>();
  for (const msg of remote.sections.stream.messages) {
    if (!msg.isError) {
      mergedMessagesMap.set(msg.id, msg);
    }
  }
  for (const msg of local.sections.stream.messages) {
    if (msg.isError) continue;
    const existing = mergedMessagesMap.get(msg.id);
    mergedMessagesMap.set(msg.id, existing ? pickRichMessage(existing, msg) : msg);
  }
  const mergedMessages = Array.from(mergedMessagesMap.values()).sort(
    (a, b) => a.createdAt - b.createdAt,
  );

  const mergedMemorySnapshot = mergeMemorySnapshots(
    local.sections.memory.snapshot,
    remote.sections.memory.snapshot,
  );
  const remoteMemoryNewer =
    remote.sections.memory.updatedAt > local.sections.memory.updatedAt;
  const mergedSessionId =
    remoteMemoryNewer && remote.sections.memory.sessionId
      ? remote.sections.memory.sessionId
      : local.sections.memory.sessionId || remote.sections.memory.sessionId || DEFAULT_STREAM_SESSION_ID;

  const mergedPueSnapshot = mergePueSnapshots(
    local.sections.pue.snapshot,
    remote.sections.pue.snapshot,
  );

  const remotePrefNewer =
    remote.sections.preferences.updatedAt > local.sections.preferences.updatedAt;
  const mergedThemeOverride =
    local.sections.preferences.updatedAt === 0 && remote.sections.preferences.updatedAt > 0
      ? remote.sections.preferences.themeOverride
      : remotePrefNewer
        ? remote.sections.preferences.themeOverride
        : local.sections.preferences.themeOverride;

  const localConnTs = local.sections.connectors.updatedAt;
  const remoteConnTs = remote.sections.connectors.updatedAt;
  const remoteConnNewer =
    (localConnTs === 0 && remoteConnTs > 0) || remoteConnTs > localConnTs;

  const mergedUserId =
    localConnTs === 0 && remote.sections.connectors.userId
      ? remote.sections.connectors.userId
      : remoteConnNewer && remote.sections.connectors.userId
        ? remote.sections.connectors.userId
        : local.sections.connectors.userId || remote.sections.connectors.userId;

  const mergedEnabled = remoteConnNewer
    ? [...remote.sections.connectors.enabled]
    : [...local.sections.connectors.enabled];

  const mergedRecent = remoteConnNewer
    ? mergeRecentConnectors(remote.sections.connectors.recent, local.sections.connectors.recent, 20)
    : mergeRecentConnectors(local.sections.connectors.recent, remote.sections.connectors.recent, 20);

  const localWingTs = local.sections.telegramWingman?.updatedAt ?? 0;
  const remoteWingTs = remote.sections.telegramWingman?.updatedAt ?? 0;
  const remoteWingNewer =
    (localWingTs === 0 && remoteWingTs > 0) || remoteWingTs > localWingTs;
  const mergedWingConfig = sanitizeTelegramWingmanConfig(
    remoteWingNewer
      ? remote.sections.telegramWingman?.config
      : local.sections.telegramWingman?.config ?? remote.sections.telegramWingman?.config,
  );

  const merged: MiruoCloudSnapshot = {
    v: CLOUD_SYNC_SCHEMA_VERSION,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    sections: {
      stream: {
        updatedAt: Math.max(local.sections.stream.updatedAt, remote.sections.stream.updatedAt),
        messages: mergedMessages,
      },
      memory: {
        updatedAt: Math.max(local.sections.memory.updatedAt, remote.sections.memory.updatedAt),
        sessionId: mergedSessionId,
        snapshot: mergedMemorySnapshot,
      },
      pue: {
        updatedAt: Math.max(local.sections.pue.updatedAt, remote.sections.pue.updatedAt),
        snapshot: mergedPueSnapshot,
      },
      preferences: {
        updatedAt: Math.max(
          local.sections.preferences.updatedAt,
          remote.sections.preferences.updatedAt,
        ),
        themeOverride: mergedThemeOverride,
      },
      connectors: {
        updatedAt: Math.max(localConnTs, remoteConnTs),
        userId: mergedUserId,
        enabled: sanitizeConnectorList(mergedEnabled, 100),
        recent: sanitizeConnectorList(mergedRecent, 20),
      },
      telegramWingman: {
        updatedAt: Math.max(localWingTs, remoteWingTs),
        config: mergedWingConfig,
      },
    },
  };

  merged.hash = computeCloudSnapshotHash(merged);
  return merged;
}

/**
 * Ensures the JSON payload fits comfortably inside Vercel's 4.5 MB request body limit
 * by compacting memory/PUE snapshots and stripping large inline base64 attachment payloads
 * from older messages if needed (never mutating localStorage).
 */
export function compactCloudSnapshotForTransport(
  snapshot: MiruoCloudSnapshot,
  maxBytes: number = MAX_CLOUD_SYNC_PAYLOAD_BYTES,
): MiruoCloudSnapshot {
  const cloned = JSON.parse(JSON.stringify(snapshot)) as MiruoCloudSnapshot;
  cloned.sections.memory.snapshot = buildCompactMemoryTransportSnapshot(
    cloned.sections.memory.snapshot,
    900_000,
  );
  cloned.sections.pue.snapshot = buildCompactPueTransportSnapshot(
    cloned.sections.pue.snapshot,
    450_000,
  );

  if (JSON.stringify(cloned).length <= maxBytes) {
    cloned.hash = computeCloudSnapshotHash(cloned);
    return cloned;
  }

  for (let i = 0; i < cloned.sections.stream.messages.length; i++) {
    const msg = cloned.sections.stream.messages[i];
    if (msg.attachment && (msg.attachment.data || msg.attachment.previewUrl)) {
      cloned.sections.stream.messages[i] = {
        ...msg,
        attachment: {
          name: msg.attachment.name,
          mimeType: msg.attachment.mimeType,
          data: '',
          previewUrl: '',
        },
      };
      if (JSON.stringify(cloned).length <= maxBytes) {
        break;
      }
    }
  }

  // If still over maxBytes with an extremely long chat history, keep newest turns that fit
  while (
    JSON.stringify(cloned).length > maxBytes &&
    cloned.sections.stream.messages.length > 20
  ) {
    cloned.sections.stream.messages.shift();
  }

  cloned.hash = computeCloudSnapshotHash(cloned);
  return cloned;
}

export type CloudSyncDiagnosticErrorCode =
  | 'NOT_CONFIGURED'
  | 'INVALID_CONFIG'
  | 'TIMEOUT'
  | 'AUTH_EXPIRED'
  | 'FLOOD_WAIT'
  | 'PEER_NOT_FOUND'
  | 'ACCESS_DENIED'
  | 'NETWORK_ERROR'
  | 'UNKNOWN';

export type TelegramDiagnosticStep =
  | 'config'
  | 'connect'
  | 'auth'
  | 'peer_resolve'
  | 'read_access'
  | 'write_access';

export interface TelegramDiagnosticCheck {
  step: TelegramDiagnosticStep;
  label: string;
  ok: boolean;
  durationMs: number;
  detail: string;
}

export interface TelegramDiagnosisReport {
  ok: boolean;
  configured: boolean;
  checkedAt: number;
  targetPeer: string;
  errorCode: CloudSyncDiagnosticErrorCode | null;
  rpcCode?: string | null;
  summary: string;
  recommendation: string;
  missingVars?: string[];
  scannedActiveDialogs?: number;
  scannedArchivedDialogs?: number;
  checks: TelegramDiagnosticCheck[];
}
