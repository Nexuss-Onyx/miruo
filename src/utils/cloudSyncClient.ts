import { createEmptyMemorySnapshot } from '../memory/store.js';
import {
  DEFAULT_STREAM_SESSION_ID,
  isValidMemorySnapshot,
} from '../memory/transport.js';
import {
  createEmptyPueSnapshot,
  isValidPueSnapshot,
} from '../pue/transport.js';
import {
  loadEnabledConnectors,
  loadRecentConnectors,
  saveEnabledConnectors,
  saveRecentConnectors,
} from './connectors.js';
import {
  loadTelegramWingmanConfig,
  saveTelegramWingmanConfig,
  type TelegramWingmanConfig,
} from './telegramWingmanConfig.js';
import {
  applyIncomingMemorySnapshot,
  applyIncomingPueSnapshot,
  loadSavedThemeOverride,
  loadThread,
  MEMORY_SESSION_STORAGE_KEY,
  saveTheme,
  saveThread,
  type ChatMessage,
  type ThemePolarity,
} from './thread.js';
import {
  CLOUD_SYNC_META_STORAGE_KEY,
  CLOUD_SYNC_SCHEMA_VERSION,
  compactCloudSnapshotForTransport,
  computeCloudSnapshotHash,
  createEmptyCloudSyncMeta,
  hasMeaningfulCloudState,
  mergeCloudSnapshots,
  sanitizeCloudSnapshot,
  type CloudSyncDiagnosticErrorCode,
  type MiruoCloudSectionTimestamps,
  type MiruoCloudSnapshot,
  type MiruoCloudSyncMeta,
  type TelegramDiagnosisReport,
} from './cloudSyncModel.js';

const MEMORY_SNAPSHOT_STORAGE_KEY = 'miruo_v2_memory_v1';
const PUE_STORAGE_KEY = 'miruo_v3_pue_v1';
const MIRUO_COMPOSIO_USER_ID_KEY = 'miruo_composio_user_id_v1';
const REQUEST_TIMEOUT_MS = 20_000;

export type CloudSyncSectionName = keyof MiruoCloudSectionTimestamps;

export type CloudSyncUiStatus = 'syncing' | 'synced' | 'unconfigured' | 'error';

export interface CloudSyncClientStatus {
  status: CloudSyncUiStatus;
  configured: boolean | null;
  lastSyncedAt: number;
  lastError: string | null;
  errorCode: CloudSyncDiagnosticErrorCode | null;
  rpcCode: string | null;
  recommendation: string | null;
  diagnosis: TelegramDiagnosisReport | null;
  isDiagnosing: boolean;
}

export interface CloudSyncHydrationUpdate {
  messages?: ChatMessage[];
  themeOverride?: ThemePolarity | null;
  enabledConnectors?: string[];
  recentConnectors?: string[];
  userId?: string;
  telegramWingmanConfig?: TelegramWingmanConfig;
}

export interface CloudSyncControllerOptions {
  fetchImpl?: typeof fetch;
  debounceMs?: number;
  retryDelaysMs?: number[];
  requestTimeoutMs?: number;
  onHydrate?: (update: CloudSyncHydrationUpdate) => void;
  onVerifiedFailure?: (message: string) => void;
  onSyncRecovered?: () => void;
  onStatusChange?: (status: CloudSyncClientStatus) => void;
}

interface PullApiResponse {
  ok?: boolean;
  configured?: boolean;
  snapshot?: unknown;
  rev?: number;
  hash?: string;
  error?: string;
  errorCode?: CloudSyncDiagnosticErrorCode;
  rpcCode?: string | null;
  recommendation?: string;
  diagnosis?: TelegramDiagnosisReport;
}

interface PushApiResponse {
  ok?: boolean;
  configured?: boolean;
  status?: 'synced' | 'unchanged' | 'unconfigured';
  snapshot?: unknown;
  rev?: number;
  hash?: string;
  error?: string;
  errorCode?: CloudSyncDiagnosticErrorCode;
  rpcCode?: string | null;
  recommendation?: string;
}

class CloudSyncHttpError extends Error {
  public readonly statusCode: number;
  public readonly errorCode?: CloudSyncDiagnosticErrorCode;
  public readonly rpcCode?: string | null;
  public readonly recommendation?: string;

  constructor(
    message: string,
    statusCode: number,
    details?: {
      errorCode?: CloudSyncDiagnosticErrorCode;
      rpcCode?: string | null;
      recommendation?: string;
    },
  ) {
    super(message);
    this.name = 'CloudSyncHttpError';
    this.statusCode = statusCode;
    this.errorCode = details?.errorCode;
    this.rpcCode = details?.rpcCode ?? null;
    this.recommendation = details?.recommendation;
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  const message = err instanceof Error ? err.message : '';
  return name === 'AbortError' || /abort|timed?\s*out/i.test(message);
}

function extractClientErrorMeta(err: unknown): {
  message: string;
  errorCode: CloudSyncDiagnosticErrorCode;
  rpcCode: string | null;
  recommendation: string;
} {
  if (err instanceof CloudSyncHttpError) {
    const code =
      err.errorCode ??
      (err.statusCode === 504 || err.statusCode === 408
        ? 'TIMEOUT'
        : err.statusCode >= 500
          ? 'NETWORK_ERROR'
          : 'UNKNOWN');
    return {
      message: err.message,
      errorCode: code,
      rpcCode: err.rpcCode ?? null,
      recommendation:
        err.recommendation ||
        (code === 'TIMEOUT'
          ? 'The server sync request timed out. Run Deep Diagnosis to pinpoint which Telegram step stalled.'
          : 'Run Deep Diagnosis to inspect Telegram connectivity and channel access.'),
    };
  }
  if (isAbortOrTimeoutError(err)) {
    return {
      message: 'Cloud sync request timed out before the server responded.',
      errorCode: 'TIMEOUT',
      rpcCode: null,
      recommendation: 'Check network stability or Telegram datacenter latency, then retry sync.',
    };
  }
  const msg = err instanceof Error ? err.message : 'Unable to reach cloud sync endpoint.';
  return {
    message: msg,
    errorCode: 'NETWORK_ERROR',
    rpcCode: null,
    recommendation:
      'Verify your internet connection and confirm the /api/cloud-sync endpoint is reachable.',
  };
}

export function readCloudSyncMeta(): MiruoCloudSyncMeta {
  if (typeof window === 'undefined' || !window.localStorage) {
    return createEmptyCloudSyncMeta();
  }
  try {
    const raw = window.localStorage.getItem(CLOUD_SYNC_META_STORAGE_KEY);
    if (!raw) return createEmptyCloudSyncMeta();
    const parsed = JSON.parse(raw) as Partial<MiruoCloudSyncMeta>;
    const base = createEmptyCloudSyncMeta();
    return {
      lastSyncedHash: typeof parsed.lastSyncedHash === 'string' ? parsed.lastSyncedHash : '',
      lastSyncedAt:
        typeof parsed.lastSyncedAt === 'number' && Number.isFinite(parsed.lastSyncedAt)
          ? parsed.lastSyncedAt
          : 0,
      sectionUpdatedAt: {
        stream: parsed.sectionUpdatedAt?.stream || base.sectionUpdatedAt.stream,
        memory: parsed.sectionUpdatedAt?.memory || base.sectionUpdatedAt.memory,
        pue: parsed.sectionUpdatedAt?.pue || base.sectionUpdatedAt.pue,
        preferences:
          parsed.sectionUpdatedAt?.preferences || base.sectionUpdatedAt.preferences,
        connectors: parsed.sectionUpdatedAt?.connectors || base.sectionUpdatedAt.connectors,
        telegramWingman:
          parsed.sectionUpdatedAt?.telegramWingman || base.sectionUpdatedAt.telegramWingman,
      },
    };
  } catch {
    return createEmptyCloudSyncMeta();
  }
}

export function writeCloudSyncMeta(meta: MiruoCloudSyncMeta): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(CLOUD_SYNC_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // Ignore localStorage quota failures
  }
}

export function readLocalCloudSnapshot(): MiruoCloudSnapshot {
  const meta = readCloudSyncMeta();
  const messages = loadThread();
  const themeOverride = loadSavedThemeOverride();

  let sessionId = DEFAULT_STREAM_SESSION_ID;
  let memorySnapshot = createEmptyMemorySnapshot();
  let pueSnapshot = createEmptyPueSnapshot();
  let userId = '';

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const rawSession = window.localStorage.getItem(MEMORY_SESSION_STORAGE_KEY);
      if (rawSession && rawSession.trim()) {
        sessionId = rawSession.trim();
      }
    } catch {
      // Ignore
    }

    try {
      const rawMemory = window.localStorage.getItem(MEMORY_SNAPSHOT_STORAGE_KEY);
      if (rawMemory) {
        const parsed: unknown = JSON.parse(rawMemory);
        if (isValidMemorySnapshot(parsed)) {
          memorySnapshot = parsed;
        }
      }
    } catch {
      // Ignore
    }

    try {
      const rawPue = window.localStorage.getItem(PUE_STORAGE_KEY);
      if (rawPue) {
        const parsed: unknown = JSON.parse(rawPue);
        if (isValidPueSnapshot(parsed)) {
          pueSnapshot = parsed;
        }
      }
    } catch {
      // Ignore
    }

    try {
      const rawUid = window.localStorage.getItem(MIRUO_COMPOSIO_USER_ID_KEY);
      if (rawUid && /^[a-zA-Z0-9_-]{4,80}$/.test(rawUid.trim())) {
        userId = rawUid.trim();
      }
    } catch {
      // Ignore
    }
  }

  const enabledConnectors = loadEnabledConnectors();
  const recentConnectors = loadRecentConnectors();
  const telegramWingmanConfig = loadTelegramWingmanConfig();

  const hasMemData =
    Object.keys(memorySnapshot.experiences ?? {}).length > 0 ||
    Object.keys(memorySnapshot.memories ?? {}).length > 0 ||
    Object.keys(memorySnapshot.temporalNodes ?? {}).length > 0 ||
    Boolean(memorySnapshot.coreMemory);
  const hasPueData = Object.keys(pueSnapshot.users ?? {}).length > 0;
  const hasConnData = enabledConnectors.length > 0 || recentConnectors.length > 0;
  const hasWingmanData =
    telegramWingmanConfig.enabled ||
    telegramWingmanConfig.lovelyTargets.length > 0 ||
    telegramWingmanConfig.againstTargets.length > 0 ||
    telegramWingmanConfig.defaultMode !== 'adaptive' ||
    Boolean(telegramWingmanConfig.customDirective);

  const fallbackTs = 1;
  const sectionUpdatedAt: MiruoCloudSectionTimestamps = {
    stream: meta.sectionUpdatedAt.stream || (messages.length > 0 ? fallbackTs : 0),
    memory: meta.sectionUpdatedAt.memory || (hasMemData ? fallbackTs : 0),
    pue: meta.sectionUpdatedAt.pue || (hasPueData ? fallbackTs : 0),
    preferences: meta.sectionUpdatedAt.preferences || (themeOverride !== null ? fallbackTs : 0),
    connectors: meta.sectionUpdatedAt.connectors || (hasConnData ? fallbackTs : 0),
    telegramWingman: meta.sectionUpdatedAt.telegramWingman || (hasWingmanData ? fallbackTs : 0),
  };

  const updatedAt = Math.max(
    sectionUpdatedAt.stream,
    sectionUpdatedAt.memory,
    sectionUpdatedAt.pue,
    sectionUpdatedAt.preferences,
    sectionUpdatedAt.connectors,
    sectionUpdatedAt.telegramWingman,
  );

  const snapshot: MiruoCloudSnapshot = {
    v: CLOUD_SYNC_SCHEMA_VERSION,
    updatedAt,
    sections: {
      stream: {
        updatedAt: sectionUpdatedAt.stream,
        messages,
      },
      memory: {
        updatedAt: sectionUpdatedAt.memory,
        sessionId,
        snapshot: memorySnapshot,
      },
      pue: {
        updatedAt: sectionUpdatedAt.pue,
        snapshot: pueSnapshot,
      },
      preferences: {
        updatedAt: sectionUpdatedAt.preferences,
        themeOverride,
      },
      connectors: {
        updatedAt: sectionUpdatedAt.connectors,
        userId,
        enabled: enabledConnectors,
        recent: recentConnectors,
      },
      telegramWingman: {
        updatedAt: sectionUpdatedAt.telegramWingman,
        config: telegramWingmanConfig,
      },
    },
  };

  snapshot.hash = computeCloudSnapshotHash(snapshot);
  return snapshot;
}

export function applyCloudSnapshotToLocalStorage(
  merged: MiruoCloudSnapshot,
  currentLocal: MiruoCloudSnapshot,
): CloudSyncHydrationUpdate {
  const update: CloudSyncHydrationUpdate = {};

  const localMessagesJson = JSON.stringify(currentLocal.sections.stream.messages);
  const mergedMessagesJson = JSON.stringify(merged.sections.stream.messages);
  if (localMessagesJson !== mergedMessagesJson) {
    saveThread(merged.sections.stream.messages);
    update.messages = merged.sections.stream.messages;
  }

  if (typeof window !== 'undefined' && window.localStorage) {
    if (
      merged.sections.memory.sessionId &&
      merged.sections.memory.sessionId !== currentLocal.sections.memory.sessionId
    ) {
      try {
        window.localStorage.setItem(
          MEMORY_SESSION_STORAGE_KEY,
          merged.sections.memory.sessionId,
        );
      } catch {
        // Ignore
      }
    }

    if (
      merged.sections.connectors.userId &&
      merged.sections.connectors.userId !== currentLocal.sections.connectors.userId
    ) {
      try {
        window.localStorage.setItem(
          MIRUO_COMPOSIO_USER_ID_KEY,
          merged.sections.connectors.userId,
        );
        update.userId = merged.sections.connectors.userId;
      } catch {
        // Ignore
      }
    }
  }

  applyIncomingMemorySnapshot(merged.sections.memory.snapshot);
  applyIncomingPueSnapshot(merged.sections.pue.snapshot);

  if (
    merged.sections.preferences.themeOverride !==
    currentLocal.sections.preferences.themeOverride
  ) {
    saveTheme(merged.sections.preferences.themeOverride);
    update.themeOverride = merged.sections.preferences.themeOverride;
  }

  if (
    JSON.stringify(merged.sections.connectors.enabled) !==
    JSON.stringify(currentLocal.sections.connectors.enabled)
  ) {
    saveEnabledConnectors(merged.sections.connectors.enabled);
    update.enabledConnectors = merged.sections.connectors.enabled;
  }

  if (
    JSON.stringify(merged.sections.connectors.recent) !==
    JSON.stringify(currentLocal.sections.connectors.recent)
  ) {
    saveRecentConnectors(merged.sections.connectors.recent);
    update.recentConnectors = merged.sections.connectors.recent;
  }

  if (
    merged.sections.telegramWingman?.config &&
    JSON.stringify(merged.sections.telegramWingman.config) !==
      JSON.stringify(currentLocal.sections.telegramWingman?.config ?? null)
  ) {
    const savedWingman = saveTelegramWingmanConfig(merged.sections.telegramWingman.config);
    update.telegramWingmanConfig = savedWingman;
  }

  const existingMeta = readCloudSyncMeta();
  writeCloudSyncMeta({
    lastSyncedHash: existingMeta.lastSyncedHash,
    lastSyncedAt: existingMeta.lastSyncedAt,
    sectionUpdatedAt: {
      stream: Math.max(existingMeta.sectionUpdatedAt.stream, merged.sections.stream.updatedAt),
      memory: Math.max(existingMeta.sectionUpdatedAt.memory, merged.sections.memory.updatedAt),
      pue: Math.max(existingMeta.sectionUpdatedAt.pue, merged.sections.pue.updatedAt),
      preferences: Math.max(
        existingMeta.sectionUpdatedAt.preferences,
        merged.sections.preferences.updatedAt,
      ),
      connectors: Math.max(
        existingMeta.sectionUpdatedAt.connectors,
        merged.sections.connectors.updatedAt,
      ),
      telegramWingman: Math.max(
        existingMeta.sectionUpdatedAt.telegramWingman,
        merged.sections.telegramWingman?.updatedAt ?? 0,
      ),
    },
  });

  return update;
}

export class CloudSyncController {
  private readonly fetchImpl: typeof fetch;
  private readonly debounceMs: number;
  private readonly retryDelaysMs: number[];
  private readonly requestTimeoutMs: number;
  private readonly onHydrate?: (update: CloudSyncHydrationUpdate) => void;
  private readonly onVerifiedFailure?: (message: string) => void;
  private readonly onSyncRecovered?: () => void;
  private readonly onStatusChange?: (status: CloudSyncClientStatus) => void;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isConfigured: boolean | null = null;
  private isDirty = false;
  private failureToastEmitted = false;
  private inFlight: Promise<void> | null = null;
  private disposed = false;

  private uiStatus: CloudSyncUiStatus = 'syncing';
  private lastSyncedAt: number;
  private lastError: string | null = null;
  private errorCode: CloudSyncDiagnosticErrorCode | null = null;
  private rpcCode: string | null = null;
  private recommendation: string | null = null;
  private diagnosis: TelegramDiagnosisReport | null = null;
  private isDiagnosing = false;

  constructor(options: CloudSyncControllerOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.debounceMs = options.debounceMs ?? 2000;
    this.retryDelaysMs = options.retryDelaysMs ?? [2500, 6000];
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.onHydrate = options.onHydrate;
    this.onVerifiedFailure = options.onVerifiedFailure;
    this.onSyncRecovered = options.onSyncRecovered;
    this.onStatusChange = options.onStatusChange;
    this.lastSyncedAt = readCloudSyncMeta().lastSyncedAt || 0;
  }

  public getStatus(): CloudSyncClientStatus {
    return {
      status: this.uiStatus,
      configured: this.isConfigured,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      errorCode: this.errorCode,
      rpcCode: this.rpcCode,
      recommendation: this.recommendation,
      diagnosis: this.diagnosis,
      isDiagnosing: this.isDiagnosing,
    };
  }

  private emitStatus(): void {
    if (this.disposed) return;
    this.onStatusChange?.(this.getStatus());
  }

  private async fetchJsonSafe<T extends object>(
    url: string,
    init: RequestInit = {},
  ): Promise<{ res: Response; body: T }> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId =
      controller && this.requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(), this.requestTimeoutMs)
        : null;

    try {
      const res = await this.fetchImpl(url, {
        ...init,
        signal: init.signal ?? controller?.signal,
      });
      const rawText = await res.text().catch(() => '');
      let parsed: Record<string, unknown> = {};
      if (rawText.trim()) {
        try {
          const json: unknown = JSON.parse(rawText);
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            parsed = json as Record<string, unknown>;
          }
        } catch {
          // Non-JSON proxy/gateway response (e.g. HTML 502/504 page)
          parsed = {};
        }
      }

      if (!res.ok) {
        const errorMsg =
          typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : res.status === 504
              ? 'Server sync request timed out (HTTP 504).'
              : `Cloud sync failed (HTTP ${res.status}).`;
        throw new CloudSyncHttpError(errorMsg, res.status, {
          errorCode:
            typeof parsed.errorCode === 'string'
              ? (parsed.errorCode as CloudSyncDiagnosticErrorCode)
              : undefined,
          rpcCode: typeof parsed.rpcCode === 'string' ? parsed.rpcCode : null,
          recommendation:
            typeof parsed.recommendation === 'string' ? parsed.recommendation : undefined,
        });
      }

      return { res, body: parsed as T };
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  public markSectionDirty(section: CloudSyncSectionName): void {
    if (this.disposed) return;
    const meta = readCloudSyncMeta();
    meta.sectionUpdatedAt[section] = Date.now();
    writeCloudSyncMeta(meta);
    this.isDirty = true;

    if (this.isConfigured === false) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.pushNow();
    }, this.debounceMs);
  }

  public async hydrateFromCloud(options?: { forceInitialPush?: boolean }): Promise<void> {
    if (this.disposed) return;
    const run = async () => {
      this.uiStatus = 'syncing';
      this.emitStatus();

      const pullResult = await this.runWithRetries<PullApiResponse>(async () => {
        const { body } = await this.fetchJsonSafe<PullApiResponse>('/api/cloud-sync', {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        return body;
      }, 'pull');

      if (!pullResult) {
        return;
      }

      if (pullResult.configured === false) {
        this.isConfigured = false;
        this.clearFailureState();
        this.uiStatus = 'unconfigured';
        this.emitStatus();
        return;
      }

      this.isConfigured = true;
      this.clearFailureState();

      const local = readLocalCloudSnapshot();
      const remote = sanitizeCloudSnapshot(pullResult.snapshot);

      if (!remote) {
        if (hasMeaningfulCloudState(local) || options?.forceInitialPush || this.lastSyncedAt === 0) {
          this.isDirty = true;
          await this.executePushInternal({ force: true });
          return;
        }
        this.uiStatus = 'synced';
        this.emitStatus();
        return;
      }

      const merged = mergeCloudSnapshots(local, remote);
      const localHash = local.hash || computeCloudSnapshotHash(local);
      const remoteHash = remote.hash || computeCloudSnapshotHash(remote);
      const mergedHash = merged.hash || computeCloudSnapshotHash(merged);

      if (mergedHash !== localHash) {
        const update = applyCloudSnapshotToLocalStorage(merged, local);
        if (
          update.messages !== undefined ||
          update.themeOverride !== undefined ||
          update.enabledConnectors !== undefined ||
          update.recentConnectors !== undefined ||
          update.userId !== undefined ||
          update.telegramWingmanConfig !== undefined
        ) {
          this.onHydrate?.(update);
        }
      }

      if (mergedHash !== remoteHash) {
        this.isDirty = true;
        await this.executePushInternal();
      } else {
        const now = Date.now();
        const meta = readCloudSyncMeta();
        meta.lastSyncedHash = mergedHash;
        meta.lastSyncedAt = now;
        writeCloudSyncMeta(meta);
        this.lastSyncedAt = now;
        this.isDirty = false;
        this.uiStatus = 'synced';
        this.emitStatus();
      }
    };

    this.inFlight = (this.inFlight ?? Promise.resolve()).then(run, run);
    await this.inFlight;
  }

  public async pushNow(options?: { keepalive?: boolean; force?: boolean }): Promise<void> {
    if (this.disposed || this.isConfigured === false) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const local = readLocalCloudSnapshot();
    const compact = compactCloudSnapshotForTransport(local);
    const compactHash = compact.hash || computeCloudSnapshotHash(compact);
    const meta = readCloudSyncMeta();

    if (!options?.force && !this.isDirty && meta.lastSyncedHash && meta.lastSyncedHash === compactHash) {
      return;
    }

    if (options?.keepalive) {
      try {
        const res = await this.fetchImpl('/api/cloud-sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({ snapshot: compact }),
        });
        if (res.ok) {
          const now = Date.now();
          meta.lastSyncedHash = compactHash;
          meta.lastSyncedAt = now;
          writeCloudSyncMeta(meta);
          this.lastSyncedAt = now;
          this.isDirty = false;
        }
      } catch {
        // Best-effort during page unload; never trigger toast during navigation
      }
      return;
    }

    const run = () => this.executePushInternal({ force: options?.force });
    this.inFlight = (this.inFlight ?? Promise.resolve()).then(run, run);
    await this.inFlight;
  }

  private async executePushInternal(options?: { force?: boolean }): Promise<void> {
    if (this.disposed || this.isConfigured === false) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const latestLocal = readLocalCloudSnapshot();
    const latestCompact = compactCloudSnapshotForTransport(latestLocal);
    const latestHash = latestCompact.hash || computeCloudSnapshotHash(latestCompact);
    const currentMeta = readCloudSyncMeta();

    if (
      !options?.force &&
      !this.isDirty &&
      currentMeta.lastSyncedHash &&
      currentMeta.lastSyncedHash === latestHash
    ) {
      if (this.uiStatus === 'syncing') {
        this.uiStatus = 'synced';
        this.emitStatus();
      }
      return;
    }

    this.uiStatus = 'syncing';
    this.emitStatus();

    const pushResult = await this.runWithRetries<PushApiResponse>(async () => {
      const { body } = await this.fetchJsonSafe<PushApiResponse>('/api/cloud-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: latestCompact }),
      });
      return body;
    }, 'push');

    if (!pushResult) {
      return;
    }

    if (pushResult.configured === false) {
      this.isConfigured = false;
      this.clearFailureState();
      this.uiStatus = 'unconfigured';
      this.emitStatus();
      return;
    }

    this.isConfigured = true;
    this.clearFailureState();
    this.isDirty = false;

    const returnedSnapshot = sanitizeCloudSnapshot(pushResult.snapshot);
    if (returnedSnapshot) {
      const freshLocal = readLocalCloudSnapshot();
      const freshLocalHash = freshLocal.hash || computeCloudSnapshotHash(freshLocal);
      const returnedHash =
        returnedSnapshot.hash || computeCloudSnapshotHash(returnedSnapshot);
      if (returnedHash !== freshLocalHash) {
        const merged = mergeCloudSnapshots(freshLocal, returnedSnapshot);
        const update = applyCloudSnapshotToLocalStorage(merged, freshLocal);
        if (
          update.messages !== undefined ||
          update.themeOverride !== undefined ||
          update.enabledConnectors !== undefined ||
          update.recentConnectors !== undefined ||
          update.userId !== undefined ||
          update.telegramWingmanConfig !== undefined
        ) {
          this.onHydrate?.(update);
        }
      }
    }

    const now = Date.now();
    const updatedMeta = readCloudSyncMeta();
    updatedMeta.lastSyncedHash = pushResult.hash || latestHash;
    updatedMeta.lastSyncedAt = now;
    writeCloudSyncMeta(updatedMeta);
    this.lastSyncedAt = now;
    this.uiStatus = 'synced';
    this.emitStatus();
  }

  public async runDiagnosis(lastErr?: unknown): Promise<TelegramDiagnosisReport | null> {
    if (this.disposed) return null;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineReport: TelegramDiagnosisReport = {
        ok: false,
        configured: this.isConfigured !== false,
        checkedAt: Date.now(),
        targetPeer: 'configured',
        errorCode: 'NETWORK_ERROR',
        rpcCode: null,
        summary: 'Browser appears offline — changes are saved locally.',
        recommendation: 'Reconnect to the internet and retry cloud sync.',
        checks: [
          {
            step: 'connect',
            label: 'Browser network',
            ok: false,
            durationMs: 0,
            detail: 'navigator.onLine is false.',
          },
        ],
      };
      this.diagnosis = offlineReport;
      this.errorCode = 'NETWORK_ERROR';
      this.lastError = offlineReport.summary;
      this.recommendation = offlineReport.recommendation;
      this.uiStatus = 'error';
      this.emitStatus();
      return offlineReport;
    }

    this.isDiagnosing = true;
    this.emitStatus();

    try {
      const { body } = await this.fetchJsonSafe<PullApiResponse>('/api/cloud-sync?diagnose=1', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });

      const report = body.diagnosis ?? null;
      if (report) {
        this.diagnosis = report;
        if (!report.configured) {
          this.isConfigured = false;
          this.errorCode = report.errorCode;
          this.rpcCode = report.rpcCode ?? null;
          this.lastError = report.summary;
          this.recommendation = report.recommendation;
          this.uiStatus = 'unconfigured';
        } else if (report.ok) {
          this.isConfigured = true;
          this.lastError = null;
          this.errorCode = null;
          this.rpcCode = null;
          this.recommendation = null;
          if (this.uiStatus !== 'error') {
            this.uiStatus = 'synced';
          }
        } else {
          this.isConfigured = true;
          this.errorCode = report.errorCode;
          this.rpcCode = report.rpcCode ?? null;
          this.lastError = report.summary;
          this.recommendation = report.recommendation;
          this.uiStatus = 'error';
        }
        return report;
      }

      throw new Error('Server returned an empty diagnosis report.');
    } catch (err) {
      const errMeta = extractClientErrorMeta(lastErr ?? err);
      const diagMeta = extractClientErrorMeta(err);
      const fallback: TelegramDiagnosisReport = {
        ok: false,
        configured: this.isConfigured !== false,
        checkedAt: Date.now(),
        targetPeer: 'configured',
        errorCode: errMeta.errorCode,
        rpcCode: errMeta.rpcCode,
        summary: errMeta.message,
        recommendation: errMeta.recommendation,
        checks: [
          {
            step: 'connect',
            label: 'Diagnostic endpoint (/api/cloud-sync?diagnose=1)',
            ok: false,
            durationMs: 0,
            detail: diagMeta.message,
          },
        ],
      };
      this.diagnosis = fallback;
      this.errorCode = fallback.errorCode;
      this.rpcCode = fallback.rpcCode ?? null;
      this.lastError = fallback.summary;
      this.recommendation = fallback.recommendation;
      this.uiStatus = 'error';
      return fallback;
    } finally {
      this.isDiagnosing = false;
      this.emitStatus();
    }
  }

  public async retrySync(): Promise<void> {
    if (this.disposed) return;
    this.isConfigured = null;
    await this.hydrateFromCloud({ forceInitialPush: true });
    if (!this.disposed && (this.isDirty || this.lastSyncedAt === 0) && this.isConfigured === true) {
      await this.pushNow({ force: true });
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private clearFailureState(): void {
    const hadWarning = this.failureToastEmitted || this.lastError !== null;
    this.failureToastEmitted = false;
    this.lastError = null;
    this.errorCode = null;
    this.rpcCode = null;
    this.recommendation = null;
    if (hadWarning) {
      this.onSyncRecovered?.();
    }
  }

  private async runWithRetries<T>(
    fn: () => Promise<T>,
    operation: 'pull' | 'push' = 'pull',
  ): Promise<T | null> {
    let lastErr: unknown = null;
    const totalAttempts = 1 + this.retryDelaysMs.length;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      if (this.disposed) return null;
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (attempt < this.retryDelaysMs.length) {
          await sleep(this.retryDelaysMs[attempt]);
        }
      }
    }

    await this.verifyAndReportFailureIfNeeded(lastErr, operation);
    return null;
  }

  private async verifyAndReportFailureIfNeeded(
    lastErr: unknown,
    operation: 'pull' | 'push' = 'pull',
  ): Promise<void> {
    if (this.disposed || this.isConfigured === false) {
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await this.runDiagnosis(lastErr);
      return;
    }

    const hasExplicitNonTransientError =
      lastErr instanceof CloudSyncHttpError &&
      Boolean(lastErr.errorCode) &&
      lastErr.errorCode !== 'NETWORK_ERROR' &&
      lastErr.errorCode !== 'TIMEOUT';

    let verifyErr: unknown = lastErr;
    if (operation === 'pull' && !hasExplicitNonTransientError) {
      try {
        const { body: verifyBody } = await this.fetchJsonSafe<PullApiResponse>(
          '/api/cloud-sync?verify=1',
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
        );
        if (verifyBody.configured === false) {
          this.isConfigured = false;
          this.clearFailureState();
          this.uiStatus = 'unconfigured';
          this.emitStatus();
          return;
        }
        // Verification succeeded — transient blip, do not alarm user
        this.uiStatus = 'synced';
        this.emitStatus();
        return;
      } catch (err) {
        verifyErr = err;
      }
    }

    const info = extractClientErrorMeta(verifyErr);
    this.errorCode = info.errorCode;
    this.rpcCode = info.rpcCode;
    this.lastError = info.message;
    this.recommendation = info.recommendation;
    this.uiStatus = 'error';
    this.emitStatus();

    const shouldToast = !this.failureToastEmitted;
    if (shouldToast && !this.disposed) {
      this.failureToastEmitted = true;
      this.onVerifiedFailure?.('Cloud sync unavailable — changes are saved locally.');
    }

    await this.runDiagnosis(verifyErr);
  }
}
