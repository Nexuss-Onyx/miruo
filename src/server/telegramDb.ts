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
  type MiruoCloudSnapshot,
} from '../utils/cloudSyncModel.js';

export const TELEGRAM_DB_TAG = '#MIRUO_DB_V1';
export const DEFAULT_TELEGRAM_DB_PEER = '-1004327844302';
export const TELEGRAM_DB_FILENAME_JSON = 'miruo-cloud-db-v1.json';
export const TELEGRAM_DB_FILENAME_GZIP = 'miruo-cloud-db-v1.json.gz';
const GZIP_THRESHOLD_BYTES = 32_768;
const MAX_RETAINED_REVISIONS = 2;
const CONNECT_TIMEOUT_MS = 15_000;

export interface TelegramDbCredentials {
  apiId: number;
  apiHash: string;
  session: string;
  peer: string;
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
  return trimmed;
}

export function getTelegramDbCredentials(): TelegramDbCredentials | null {
  const apiIdRaw = process.env.TELEGRAM_API_ID?.trim() ?? '';
  const apiHash = process.env.TELEGRAM_API_HASH?.trim() ?? '';
  const session = process.env.TELEGRAM_SESSION?.trim() ?? '';
  const peer = process.env.TELEGRAM_DB_PEER?.trim() || DEFAULT_TELEGRAM_DB_PEER;

  if (!apiIdRaw || !apiHash || !session) {
    return null;
  }

  const apiId = Number.parseInt(apiIdRaw, 10);
  if (!Number.isFinite(apiId) || apiId <= 0 || String(apiId) !== apiIdRaw) {
    return null;
  }

  return {
    apiId,
    apiHash,
    session,
    peer,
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

export function sanitizeTelegramError(err: unknown): string {
  const creds = getTelegramDbCredentials();
  const rpcCode =
    err &&
    typeof err === 'object' &&
    'errorMessage' in err &&
    typeof (err as { errorMessage?: unknown }).errorMessage === 'string'
      ? (err as { errorMessage: string }).errorMessage.trim()
      : '';

  let message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'Telegram sync error';

  if (creds?.session) {
    message = message.split(creds.session).join('[REDACTED]');
  }
  if (creds?.apiHash) {
    message = message.split(creds.apiHash).join('[REDACTED]');
  }

  const combined = `${rpcCode} ${message}`;

  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i.test(combined)) {
    return 'Telegram session is invalid or expired.';
  }
  if (/FLOOD_WAIT/i.test(combined)) {
    return 'Telegram rate limit reached; sync will retry automatically.';
  }
  if (/PEER_NOT_FOUND|Could not find the input entity/i.test(combined)) {
    return 'Configured Telegram storage channel was not found for this account.';
  }
  if (
    /CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHAT_SEND_DOCS_FORBIDDEN/i.test(
      combined,
    )
  ) {
    return 'Telegram account lacks access to post in the storage channel.';
  }
  if (/timeout/i.test(combined)) {
    return 'Telegram connection timed out.';
  }
  if (rpcCode && /^[A-Z0-9_]{3,48}$/.test(rpcCode)) {
    return `Unable to sync with Telegram cloud storage (${rpcCode}).`;
  }
  return 'Unable to sync with Telegram cloud storage.';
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

  const isMatch =
    (entityPeerId !== '' && entityPeerId === normalizedTarget) ||
    (strippedChannelId !== '' && rawId === strippedChannelId && !(entity instanceof Api.User)) ||
    (strippedGroupId !== '' && rawId === strippedGroupId && entity instanceof Api.Chat) ||
    (rawId !== '' && rawId === normalizedTarget) ||
    (username !== '' && (lowerTarget === username || lowerTarget === `@${username}`));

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

  private async scanRawDialogsForPeer(
    client: TelegramClient,
    rawPeer: string,
  ): Promise<Api.TypeInputPeer | null> {
    const folders: Array<{ folderId: number | undefined; maxPages: number }> = [
      { folderId: undefined, maxPages: 8 },
      { folderId: 1, maxPages: 4 },
    ];

    for (const { folderId, maxPages } of folders) {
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

        const allEntities = [...(result.chats ?? []), ...(result.users ?? [])];
        for (const entity of allEntities) {
          const matched = matchEntityForPeerTarget(entity, rawPeer);
          if (matched) {
            return matched;
          }
        }

        if (!(result instanceof Api.messages.DialogsSlice) || result.dialogs.length === 0) {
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

        const msgByKey = new Map<string, Api.Message>();
        for (const msg of result.messages ?? []) {
          if (!(msg instanceof Api.Message) || !msg.peerId) continue;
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
        if (matched) return matched;
      }
    } catch {
      // Ignore if unavailable
    }

    try {
      const admined = await client.invoke(new Api.channels.GetAdminedPublicChannels({}));
      for (const chat of admined.chats ?? []) {
        const matched = matchEntityForPeerTarget(chat, rawPeer);
        if (matched) return matched;
      }
    } catch {
      // Ignore if unavailable
    }

    return null;
  }

  private async resolveTargetPeer(client: TelegramClient): Promise<EntityLike> {
    if (this.cachedInputPeer) {
      return this.cachedInputPeer;
    }

    const rawPeer = this.creds.peer.trim() || DEFAULT_TELEGRAM_DB_PEER;
    const parsedTarget = parseTelegramPeerTarget(rawPeer);

    if (parsedTarget === 'me') {
      this.cachedInputPeer = 'me';
      return 'me';
    }

    // Check in-memory / session entity cache first without firing a doomed accessHash=0 RPC
    try {
      const cached = client.session.getInputEntity(parsedTarget);
      if (cached) {
        this.cachedInputPeer = cached;
        return cached;
      }
    } catch {
      // Cold-start StringSession has no cached accessHash yet
    }

    // Username or invite targets can be resolved directly via Telegram's contacts resolver
    if (typeof parsedTarget === 'string') {
      const resolved = await client.getInputEntity(parsedTarget);
      this.cachedInputPeer = resolved;
      return resolved;
    }

    // Numeric peer (channel/supergroup/chat): scan raw dialogs directly across active + archived folders
    const fromDialogs = await this.scanRawDialogsForPeer(client, rawPeer);
    if (fromDialogs) {
      this.cachedInputPeer = fromDialogs;
      return fromDialogs;
    }

    try {
      const fallback = await client.getInputEntity(parsedTarget);
      this.cachedInputPeer = fallback;
      return fallback;
    } catch {
      throw new Error('PEER_NOT_FOUND: Target channel was not found in Telegram dialogs.');
    }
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
      client = new TelegramClient(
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

  public async verifyConnection(): Promise<boolean> {
    return this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      await client.getMessages(targetPeer, { limit: 1 });
      return true;
    });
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
      const file = new CustomFile(params.fileName, params.payload.byteLength, '', params.payload);
      const sent = await client.sendFile(targetPeer, {
        file,
        forceDocument: true,
        caption: params.caption,
        attributes: [
          new Api.DocumentAttributeFilename({
            fileName: params.fileName,
          }),
        ],
      });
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
