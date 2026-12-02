import { gunzipSync, gzipSync } from 'node:zlib';
import { Api, Logger, TelegramClient, utils } from 'telegram';
import type { EntityLike } from 'telegram/define.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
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
  let message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'Telegram sync error';

  if (creds?.session) {
    message = message.split(creds.session).join('[REDACTED]');
  }
  if (creds?.apiHash) {
    message = message.split(creds.apiHash).join('[REDACTED]');
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i.test(message)) {
    return 'Telegram session is invalid or expired.';
  }
  if (/FLOOD_WAIT/i.test(message)) {
    return 'Telegram rate limit reached; sync will retry automatically.';
  }
  if (/timeout/i.test(message)) {
    return 'Telegram connection timed out.';
  }
  return 'Unable to sync with Telegram cloud storage.';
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

    try {
      const resolved = await client.getInputEntity(parsedTarget);
      this.cachedInputPeer = resolved;
      return resolved;
    } catch {
      // Cold-start StringSession has no cached accessHash for private channels/groups;
      // load dialogs so GramJS receives the channel/chat accessHash from Telegram.
    }

    const dialogs = await client.getDialogs({ limit: 150 });
    const strippedChannelId = rawPeer.startsWith('-100') ? rawPeer.slice(4) : '';
    for (const dialog of dialogs) {
      if (!dialog.entity) continue;
      const peerId = utils.getPeerId(dialog.entity);
      const dialogId = dialog.id?.toString();
      const entityId =
        'id' in dialog.entity && dialog.entity.id !== undefined
          ? dialog.entity.id.toString()
          : '';
      if (
        peerId === rawPeer ||
        dialogId === rawPeer ||
        (strippedChannelId && entityId === strippedChannelId)
      ) {
        const inputPeer = utils.getInputPeer(dialog.entity);
        this.cachedInputPeer = inputPeer;
        return inputPeer;
      }
    }

    const fallback = await client.getInputEntity(parsedTarget);
    this.cachedInputPeer = fallback;
    return fallback;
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
      const authorized = await client.checkAuthorization();
      if (!authorized) return false;
      await this.resolveTargetPeer(client);
      return true;
    });
  }

  public async fetchLatestRecord(): Promise<TelegramStorageListing> {
    return this.withClient(async (client) => {
      const targetPeer = await this.resolveTargetPeer(client);
      const searched = await client.getMessages(targetPeer, {
        search: TELEGRAM_DB_TAG,
        limit: 10,
      });

      const candidates = new Map<number, Api.Message>();
      for (const msg of searched) {
        if (msg && typeof msg.id === 'number') {
          candidates.set(msg.id, msg);
        }
      }

      if (candidates.size === 0) {
        const recent = await client.getMessages(targetPeer, { limit: 20 });
        for (const msg of recent) {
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
