import {
  createDeterministicId,
  type CoreMemoryComponent,
  type ExperienceRecord,
  type MemoryRecord,
  type SessionWorkingMemoryComponent,
  type TemporalNode,
} from './contracts.js';

export const MEMORY_SNAPSHOT_STORAGE_KEY = 'miruo_v2_memory_v1';

export interface MemoryStoreSnapshot {
  schemaVersion: 2;
  experiences: Record<string, ExperienceRecord>;
  memories: Record<string, MemoryRecord>;
  temporalNodes: Record<string, TemporalNode>;
  sessions: Record<string, SessionWorkingMemoryComponent>;
  coreMemory: CoreMemoryComponent | null;
  updatedAt: string;
}

export interface MemoryStoreAdapter {
  readSnapshot(): MemoryStoreSnapshot;
  writeSnapshot(snapshot: MemoryStoreSnapshot): void;
  reset(): void;
}

export interface LegacyThreadMessageLike {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  attachment?: {
    name: string;
    mimeType: string;
  };
  isError?: boolean;
}

export function createEmptyMemorySnapshot(
  nowIso: string = new Date().toISOString(),
): MemoryStoreSnapshot {
  return {
    schemaVersion: 2,
    experiences: {},
    memories: {},
    temporalNodes: {},
    sessions: {},
    coreMemory: null,
    updatedAt: nowIso,
  };
}

export function cloneMemorySnapshot(snapshot: MemoryStoreSnapshot): MemoryStoreSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as MemoryStoreSnapshot;
}

export function parseMemoryStoreSnapshot(raw: string | null): MemoryStoreSnapshot {
  if (!raw) return createEmptyMemorySnapshot();
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryStoreSnapshot> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 2) {
      return createEmptyMemorySnapshot();
    }
    return {
      schemaVersion: 2,
      experiences:
        parsed.experiences && typeof parsed.experiences === 'object' ? parsed.experiences : {},
      memories: parsed.memories && typeof parsed.memories === 'object' ? parsed.memories : {},
      temporalNodes:
        parsed.temporalNodes && typeof parsed.temporalNodes === 'object'
          ? parsed.temporalNodes
          : {},
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      coreMemory:
        parsed.coreMemory && typeof parsed.coreMemory === 'object' ? parsed.coreMemory : null,
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createEmptyMemorySnapshot();
  }
}

export function migrateLegacyMessagesToExperiences(
  messages: readonly LegacyThreadMessageLike[],
  sessionId = 'default_stream',
): ExperienceRecord[] {
  const out: ExperienceRecord[] = [];
  for (const msg of messages) {
    if (!msg || msg.isError) continue;
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!text && !msg.attachment) continue;

    const occurredAt =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
        ? new Date(msg.createdAt).toISOString()
        : new Date().toISOString();

    const deterministicId = createDeterministicId(
      'message',
      `legacy:${msg.id}:${msg.role}:${occurredAt}`,
    );

    out.push({
      id: deterministicId,
      sessionId,
      channel: 'chat',
      role: msg.role,
      content: text || `[Attachment: ${msg.attachment?.name ?? 'image'}]`,
      occurredAt,
      ...(msg.attachment
        ? {
            attachmentMeta: {
              name: msg.attachment.name,
              mimeType: msg.attachment.mimeType,
            },
          }
        : {}),
      tags: ['migrated_legacy'],
    });
  }
  return out;
}

export class InMemoryMemoryStoreAdapter implements MemoryStoreAdapter {
  private snapshot: MemoryStoreSnapshot;

  constructor(initialSnapshot?: MemoryStoreSnapshot) {
    this.snapshot = initialSnapshot
      ? cloneMemorySnapshot(initialSnapshot)
      : createEmptyMemorySnapshot();
  }

  public readSnapshot(): MemoryStoreSnapshot {
    return cloneMemorySnapshot(this.snapshot);
  }

  public writeSnapshot(snapshot: MemoryStoreSnapshot): void {
    this.snapshot = cloneMemorySnapshot(snapshot);
  }

  public reset(): void {
    this.snapshot = createEmptyMemorySnapshot();
  }
}

export class BrowserStorageMemoryStoreAdapter implements MemoryStoreAdapter {
  private readonly storageKey: string;
  private memoryFallback: MemoryStoreSnapshot;

  constructor(storageKey: string = MEMORY_SNAPSHOT_STORAGE_KEY) {
    this.storageKey = storageKey;
    this.memoryFallback = createEmptyMemorySnapshot();
  }

  public readSnapshot(): MemoryStoreSnapshot {
    if (typeof window === 'undefined' || !window.localStorage) {
      return cloneMemorySnapshot(this.memoryFallback);
    }
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      const parsed = parseMemoryStoreSnapshot(raw);
      this.memoryFallback = parsed;
      return cloneMemorySnapshot(parsed);
    } catch {
      return cloneMemorySnapshot(this.memoryFallback);
    }
  }

  public writeSnapshot(snapshot: MemoryStoreSnapshot): void {
    const cloned = cloneMemorySnapshot(snapshot);
    this.memoryFallback = cloned;
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    try {
      window.localStorage.setItem(this.storageKey, JSON.stringify(cloned));
    } catch {
      // Ignore quota / restricted browser storage errors cleanly
    }
  }

  public reset(): void {
    this.memoryFallback = createEmptyMemorySnapshot();
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.removeItem(this.storageKey);
      } catch {
        // Ignore
      }
    }
  }
}
