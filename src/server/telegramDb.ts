import { gunzipSync, gzipSync } from 'node:zlib';
import { Api, Logger, TelegramClient, utils } from 'telegram';
import type { EntityLike } from 'telegram/define.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { returnBigInt } from 'telegram/Helpers.js';
import { StringSession } from 'telegram/sessions/index.js';
import { CustomFile } from 'telegram/client/uploads.js';
import {
  compactCloudSnapshotForTransport,
  computeCloudSnapshotHash,
  mergeCloudSnapshots,
  sanitizeCloudSnapshot,
  type CloudSyncDiagnosticErrorCode,
  type MiruoCloudSnapshot,
  type TelegramDiagnosisReport,
  type TelegramDiagnosticCheck,
} from '../utils/cloudSyncModel.js';

export const TELEGRAM_DB_TAG = '#MIRUO_DB_V1';
export const DEFAULT_TELEGRAM_DB_PEER = 'https://t.me/trustedpay1';
export const DEFAULT_TELEGRAM_DB_USERNAME = 'trustedpay1';
export const TELEGRAM_DB_FILENAME_JSON = 'miruo-cloud-db-v1.json';
export const TELEGRAM_DB_FILENAME_GZIP = 'miruo-cloud-db-v1.json.gz';
const GZIP_THRESHOLD_BYTES = 32_768;
const MAX_RETAINED_REVISIONS = 2;
const CONNECT_TIMEOUT_MS = 15_000;
const PEER_LOOKUP_TIMEOUT_MS = 30_000;

export interface TelegramDbCredentials {
  apiId: number;
  apiHash: string;
  session: string;
  peer: string;
}

export interface TelegramEnvInspection {
  configured: boolean;
  valid: boolean;
  targetPeer: string;
  missingVars: string[];
  invalidVars: string[];
}

export interface TelegramErrorClassification {
  errorCode: CloudSyncDiagnosticErrorCode;
  rpcCode: string | null;
  message: string;
  recommendation: string;
}

export interface TelegramCaptionMeta {
  v: number;
  rev: number;
  hash: string;
}

export interface TelegramStoredRecord {
  messageId: number;
  meta: TelegramCaptionMeta | null;
  payload: Buffer;
}

export interface TelegramStorageListing {
  latest: TelegramStoredRecord | null;
  olderMessageIds: number[];
}

export interface TelegramStorageTransport {
  fetchLatestRecord(): Promise<TelegramStorageListing>;
  uploadRecord(params: {
    payload: Buffer;
    fileName: string;
    caption: string;
  }): Promise<{ messageId: number }>;
  deleteMessages(messageIds: number[]): Promise<void>;
  verifyConnection(): Promise<boolean>;
  diagnoseConnection?(): Promise<TelegramDiagnosisReport>;
}

export function extractTelegramUsernameTarget(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const linkMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]{3,64})\/?(?:\?.*)?$/i,
  );
  if (linkMatch?.[1]) {
    return linkMatch[1];
  }

  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9_]{2,63}$/.test(withoutAt)) {
    return withoutAt;
  }

  return null;
}

export function parseTelegramPeerTarget(raw: string): EntityLike {
  const trimmed = raw.trim() || DEFAULT_TELEGRAM_DB_PEER;
  const lower = trimmed.toLowerCase();
  if (lower === 'me' || lower === 'self' || lower === 'this') {
    return 'me';
  }
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = utils.parseID(trimmed);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  const username = extractTelegramUsernameTarget(trimmed);
  if (username) {
    return username;
  }
  return trimmed;
}

export function inspectTelegramEnvConfig(): TelegramEnvInspection {
  const apiIdRaw = process.env.TELEGRAM_API_ID?.trim() ?? '';
  const apiHash = process.env.TELEGRAM_API_HASH?.trim() ?? '';
  const session = process.env.TELEGRAM_SESSION?.trim() ?? '';
  const targetPeer = process.env.TELEGRAM_DB_PEER?.trim() || DEFAULT_TELEGRAM_DB_PEER;

  const missingVars: string[] = [];
  const invalidVars: string[] = [];

  if (!apiIdRaw) {
    missingVars.push('TELEGRAM_API_ID');
  } else {
    const parsedId = Number.parseInt(apiIdRaw, 10);
    if (!Number.isFinite(parsedId) || parsedId <= 0 || String(parsedId) !== apiIdRaw) {
      invalidVars.push('TELEGRAM_API_ID');
    }
  }

  if (!apiHash) {
    missingVars.push('TELEGRAM_API_HASH');
  }
  if (!session) {
    missingVars.push('TELEGRAM_SESSION');
  }

  return {
    configured: missingVars.length === 0,
    valid: missingVars.length === 0 && invalidVars.length === 0,
    targetPeer,
    missingVars,
    invalidVars,
  };
}

export function getTelegramDbCredentials(): TelegramDbCredentials | null {
  const env = inspectTelegramEnvConfig();
  if (!env.valid) {
    return null;
  }
  const apiId = Number.parseInt(process.env.TELEGRAM_API_ID!.trim(), 10);
  return {
    apiId,
    apiHash: process.env.TELEGRAM_API_HASH!.trim(),
    session: process.env.TELEGRAM_SESSION!.trim(),
    peer: env.targetPeer,
  };
}

export function isTelegramDbConfigured(): boolean {
  return getTelegramDbCredentials() !== null;
}

export function buildTelegramCaptionMeta(rev: number, hash: string): string {
  return `${TELEGRAM_DB_TAG} ${JSON.stringify({ v: 1, rev, hash })}`;
}

export function parseTelegramCaptionMeta(
  caption: string | undefined | null,
): TelegramCaptionMeta | null {
  if (typeof caption !== 'string') return null;
  const trimmed = caption.trim();
  if (!trimmed.startsWith(TELEGRAM_DB_TAG)) return null;
  const jsonPart = trimmed.slice(TELEGRAM_DB_TAG.length).trim();
  if (!jsonPart) return null;
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.v === 'number' &&
      typeof parsed.rev === 'number' &&
      typeof parsed.hash === 'string' &&
      parsed.hash.length > 0
    ) {
      return {
        v: parsed.v,
        rev: parsed.rev,
        hash: parsed.hash,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function encodeSnapshotBuffer(snapshot: MiruoCloudSnapshot): {
  payload: Buffer;
  fileName: string;
} {
  const jsonBuf = Buffer.from(JSON.stringify(snapshot), 'utf8');
  if (jsonBuf.byteLength >= GZIP_THRESHOLD_BYTES) {
    return {
      payload: gzipSync(jsonBuf),
      fileName: TELEGRAM_DB_FILENAME_GZIP,
    };
  }
  return {
    payload: jsonBuf,
    fileName: TELEGRAM_DB_FILENAME_JSON,
  };
}

export function decodeSnapshotBuffer(payload: Buffer): MiruoCloudSnapshot | null {
  if (!payload || payload.byteLength === 0) return null;
  try {
    const isGzip =
      payload.byteLength >= 2 && payload[0] === 0x1f && payload[1] === 0x8b;
    const rawBuf = isGzip ? gunzipSync(payload) : payload;
    const parsed: unknown = JSON.parse(rawBuf.toString('utf8'));
    return sanitizeCloudSnapshot(parsed);
  } catch {
    return null;
  }
}

function redactTelegramSecrets(rawMessage: string): string {
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  const session = process.env.TELEGRAM_SESSION?.trim();
  let redacted = rawMessage;
  if (session) {
    redacted = redacted.split(session).join('[REDACTED]');
  }
  if (apiHash) {
    redacted = redacted.split(apiHash).join('[REDACTED]');
  }
  return redacted;
}

export function classifyTelegramError(err: unknown): TelegramErrorClassification {
  const rawRpc =
    err &&
    typeof err === 'object' &&
    'errorMessage' in err &&
    typeof (err as { errorMessage?: unknown }).errorMessage === 'string'
      ? (err as { errorMessage: string }).errorMessage.trim()
      : '';
  const rpcCode = rawRpc && /^[A-Z0-9_]{3,48}$/.test(rawRpc) ? rawRpc : null;

  const rawMessage =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'Telegram sync error';
  const message = redactTelegramSecrets(rawMessage);
  const combined = `${rpcCode ?? ''} ${message}`;

  if (
    /AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/i.test(
      combined,
    )
  ) {
    const isDuplicated = /AUTH_KEY_DUPLICATED/i.test(combined);
    return {
      errorCode: 'AUTH_EXPIRED',
      rpcCode,
      message: 'Telegram session is invalid or expired.',
      recommendation: isDuplicated
        ? 'Your TELEGRAM_SESSION was invalidated by another login or IP. Generate a fresh GramJS StringSession and update Vercel env vars.'
        : 'Generate a new GramJS StringSession for TELEGRAM_SESSION and redeploy.',
    };
  }
  if (/FLOOD_WAIT/i.test(combined)) {
    const waitMatch = combined.match(/FLOOD_WAIT[_ ](\d+)/i);
    const waitSeconds = waitMatch?.[1];
    return {
      errorCode: 'FLOOD_WAIT',
      rpcCode,
      message: 'Telegram rate limit reached; sync will retry automatically.',
      recommendation: waitSeconds
        ? `Telegram asked to wait ${waitSeconds}s before retrying. Changes remain saved locally and will retry automatically.`
        : 'Telegram temporarily rate-limited requests. Changes remain saved locally and will retry automatically.',
    };
  }
  if (/PEER_NOT_FOUND|Could not find the input entity/i.test(combined)) {
    return {
      errorCode: 'PEER_NOT_FOUND',
      rpcCode: rpcCode ?? 'PEER_NOT_FOUND',
      message: 'Configured Telegram storage channel was not found for this account.',
      recommendation:
        'Confirm the Telegram account used for TELEGRAM_SESSION is a member/admin of the target channel, verify the -100... channel ID, or set TELEGRAM_DB_PEER=me in Vercel to store in Saved Messages.',
    };
  }
  if (
    /CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_WRITE_FORBIDDEN|CHAT_GUEST_SEND_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHAT_SEND_DOCS_FORBIDDEN|CHAT_SEND_MEDIA_FORBIDDEN|USER_BANNED_IN_CHANNEL|CHAT_RESTRICTED|USER_NOT_PARTICIPANT/i.test(
      combined,
    )
  ) {
    return {
      errorCode: 'ACCESS_DENIED',
      rpcCode,
      message: /USER_NOT_PARTICIPANT/i.test(combined)
        ? 'Telegram account is not a member/admin of the storage channel.'
        : 'Telegram account lacks access to post in the storage channel.',
      recommendation:
        'Grant the TELEGRAM_SESSION account admin permission to post and delete messages in the storage channel, or set TELEGRAM_DB_PEER=me to store in Saved Messages.',
    };
  }
  if (/timeout/i.test(combined)) {
    return {
      errorCode: 'TIMEOUT',
      rpcCode,
      message: 'Telegram connection timed out.',
      recommendation:
        'Check network reachability to Telegram MTProto servers and retry sync.',
    };
  }
  if (/ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|Not connected|Connection closed/i.test(combined)) {
    return {
      errorCode: 'NETWORK_ERROR',
      rpcCode,
      message: 'Network interruption while reaching Telegram.',
      recommendation:
        'Retry sync in a moment. If this persists, check Vercel function logs and Telegram MTProto connectivity.',
    };
  }
  if (rpcCode) {
    return {
      errorCode: 'UNKNOWN',
      rpcCode,
      message: `Unable to sync with Telegram cloud storage (${rpcCode}).`,
      recommendation: `Telegram returned ${rpcCode}. Review channel membership and session configuration, then retry.`,
    };
  }
  return {
    errorCode: 'UNKNOWN',
    rpcCode: null,
    message: 'Unable to sync with Telegram cloud storage.',
    recommendation: 'Run diagnosis or verify TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION.',
  };
}

export function sanitizeTelegramError(err: unknown): string {
  return classifyTelegramError(err).message;
}

export function matchEntityForPeerTarget(
  entity: unknown,
  rawPeer: string,
): Api.TypeInputPeer | null {
  if (!entity || typeof entity !== 'object') return null;
  if (entity instanceof Api.ChatEmpty || entity instanceof Api.UserEmpty) {
    return null;
  }

  const normalizedTarget = rawPeer.trim();
  const lowerTarget = normalizedTarget.toLowerCase();
  const strippedChannelId = normalizedTarget.startsWith('-100')
    ? normalizedTarget.slice(4)
    : '';
  const strippedGroupId =
    normalizedTarget.startsWith('-') && !normalizedTarget.startsWith('-100')
      ? normalizedTarget.slice(1)
      : '';

  let entityPeerId = '';
  try {
    entityPeerId = utils.getPeerId(entity as never);
  } catch {
    entityPeerId = '';
  }

  const rawId =
    'id' in entity && (entity as { id?: unknown }).id !== undefined
      ? String((entity as { id: unknown }).id)
      : '';
  const username =
    'username' in entity && typeof (entity as { username?: unknown }).username === 'string'
      ? (entity as { username: string }).username.toLowerCase()
      : '';
  const targetUsername = extractTelegramUsernameTarget(normalizedTarget)?.toLowerCase() ?? '';

  const isMatch =
    (entityPeerId !== '' && entityPeerId === normalizedTarget) ||
    (strippedChannelId !== '' && rawId === strippedChannelId && !(entity instanceof Api.User)) ||
    (strippedGroupId !== '' && rawId === strippedGroupId && entity instanceof Api.Chat) ||
    (rawId !== '' && rawId === normalizedTarget) ||
    (username !== '' &&
      (lowerTarget === username ||
        lowerTarget === `@${username}` ||
        (targetUsername !== '' && targetUsername === username)));

  if (!isMatch) return null;

  if (entity instanceof Api.Chat && entity.migratedTo instanceof Api.InputChannel) {
    return new Api.InputPeerChannel({
      channelId: entity.migratedTo.channelId,
      accessHash: entity.migratedTo.accessHash,
    });
  }

  try {
    return utils.getInputPeer(entity as never);
  } catch {
    return null;
  }
}

export function selectPeerFromResolvedUsername(
  resolved: {
    peer?: Api.TypePeer;
    chats?: Api.TypeChat[];
    users?: Api.TypeUser[];
  },
  rawPeer: string,
  expectedUsername?: string,
): {
  matchedPeer: Api.TypeInputPeer | null;
  channelPeer: Api.TypeInputPeer | null;
} {
  const entities = [...(resolved.chats ?? []), ...(resolved.users ?? [])];
  for (const entity of entities) {
    const matched = matchEntityForPeerTarget(entity, rawPeer);
    if (matched) {
      return { matchedPeer: matched, channelPeer: matched };
    }
  }

  let resolvedPeerId = '';
  if (resolved.peer) {
    try {
      resolvedPeerId = utils.getPeerId(resolved.peer);
    } catch {
      resolvedPeerId = '';
    }
  }
  const cleanExpected = expectedUsername?.replace(/^@/, '').toLowerCase() ?? '';

  for (const chat of resolved.chats ?? []) {
    if (chat instanceof Api.ChatEmpty || chat instanceof Api.ChatForbidden) continue;
    let chatPeerId = '';
    try {
      chatPeerId = utils.getPeerId(chat as never);
    } catch {
      chatPeerId = '';
    }
    const chatUsername =
      'username' in chat && typeof chat.username === 'string' ? chat.username.toLowerCase() : '';
    const matchesResolved =
      (resolvedPeerId !== '' && chatPeerId === resolvedPeerId) ||
      (cleanExpected !== '' && chatUsername === cleanExpected);
    if (!matchesResolved) continue;

    try {
      const inputPeer = utils.getInputPeer(chat as never);
      return { matchedPeer: null, channelPeer: inputPeer };
    } catch {
      // Skip min/incomplete entities
    }
  }

  return { matchedPeer: null, channelPeer: null };
}

export function assertChannelParticipantWriteAccess(
  channel: unknown,
  participant: unknown,
): void {
  if (!participant || typeof participant !== 'object') {
    throw Object.assign(new Error('CHAT_WRITE_FORBIDDEN'), {
      errorMessage: 'CHAT_WRITE_FORBIDDEN',
    });
  }

  if (participant instanceof Api.ChannelParticipantCreator) {
    return;
  }

  const isBroadcast = Boolean(
    channel && typeof channel === 'object' && 'broadcast' in channel && (channel as { broadcast?: boolean }).broadcast,
  );

  if (participant instanceof Api.ChannelParticipantAdmin) {
    if (isBroadcast && !participant.adminRights?.postMessages) {
      throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), {
        errorMessage: 'CHAT_ADMIN_REQUIRED',
      });
    }
    return;
  }

  if (participant instanceof Api.ChannelParticipantBanned) {
    if (participant.bannedRights?.sendMessages || participant.bannedRights?.viewMessages) {
      throw Object.assign(new Error('USER_BANNED_IN_CHANNEL'), {
        errorMessage: 'USER_BANNED_IN_CHANNEL',
      });
    }
  }

  if (isBroadcast) {
    throw Object.assign(new Error('CHAT_WRITE_FORBIDDEN'), {
      errorMessage: 'CHAT_WRITE_FORBIDDEN',
    });
  }

  const defaultBanned =
    channel &&
    typeof channel === 'object' &&
    'defaultBannedRights' in channel &&
    (channel as { defaultBannedRights?: unknown }).defaultBannedRights &&
    typeof (channel as { defaultBannedRights?: unknown }).defaultBannedRights === 'object'
      ? ((channel as { defaultBannedRights: { sendMessages?: boolean } }).defaultBannedRights)
      : null;
  if (defaultBanned?.sendMessages) {
    throw Object.assign(new Error('CHAT_WRITE_FORBIDDEN'), {
      errorMessage: 'CHAT_WRITE_FORBIDDEN',
    });
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timeout after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

class GramJsTelegramTransport implements TelegramStorageTransport {
  private readonly creds: TelegramDbCredentials;
  private warmClient: TelegramClient | null = null;
  private cachedInputPeer: EntityLike | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(creds: TelegramDbCredentials) {
    this.creds = creds;
  }

  private createFreshClient(): TelegramClient {
    return new TelegramClient(
      new StringSession(this.creds.session),
      this.creds.apiId,
      this.creds.apiHash,
      {
        connectionRetries: 2,
        requestRetries: 2,
        retryDelay: 500,
        autoReconnect: false,
        floodSleepThreshold: 10,
        baseLogger: new Logger(LogLevel.NONE),
      },
    );
  }

  private async scanRawDialogsForPeer(
    client: TelegramClient,
    rawPeer: string,
  ): Promise<{
    peer: Api.TypeInputPeer | null;
    scannedActiveDialogs: number;
    scannedArchivedDialogs: number;
  }> {
    const folders: Array<{ folderId: number | undefined; maxPages: number; archived: boolean }> = [
      { folderId: undefined, maxPages: 50, archived: false },
      { folderId: 1, maxPages: 20, archived: true },
    ];
    let scannedActiveDialogs = 0;
    let scannedArchivedDialogs = 0;

    for (const { folderId, maxPages, archived } of folders) {
      let offsetDate = 0;
      let offsetId = 0;
      let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty();
      let excludePinned = false;

      for (let page = 0; page < maxPages; page++) {
        const result = await client.invoke(
          new Api.messages.GetDialogs({
            offsetDate,
            offsetId,
            offsetPeer,
            limit: 100,
            hash: returnBigInt(0),
            excludePinned,
            folderId,
          }),
        );

        if (result instanceof Api.messages.DialogsNotModified) {
          break;
        }

        const pageDialogCount = Array.isArray(result.dialogs) ? result.dialogs.length : 0;
        if (archived) {
          scannedArchivedDialogs += pageDialogCount;
        } else {
          scannedActiveDialogs += pageDialogCount;
        }

        const allEntities = [...(result.chats ?? []), ...(result.users ?? [])];
        for (const entity of allEntities) {
          const matched = matchEntityForPeerTarget(entity, rawPeer);
          if (matched) {
            return {
              peer: matched,
              scannedActiveDialogs,
              scannedArchivedDialogs,
            };
          }
        }

        if (!(result instanceof Api.messages.DialogsSlice) || pageDialogCount === 0) {
          break;
        }

        const entitiesByPeerId = new Map<string, Api.TypeChat | Api.TypeUser>();
        for (const entity of allEntities) {
          if (entity instanceof Api.ChatEmpty || entity instanceof Api.UserEmpty) continue;
          try {
            entitiesByPeerId.set(utils.getPeerId(entity as never), entity);
          } catch {
            // Skip entities without a peer ID
          }
        }

        const msgByKey = new Map<string, Api.Message | Api.MessageService>();
        for (const msg of result.messages ?? []) {
          if (
            (!(msg instanceof Api.Message) && !(msg instanceof Api.MessageService)) ||
            !msg.peerId
          ) {
            continue;
          }
          try {
            const pId = utils.getPeerId(msg.peerId);
            msgByKey.set(`${pId}:${msg.id}`, msg);
          } catch {
            // Skip unparseable message peers
          }
        }

        let nextOffsetFound = false;
        for (let idx = result.dialogs.length - 1; idx >= 0; idx--) {
          const dlg = result.dialogs[idx];
          if (!(dlg instanceof Api.Dialog)) continue;

          let dlgPeerId = '';
          try {
            dlgPeerId = utils.getPeerId(dlg.peer);
          } catch {
            continue;
          }

          const entity = entitiesByPeerId.get(dlgPeerId);
          const topMsg = msgByKey.get(`${dlgPeerId}:${dlg.topMessage}`);
          if (!entity || !topMsg) continue;

          let candidateOffsetPeer: Api.TypeInputPeer | null = null;
          try {
            candidateOffsetPeer = utils.getInputPeer(entity as never, true, false);
          } catch {
            candidateOffsetPeer = null;
          }
          if (!candidateOffsetPeer) continue;

          const nextDate = typeof topMsg.date === 'number' ? topMsg.date : 0;
          const nextId = typeof topMsg.id === 'number' ? topMsg.id : 0;
          if (nextDate === offsetDate && nextId === offsetId) {
            break;
          }

          offsetDate = nextDate;
          offsetId = nextId;
          offsetPeer = candidateOffsetPeer;
          excludePinned = true;
          nextOffsetFound = true;
          break;
        }

        if (!nextOffsetFound) {
          break;
        }
      }
    }

    // Also inspect inactive and admined public channels in case the target is muted/left/unlisted
    try {
      const inactive = await client.invoke(new Api.channels.GetInactiveChannels());
      for (const chat of inactive.chats ?? []) {
        const matched = matchEntityForPeerTarget(chat, rawPeer);
        if (matched) {
          return { peer: matched, scannedActiveDialogs, scannedArchivedDialogs };
        }
      }
    } catch {
      // Ignore if unavailable
    }

    try {
      const admined = await client.invoke(new Api.channels.GetAdminedPublicChannels({}));
      for (const chat of admined.chats ?? []) {
        const matched = matchEntityForPeerTarget(chat, rawPeer);
        if (matched) {
          return { peer: matched, scannedActiveDialogs, scannedArchivedDialogs };
        }
      }
    } catch {
      // Ignore if unavailable
    }

    return {
      peer: null,
      scannedActiveDialogs,
      scannedArchivedDialogs,
    };
  }

  private async resolveUsernameCandidate(
    client: TelegramClient,
    username: string,
    rawPeer: string,
  ): Promise<{
    matchedPeer: Api.TypeInputPeer | null;
    channelPeer: Api.TypeInputPeer | null;
  }> {
    const clean = extractTelegramUsernameTarget(username) ?? username.replace(/^@/, '').trim();
    if (!clean) {
      return { matchedPeer: null, channelPeer: null };
    }
    const resolved = await client.invoke(
      new Api.contacts.ResolveUsername({
        username: clean,
      }),
    );
    return selectPeerFromResolvedUsername(resolved, rawPeer, clean);
  }

  private async resolveTargetPeerWithStats(client: TelegramClient): Promise<{
    peer: EntityLike;
    scannedActiveDialogs: number;
    scannedArchivedDialogs: number;
    source: 'self' | 'cache' | 'username' | 'dialogs' | 'direct_rpc';
  }> {
    if (this.cachedInputPeer) {
      return {
        peer: this.cachedInputPeer,
        scannedActiveDialogs: 0,
        scannedArchivedDialogs: 0,
        source: 'cache',
      };
    }

    const rawPeer = this.creds.peer.trim() || DEFAULT_TELEGRAM_DB_PEER;
    const parsedTarget = parseTelegramPeerTarget(rawPeer);

    if (parsedTarget === 'me') {
      this.cachedInputPeer = 'me';
      return {
        peer: 'me',
        scannedActiveDialogs: 0,
        scannedArchivedDialogs: 0,
        source: 'self',
      };
    }

    // Check in-memory / session entity cache first without firing a doomed accessHash=0 RPC
    try {
      const cached = client.session.getInputEntity(parsedTarget);
      if (cached) {
        this.cachedInputPeer = cached;
        return {
          peer: cached,
          scannedActiveDialogs: 0,
          scannedArchivedDialogs: 0,
          source: 'cache',
        };
      }
    } catch {
      // Cold-start StringSession has no cached accessHash yet
    }

    // Username or t.me link targets can be resolved directly via Telegram's contacts resolver
    if (typeof parsedTarget === 'string') {
      try {
        const direct = await this.resolveUsernameCandidate(client, parsedTarget, parsedTarget);
        const directPeer = direct.matchedPeer ?? direct.channelPeer;
        if (directPeer) {
          this.cachedInputPeer = directPeer;
          return {
            peer: directPeer,
            scannedActiveDialogs: 0,
            scannedArchivedDialogs: 0,
            source: 'username',
          };
        }
      } catch {
        // Fall through to GramJS getInputEntity
      }

      const resolved = await client.getInputEntity(parsedTarget);
      this.cachedInputPeer = resolved;
      return {
        peer: resolved,
        scannedActiveDialogs: 0,
        scannedArchivedDialogs: 0,
        source: 'username',
      };
    }

    // For the default storage channel (-1004327844302), try resolving its public handle (@paraddb)
    // directly so accounts with 800+ dialogs or cold caches resolve immediately without a full scan.
    let publicFallbackChannel: Api.TypeInputPeer | null = null;
    if (rawPeer === DEFAULT_TELEGRAM_DB_PEER) {
      try {
        const byUsername = await this.resolveUsernameCandidate(
          client,
          DEFAULT_TELEGRAM_DB_USERNAME,
          rawPeer,
        );
        if (byUsername.matchedPeer) {
          this.cachedInputPeer = byUsername.matchedPeer;
          return {
            peer: byUsername.matchedPeer,
            scannedActiveDialogs: 0,
            scannedArchivedDialogs: 0,
            source: 'username',
          };
        }
        publicFallbackChannel = byUsername.channelPeer;
      } catch {
        // Continue to full dialog scan if public username resolution is unavailable
      }
    }

    // Numeric peer (channel/supergroup/chat): scan raw dialogs directly across active + archived folders
    const scan = await this.scanRawDialogsForPeer(client, rawPeer);
    if (scan.peer) {
      this.cachedInputPeer = scan.peer;
      return {
        peer: scan.peer,
        scannedActiveDialogs: scan.scannedActiveDialogs,
        scannedArchivedDialogs: scan.scannedArchivedDialogs,
        source: 'dialogs',
      };
    }

    try {
      const fallback = await client.getInputEntity(parsedTarget);
      this.cachedInputPeer = fallback;
      return {
        peer: fallback,
        scannedActiveDialogs: scan.scannedActiveDialogs,
        scannedArchivedDialogs: scan.scannedArchivedDialogs,
        source: 'direct_rpc',
      };
    } catch {
      if (publicFallbackChannel) {
        this.cachedInputPeer = publicFallbackChannel;
        return {
          peer: publicFallbackChannel,
          scannedActiveDialogs: scan.scannedActiveDialogs,
          scannedArchivedDialogs: scan.scannedArchivedDialogs,
          source: 'username',
        };
      }
      const err = new Error(
        `PEER_NOT_FOUND: Target channel was not found after scanning ${scan.scannedActiveDialogs} active and ${scan.scannedArchivedDialogs} archived dialogs.`,
      );
      throw Object.assign(err, {
        scannedActiveDialogs: scan.scannedActiveDialogs,
        scannedArchivedDialogs: scan.scannedArchivedDialogs,
      });
    }
  }

  private async resolveTargetPeer(client: TelegramClient): Promise<EntityLike> {
    const resolved = await this.resolveTargetPeerWithStats(client);
    return resolved.peer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTeardown(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      const client = this.warmClient;
      this.warmClient = null;
      this.cachedInputPeer = null;
      if (client) {
        void client.destroy().catch(() => {});
      }
    }, 25_000);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  private async withClient<T>(fn: (client: TelegramClient) => Promise<T>): Promise<T> {
    const isServerless = process.env.VERCEL === '1' || process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined;
    this.clearIdleTimer();

    let client = !isServerless ? this.warmClient : null;
    let ownsClient = false;

    if (!client) {
      client = this.createFreshClient();
      ownsClient = true;
    }

    try {
      if (!client.connected) {
        await withTimeout(client.connect(), CONNECT_TIMEOUT_MS, 'Telegram connect');
      }
      const authorized = await withTimeout(
        client.checkAuthorization(),
        CONNECT_TIMEOUT_MS,
        'Telegram auth check',
      );
      if (!authorized) {
        throw new Error('AUTH_KEY_UNREGISTERED');
      }

      if (!isServerless) {
        this.warmClient = client;
      }

      return await fn(client);
    } catch (err) {
      if (ownsClient || isServerless || this.warmClient === client) {
        this.warmClient = null;
        this.cachedInputPeer = null;
        await client.destroy().catch(() => {});
      }
      throw err;
    } finally {
      if (isServerless) {
        this.cachedInputPeer = null;
        await client.destroy().catch(() => {});
      } else if (this.warmClient === client) {
        this.scheduleIdleTeardown();
      }
    }
  }

  private async verifyTargetWriteAccess(
    client: TelegramClient,
    targetPeer: EntityLike,
  ): Promise<void> {
    if (targetPeer === 'me') return;

    let inputPeer: Api.TypeInputPeer;
    try {
      inputPeer = utils.getInputPeer(targetPeer as never);
    } catch {
      inputPeer = await client.getInputEntity(targetPeer);
    }

    if (inputPeer instanceof Api.InputPeerSelf || inputPeer instanceof Api.InputPeerUser) {
      return;
    }

    if (inputPeer instanceof Api.InputPeerChannel) {
      const inputChannel = new Api.InputChannel({
        channelId: inputPeer.channelId,
        accessHash: inputPeer.accessHash,
      });
      let channelsRes = await client.invoke(new Api.channels.GetChannels({ id: [inputChannel] }));
      let channelEntity = channelsRes.chats?.[0] ?? null;

      if (
        channelEntity instanceof Api.Channel &&
        channelEntity.left &&
        channelEntity.megagroup &&
        !channelEntity.broadcast &&
        !channelEntity.joinRequest
      ) {
        await client.invoke(new Api.channels.JoinChannel({ channel: inputChannel }));
        channelsRes = await client.invoke(new Api.channels.GetChannels({ id: [inputChannel] }));
        channelEntity = channelsRes.chats?.[0] ?? channelEntity;
      }

      if (channelEntity instanceof Api.Channel) {
        if (channelEntity.left) {
          throw Object.assign(new Error('USER_NOT_PARTICIPANT'), {
            errorMessage: 'USER_NOT_PARTICIPANT',
          });
        }
        if (channelEntity.creator) {
          return;
        }
        if (channelEntity.adminRights) {
          if (channelEntity.broadcast && !channelEntity.adminRights.postMessages) {
            throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), {
              errorMessage: 'CHAT_ADMIN_REQUIRED',
            });
          }
          return;
        }
        if (channelEntity.bannedRights?.sendMessages || channelEntity.bannedRights?.viewMessages) {
          throw Object.assign(new Error('USER_BANNED_IN_CHANNEL'), {
            errorMessage: 'USER_BANNED_IN_CHANNEL',
          });
        }
        if (!channelEntity.broadcast && !channelEntity.defaultBannedRights?.sendMessages) {
          return;
        }
      }

      const participantRes = await client.invoke(
        new Api.channels.GetParticipant({
          channel: inputChannel,
          participant: new Api.InputPeerSelf(),
        }),
      );
      const fallbackEntity =
        channelEntity ??
        participantRes.chats?.find((c) => !(c instanceof Api.ChatEmpty)) ??
        null;
      assertChannelParticipantWriteAccess(fallbackEntity, participantRes.participant);
    }
  }

  public async verifyConnection(): Promise<boolean> {
    return this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      await client.getMessages(targetPeer, { limit: 1 });
      await this.verifyTargetWriteAccess(client, targetPeer);
      return true;
    });
  }

  public async diagnoseConnection(): Promise<TelegramDiagnosisReport> {
    const checkedAt = Date.now();
    const targetPeer = this.creds.peer.trim() || DEFAULT_TELEGRAM_DB_PEER;
    const checks: TelegramDiagnosticCheck[] = [
      {
        step: 'config',
        label: 'Environment credentials',
        ok: true,
        durationMs: 0,
        detail: `API credentials present (target: ${targetPeer}).`,
      },
    ];

    const client = this.createFreshClient();
    let scannedActiveDialogs = 0;
    let scannedArchivedDialogs = 0;

    try {
      const tConnect = Date.now();
      try {
        await withTimeout(client.connect(), 10_000, 'Telegram connect');
        checks.push({
          step: 'connect',
          label: 'MTProto connection',
          ok: true,
          durationMs: Date.now() - tConnect,
          detail: 'Connected to Telegram MTProto datacenter.',
        });
      } catch (err) {
        const info = classifyTelegramError(err);
        checks.push({
          step: 'connect',
          label: 'MTProto connection',
          ok: false,
          durationMs: Date.now() - tConnect,
          detail: info.message,
        });
        return {
          ok: false,
          configured: true,
          checkedAt,
          targetPeer,
          errorCode: info.errorCode,
          rpcCode: info.rpcCode,
          summary: info.message,
          recommendation: info.recommendation,
          checks,
        };
      }

      const tAuth = Date.now();
      try {
        const authorized = await withTimeout(
          client.checkAuthorization(),
          10_000,
          'Telegram auth check',
        );
        if (!authorized) {
          throw new Error('AUTH_KEY_UNREGISTERED');
        }
        let accountLabel = '';
        try {
          const me = await withTimeout(client.getMe(), 5_000, 'Telegram getMe');
          if (me instanceof Api.User) {
            if (me.username) {
              accountLabel = ` (@${me.username})`;
            } else if (me.firstName) {
              accountLabel = ` (${me.firstName})`;
            }
          }
        } catch {
          // Non-fatal: keep generic authorization message
        }
        checks.push({
          step: 'auth',
          label: 'Session authorization',
          ok: true,
          durationMs: Date.now() - tAuth,
          detail: `Telegram user session is authorized${accountLabel}.`,
        });
      } catch (err) {
        const info = classifyTelegramError(err);
        checks.push({
          step: 'auth',
          label: 'Session authorization',
          ok: false,
          durationMs: Date.now() - tAuth,
          detail: info.message,
        });
        return {
          ok: false,
          configured: true,
          checkedAt,
          targetPeer,
          errorCode: info.errorCode,
          rpcCode: info.rpcCode,
          summary: info.message,
          recommendation: info.recommendation,
          checks,
        };
      }

      const tPeer = Date.now();
      let resolvedPeer: EntityLike;
      try {
        const resolved = await withTimeout(
          this.resolveTargetPeerWithStats(client),
          PEER_LOOKUP_TIMEOUT_MS,
          'Target peer lookup',
        );
        resolvedPeer = resolved.peer;
        scannedActiveDialogs = resolved.scannedActiveDialogs;
        scannedArchivedDialogs = resolved.scannedArchivedDialogs;
        checks.push({
          step: 'peer_resolve',
          label: 'Storage peer lookup',
          ok: true,
          durationMs: Date.now() - tPeer,
          detail: `Resolved target ${targetPeer} via ${resolved.source}.`,
        });
      } catch (err) {
        const extra = err as { scannedActiveDialogs?: number; scannedArchivedDialogs?: number };
        scannedActiveDialogs = extra.scannedActiveDialogs ?? 0;
        scannedArchivedDialogs = extra.scannedArchivedDialogs ?? 0;
        const info = classifyTelegramError(err);
        checks.push({
          step: 'peer_resolve',
          label: 'Storage peer lookup',
          ok: false,
          durationMs: Date.now() - tPeer,
          detail: `Target ${targetPeer} missing after scanning ${scannedActiveDialogs} active and ${scannedArchivedDialogs} archived dialogs.`,
        });
        return {
          ok: false,
          configured: true,
          checkedAt,
          targetPeer,
          errorCode: info.errorCode,
          rpcCode: info.rpcCode,
          summary: info.message,
          recommendation: info.recommendation,
          scannedActiveDialogs,
          scannedArchivedDialogs,
          checks,
        };
      }

      const tRead = Date.now();
      try {
        await withTimeout(client.getMessages(resolvedPeer, { limit: 1 }), 10_000, 'History read');
        checks.push({
          step: 'read_access',
          label: 'Channel history access',
          ok: true,
          durationMs: Date.now() - tRead,
          detail: 'Verified read access to storage channel.',
        });
      } catch (err) {
        const info = classifyTelegramError(err);
        checks.push({
          step: 'read_access',
          label: 'Channel history access',
          ok: false,
          durationMs: Date.now() - tRead,
          detail: info.message,
        });
        return {
          ok: false,
          configured: true,
          checkedAt,
          targetPeer,
          errorCode: info.errorCode,
          rpcCode: info.rpcCode,
          summary: info.message,
          recommendation: info.recommendation,
          scannedActiveDialogs,
          scannedArchivedDialogs,
          checks,
        };
      }

      const tWrite = Date.now();
      try {
        await withTimeout(
          this.verifyTargetWriteAccess(client, resolvedPeer),
          10_000,
          'Write access check',
        );
        checks.push({
          step: 'write_access',
          label: 'Channel write access',
          ok: true,
          durationMs: Date.now() - tWrite,
          detail: 'Verified permission to post snapshots in storage channel.',
        });
      } catch (err) {
        const info = classifyTelegramError(err);
        checks.push({
          step: 'write_access',
          label: 'Channel write access',
          ok: false,
          durationMs: Date.now() - tWrite,
          detail: info.message,
        });
        return {
          ok: false,
          configured: true,
          checkedAt,
          targetPeer,
          errorCode: info.errorCode,
          rpcCode: info.rpcCode,
          summary: info.message,
          recommendation: info.recommendation,
          scannedActiveDialogs,
          scannedArchivedDialogs,
          checks,
        };
      }

      return {
        ok: true,
        configured: true,
        checkedAt,
        targetPeer,
        errorCode: null,
        rpcCode: null,
        summary: 'Connected and verified with Telegram cloud storage.',
        recommendation: 'Cloud sync is healthy.',
        scannedActiveDialogs,
        scannedArchivedDialogs,
        checks,
      };
    } finally {
      await client.destroy().catch(() => {});
    }
  }

  public async fetchLatestRecord(): Promise<TelegramStorageListing> {
    return this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      const candidates = new Map<number, Api.Message>();

      // Read recent history first so newly uploaded revisions are visible immediately
      // without waiting for Telegram's search index.
      const recent = await client.getMessages(targetPeer, { limit: 20 });
      for (const msg of recent) {
        if (msg && typeof msg.id === 'number') {
          candidates.set(msg.id, msg);
        }
      }

      const hasTaggedRecent = Array.from(candidates.values()).some((msg) => {
        const text = typeof msg.message === 'string' ? msg.message : '';
        return text.trim().startsWith(TELEGRAM_DB_TAG) && Boolean(msg.media);
      });

      if (!hasTaggedRecent) {
        const searched = await client.getMessages(targetPeer, {
          search: TELEGRAM_DB_TAG,
          limit: 10,
        });
        for (const msg of searched) {
          if (msg && typeof msg.id === 'number') {
            candidates.set(msg.id, msg);
          }
        }
      }

      const tagged = Array.from(candidates.values())
        .filter((msg) => {
          const text = typeof msg.message === 'string' ? msg.message : '';
          return text.trim().startsWith(TELEGRAM_DB_TAG) && Boolean(msg.media);
        })
        .sort((a, b) => b.id - a.id);

      if (tagged.length === 0) {
        return { latest: null, olderMessageIds: [] };
      }

      let latestRecord: TelegramStoredRecord | null = null;
      const olderMessageIds: number[] = [];

      for (let i = 0; i < tagged.length; i++) {
        const msg = tagged[i];
        if (!latestRecord) {
          const downloaded = await client.downloadMedia(msg, {});
          const payload = Buffer.isBuffer(downloaded)
            ? downloaded
            : typeof downloaded === 'string'
              ? Buffer.from(downloaded, 'utf8')
              : Buffer.alloc(0);

          if (payload.byteLength > 0) {
            latestRecord = {
              messageId: msg.id,
              meta: parseTelegramCaptionMeta(msg.message),
              payload,
            };
            continue;
          }
        }
        if (i >= MAX_RETAINED_REVISIONS) {
          olderMessageIds.push(msg.id);
        }
      }

      return {
        latest: latestRecord,
        olderMessageIds,
      };
    });
  }

  public async uploadRecord(params: {
    payload: Buffer;
    fileName: string;
    caption: string;
  }): Promise<{ messageId: number }> {
    return this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      const sendOnce = async () => {
        const file = new CustomFile(params.fileName, params.payload.byteLength, '', params.payload);
        return client.sendFile(targetPeer, {
          file,
          forceDocument: true,
          caption: params.caption,
          attributes: [
            new Api.DocumentAttributeFilename({
              fileName: params.fileName,
            }),
          ],
        });
      };

      let sent: Api.Message;
      try {
        sent = await sendOnce();
      } catch (err) {
        const classified = classifyTelegramError(err);
        if (classified.errorCode === 'ACCESS_DENIED') {
          await this.verifyTargetWriteAccess(client, targetPeer);
          sent = await sendOnce();
        } else {
          throw err;
        }
      }
      return { messageId: typeof sent.id === 'number' ? sent.id : 0 };
    });
  }

  public async deleteMessages(messageIds: number[]): Promise<void> {
    if (messageIds.length === 0) return;
    await this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      await client.deleteMessages(targetPeer, messageIds, { revoke: true });
    });
  }
}

export interface CloudSyncPullResult {
  configured: boolean;
  snapshot: MiruoCloudSnapshot | null;
  rev: number;
  hash: string;
}

export interface CloudSyncPushResult {
  configured: boolean;
  status: 'synced' | 'unchanged' | 'unconfigured';
  snapshot: MiruoCloudSnapshot;
  rev: number;
  hash: string;
}

export class TelegramCloudDatabase {
  private readonly transportFactory: () => TelegramStorageTransport | null;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(transportFactory?: () => TelegramStorageTransport | null) {
    this.transportFactory =
      transportFactory ??
      (() => {
        const creds = getTelegramDbCredentials();
        return creds ? new GramJsTelegramTransport(creds) : null;
      });
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public async verify(): Promise<{ configured: boolean; ok: boolean }> {
    const transport = this.transportFactory();
    if (!transport) {
      return { configured: false, ok: false };
    }
    const ok = await transport.verifyConnection();
    return { configured: true, ok };
  }

  public async diagnose(): Promise<TelegramDiagnosisReport> {
    const checkedAt = Date.now();
    const env = inspectTelegramEnvConfig();
    if (!env.configured) {
      return {
        ok: false,
        configured: false,
        checkedAt,
        targetPeer: env.targetPeer,
        errorCode: 'NOT_CONFIGURED',
        rpcCode: null,
        summary: `Cloud sync is inactive locally (missing ${env.missingVars.join(', ')}).`,
        recommendation:
          'Configure TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION on the server to enable Telegram cloud sync.',
        missingVars: env.missingVars,
        checks: [
          {
            step: 'config',
            label: 'Environment credentials',
            ok: false,
            durationMs: 0,
            detail: `Missing: ${env.missingVars.join(', ')}`,
          },
        ],
      };
    }

    if (!env.valid) {
      return {
        ok: false,
        configured: false,
        checkedAt,
        targetPeer: env.targetPeer,
        errorCode: 'INVALID_CONFIG',
        rpcCode: null,
        summary: `Invalid Telegram configuration (${env.invalidVars.join(', ')}).`,
        recommendation: 'Ensure TELEGRAM_API_ID is a positive integer from my.telegram.org.',
        missingVars: env.invalidVars,
        checks: [
          {
            step: 'config',
            label: 'Environment credentials',
            ok: false,
            durationMs: 0,
            detail: `Invalid: ${env.invalidVars.join(', ')}`,
          },
        ],
      };
    }

    const transport = this.transportFactory();
    if (!transport) {
      return {
        ok: false,
        configured: false,
        checkedAt,
        targetPeer: env.targetPeer,
        errorCode: 'NOT_CONFIGURED',
        rpcCode: null,
        summary: 'Telegram storage transport is not configured.',
        recommendation: 'Configure TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION.',
        checks: [],
      };
    }

    if (typeof transport.diagnoseConnection === 'function') {
      return transport.diagnoseConnection();
    }

    const tStart = Date.now();
    try {
      const ok = await transport.verifyConnection();
      return {
        ok,
        configured: true,
        checkedAt,
        targetPeer: env.targetPeer,
        errorCode: ok ? null : 'UNKNOWN',
        rpcCode: null,
        summary: ok
          ? 'Connected and verified with Telegram cloud storage.'
          : 'Unable to verify Telegram cloud storage.',
        recommendation: ok ? 'Cloud sync is healthy.' : 'Retry sync or check Telegram credentials.',
        checks: [
          {
            step: 'connect',
            label: 'Telegram connection',
            ok,
            durationMs: Date.now() - tStart,
            detail: ok ? 'Verified.' : 'Verification returned false.',
          },
        ],
      };
    } catch (err) {
      const info = classifyTelegramError(err);
      return {
        ok: false,
        configured: true,
        checkedAt,
        targetPeer: env.targetPeer,
        errorCode: info.errorCode,
        rpcCode: info.rpcCode,
        summary: info.message,
        recommendation: info.recommendation,
        checks: [
          {
            step: 'connect',
            label: 'Telegram connection',
            ok: false,
            durationMs: Date.now() - tStart,
            detail: info.message,
          },
        ],
      };
    }
  }

  public async pullSnapshot(): Promise<CloudSyncPullResult> {
    const transport = this.transportFactory();
    if (!transport) {
      return { configured: false, snapshot: null, rev: 0, hash: '' };
    }

    const listing = await transport.fetchLatestRecord();
    if (!listing.latest) {
      return { configured: true, snapshot: null, rev: 0, hash: '' };
    }

    const snapshot = decodeSnapshotBuffer(listing.latest.payload);
    if (!snapshot) {
      return { configured: true, snapshot: null, rev: 0, hash: '' };
    }

    const hash = snapshot.hash || computeCloudSnapshotHash(snapshot);
    const rev = listing.latest.meta?.rev || snapshot.updatedAt || Date.now();
    return {
      configured: true,
      snapshot,
      rev,
      hash,
    };
  }

  public async pushSnapshot(incoming: MiruoCloudSnapshot): Promise<CloudSyncPushResult> {
    return this.enqueueWrite(async () => {
      const sanitizedIncoming = sanitizeCloudSnapshot(incoming);
      if (!sanitizedIncoming) {
        throw new Error('Invalid cloud sync snapshot payload.');
      }

      const transport = this.transportFactory();
      if (!transport) {
        return {
          configured: false,
          status: 'unconfigured',
          snapshot: sanitizedIncoming,
          rev: sanitizedIncoming.updatedAt,
          hash: sanitizedIncoming.hash || computeCloudSnapshotHash(sanitizedIncoming),
        };
      }

      const listing = await transport.fetchLatestRecord();
      const remoteSnapshot = listing.latest
        ? decodeSnapshotBuffer(listing.latest.payload)
        : null;

      const incomingHash =
        sanitizedIncoming.hash || computeCloudSnapshotHash(sanitizedIncoming);
      const remoteHash = remoteSnapshot
        ? remoteSnapshot.hash || computeCloudSnapshotHash(remoteSnapshot)
        : '';

      if (remoteSnapshot && remoteHash === incomingHash) {
        return {
          configured: true,
          status: 'unchanged',
          snapshot: remoteSnapshot,
          rev: listing.latest?.meta?.rev || remoteSnapshot.updatedAt,
          hash: remoteHash,
        };
      }

      const merged = remoteSnapshot
        ? mergeCloudSnapshots(sanitizedIncoming, remoteSnapshot)
        : sanitizedIncoming;
      const compacted = compactCloudSnapshotForTransport(merged);
      const finalHash = compacted.hash || computeCloudSnapshotHash(compacted);

      if (remoteSnapshot && finalHash === remoteHash) {
        return {
          configured: true,
          status: 'unchanged',
          snapshot: remoteSnapshot,
          rev: listing.latest?.meta?.rev || remoteSnapshot.updatedAt,
          hash: remoteHash,
        };
      }

      const rev = Date.now();
      compacted.updatedAt = Math.max(compacted.updatedAt, rev);
      const { payload, fileName } = encodeSnapshotBuffer(compacted);
      const caption = buildTelegramCaptionMeta(rev, finalHash);

      await transport.uploadRecord({
        payload,
        fileName,
        caption,
      });

      if (listing.olderMessageIds.length > 0) {
        await transport.deleteMessages(listing.olderMessageIds).catch(() => {
          // Best-effort cleanup of older revisions
        });
      }

      return {
        configured: true,
        status: 'synced',
        snapshot: compacted,
        rev,
        hash: finalHash,
      };
    });
  }
}

export const globalTelegramDb = new TelegramCloudDatabase();
