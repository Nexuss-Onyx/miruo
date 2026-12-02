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
  type MiruoCloudSectionTimestamps,
  type MiruoCloudSnapshot,
  type MiruoCloudSyncMeta,
} from './cloudSyncModel.js';

const MEMORY_SNAPSHOT_STORAGE_KEY = 'miruo_v2_memory_v1';
const PUE_STORAGE_KEY = 'miruo_v3_pue_v1';
const MIRUO_COMPOSIO_USER_ID_KEY = 'miruo_composio_user_id_v1';

export type CloudSyncSectionName = keyof MiruoCloudSectionTimestamps;

export interface CloudSyncHydrationUpdate {
  messages?: ChatMessage[];
  themeOverride?: ThemePolarity | null;
  enabledConnectors?: string[];
  recentConnectors?: string[];
  userId?: string;
}

export interface CloudSyncControllerOptions {
  fetchImpl?: typeof fetch;
  debounceMs?: number;
  retryDelaysMs?: number[];
  onHydrate?: (update: CloudSyncHydrationUpdate) => void;
  onVerifiedFailure?: (message: string) => void;
  onSyncRecovered?: () => void;
}

interface PullApiResponse {
  ok?: boolean;
  configured?: boolean;
  snapshot?: unknown;
  rev?: number;
  hash?: string;
  error?: string;
}

interface PushApiResponse {
  ok?: boolean;
  configured?: boolean;
  status?: 'synced' | 'unchanged' | 'unconfigured';
  snapshot?: unknown;
  rev?: number;
  hash?: string;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  const hasMemData =
    Object.keys(memorySnapshot.experiences ?? {}).length > 0 ||
    Object.keys(memorySnapshot.memories ?? {}).length > 0 ||
    Object.keys(memorySnapshot.temporalNodes ?? {}).length > 0 ||
    Boolean(memorySnapshot.coreMemory);
  const hasPueData = Object.keys(pueSnapshot.users ?? {}).length > 0;
  const hasConnData = enabledConnectors.length > 0 || recentConnectors.length > 0;

  const fallbackTs = 1;
  const sectionUpdatedAt: MiruoCloudSectionTimestamps = {
    stream: meta.sectionUpdatedAt.stream || (messages.length > 0 ? fallbackTs : 0),
    memory: meta.sectionUpdatedAt.memory || (hasMemData ? fallbackTs : 0),
    pue: meta.sectionUpdatedAt.pue || (hasPueData ? fallbackTs : 0),
    preferences: meta.sectionUpdatedAt.preferences || (themeOverride !== null ? fallbackTs : 0),
    connectors: meta.sectionUpdatedAt.connectors || (hasConnData ? fallbackTs : 0),
  };

  const updatedAt = Math.max(
    sectionUpdatedAt.stream,
    sectionUpdatedAt.memory,
    sectionUpdatedAt.pue,
    sectionUpdatedAt.preferences,
    sectionUpdatedAt.connectors,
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
    },
  });

  return update;
}

export class CloudSyncController {
  private readonly fetchImpl: typeof fetch;
  private readonly debounceMs: number;
  private readonly retryDelaysMs: number[];
  private readonly onHydrate?: (update: CloudSyncHydrationUpdate) => void;
  private readonly onVerifiedFailure?: (message: string) => void;
  private readonly onSyncRecovered?: () => void;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isConfigured: boolean | null = null;
  private isDirty = false;
  private failureToastEmitted = false;
  private inFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(options: CloudSyncControllerOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.debounceMs = options.debounceMs ?? 2000;
    this.retryDelaysMs = options.retryDelaysMs ?? [2500, 6000];
    this.onHydrate = options.onHydrate;
    this.onVerifiedFailure = options.onVerifiedFailure;
    this.onSyncRecovered = options.onSyncRecovered;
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

  public async hydrateFromCloud(): Promise<void> {
    if (this.disposed) return;
    const run = async () => {
      const pullResult = await this.runWithRetries<PullApiResponse>(async () => {
        const res = await this.fetchImpl('/api/cloud-sync', {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        const body = (await res.json().catch(() => ({}))) as PullApiResponse;
        if (!res.ok) {
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        return body;
      });

      if (!pullResult) {
        return;
      }

      if (pullResult.configured === false) {
        this.isConfigured = false;
        return;
      }

      this.isConfigured = true;
      this.clearFailureState();

      const local = readLocalCloudSnapshot();
      const remote = sanitizeCloudSnapshot(pullResult.snapshot);

      if (!remote) {
        if (hasMeaningfulCloudState(local)) {
          this.isDirty = true;
          await this.executePushInternal();
        }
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
          update.userId !== undefined
        ) {
          this.onHydrate?.(update);
        }
      }

      if (mergedHash !== remoteHash) {
        this.isDirty = true;
        await this.executePushInternal();
      } else {
        const meta = readCloudSyncMeta();
        meta.lastSyncedHash = mergedHash;
        meta.lastSyncedAt = Date.now();
        writeCloudSyncMeta(meta);
        this.isDirty = false;
      }
    };

    this.inFlight = (this.inFlight ?? Promise.resolve()).then(run, run);
    await this.inFlight;
  }

  public async pushNow(options?: { keepalive?: boolean }): Promise<void> {
    if (this.disposed || this.isConfigured === false) return;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const local = readLocalCloudSnapshot();
    const compact = compactCloudSnapshotForTransport(local);
    const compactHash = compact.hash || computeCloudSnapshotHash(compact);
    const meta = readCloudSyncMeta();

    if (!this.isDirty && meta.lastSyncedHash && meta.lastSyncedHash === compactHash) {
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
          meta.lastSyncedHash = compactHash;
          meta.lastSyncedAt = Date.now();
          writeCloudSyncMeta(meta);
          this.isDirty = false;
        }
      } catch {
        // Best-effort during page unload; never trigger toast during navigation
      }
      return;
    }

    const run = () => this.executePushInternal();
    this.inFlight = (this.inFlight ?? Promise.resolve()).then(run, run);
    await this.inFlight;
  }

  private async executePushInternal(): Promise<void> {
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
      !this.isDirty &&
      currentMeta.lastSyncedHash &&
      currentMeta.lastSyncedHash === latestHash
    ) {
      return;
    }

    const pushResult = await this.runWithRetries<PushApiResponse>(async () => {
      const res = await this.fetchImpl('/api/cloud-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: latestCompact }),
      });
      const body = (await res.json().catch(() => ({}))) as PushApiResponse;
      if (!res.ok) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      return body;
    });

    if (!pushResult) {
      return;
    }

    if (pushResult.configured === false) {
      this.isConfigured = false;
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
          update.userId !== undefined
        ) {
          this.onHydrate?.(update);
        }
      }
    }

    const updatedMeta = readCloudSyncMeta();
    updatedMeta.lastSyncedHash = pushResult.hash || latestHash;
    updatedMeta.lastSyncedAt = Date.now();
    writeCloudSyncMeta(updatedMeta);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private clearFailureState(): void {
    if (this.failureToastEmitted) {
      this.onSyncRecovered?.();
    }
  }

  private async runWithRetries<T>(fn: () => Promise<T>): Promise<T | null> {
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

    await this.verifyAndReportFailureIfNeeded(lastErr);
    return null;
  }

  private async verifyAndReportFailureIfNeeded(_lastErr: unknown): Promise<void> {
    if (this.disposed || this.failureToastEmitted || this.isConfigured === false) {
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }

    try {
      const verifyRes = await this.fetchImpl('/api/cloud-sync?verify=1', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      const verifyBody = (await verifyRes.json().catch(() => ({}))) as PullApiResponse;
      if (verifyRes.ok && verifyBody.configured === false) {
        this.isConfigured = false;
        return;
      }
      if (verifyRes.ok) {
        // Verification succeeded — transient blip, do not alarm user
        return;
      }
    } catch {
      // Verification probe also failed — confirmed failure
    }

    if (!this.failureToastEmitted && !this.disposed) {
      this.failureToastEmitted = true;
      this.onVerifiedFailure?.('Cloud sync unavailable — changes are saved locally.');
    }
  }
}
