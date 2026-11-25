import { createDeterministicId, type ExperienceChannel } from '../memory/contracts';
import { MemoryController } from '../memory/controller';
import {
  BrowserStorageMemoryStoreAdapter,
  type MemoryStoreSnapshot,
} from '../memory/store';
import {
  buildCompactMemoryTransportSnapshot,
  DEFAULT_STREAM_SESSION_ID,
  isValidMemorySnapshot,
  mergeMemorySnapshots,
} from '../memory/transport';
import { BrowserStorageUnderstandingRepository } from '../pue/repository';
import {
  buildCompactPueTransportSnapshot,
  createEmptyPueSnapshot,
  isValidPueSnapshot,
  mergePueSnapshots,
  type PueRepositorySnapshot,
} from '../pue/transport';
import type { ListenSourceCitation } from '../listen/search';
import type { ListenMemoryTransportSnapshot } from '../listen/contextAdapter';

export type MessageRole = 'user' | 'assistant';

export type ThemePolarity = 'dark' | 'light';

export interface MessageAttachment {
  name: string;
  mimeType: string;
  data: string; // base64 without data URL prefix
  previewUrl: string;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: number;
  attachment?: MessageAttachment;
  isError?: boolean;
  listenSessionId?: string;
  listenCitations?: ListenSourceCitation[];
}

export interface DayGroup {
  dayKey: string;
  label: string;
  messages: ChatMessage[];
}

export interface ContextPayload {
  messages: Array<{
    id?: string;
    role: MessageRole;
    content: string;
    createdAt?: number;
    attachment?: {
      mimeType: string;
      data: string;
      name?: string;
    };
  }>;
  contextSummary: string;
  sessionId?: string;
  memorySnapshot?: MemoryStoreSnapshot;
  pueSnapshot?: PueRepositorySnapshot;
  listenSnapshot?: ListenMemoryTransportSnapshot;
  pinnedListenSessionId?: string | null;
}

export const STREAM_STORAGE_KEY = 'miruo_stream_v1';
export const THEME_STORAGE_KEY = 'miruo_theme_override_v1';
export const MEMORY_SESSION_STORAGE_KEY = 'miruo_v2_session_id_v1';

export function createMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getClientTimeContext(now: Date = new Date()): {
  clientNowIso: string;
  clientTimeZone?: string;
} {
  const clientNowIso = now.toISOString();
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.trim()) {
      return { clientNowIso, clientTimeZone: tz.trim() };
    }
  } catch {
    // Ignore Intl timezone lookup issues
  }
  return { clientNowIso };
}

export function formatDayLabel(timestamp: number, now: number = Date.now()): string {
  const targetKey = getDayKey(timestamp);
  const todayKey = getDayKey(now);
  if (targetKey === todayKey) {
    return 'Today';
  }

  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  if (targetKey === getDayKey(yesterdayDate.getTime())) {
    return 'Yesterday';
  }

  const targetDate = new Date(timestamp);
  const nowDate = new Date(now);
  const sameYear = targetDate.getFullYear() === nowDate.getFullYear();

  return targetDate.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

export function formatMessageTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function groupMessagesByDay(
  messages: ChatMessage[],
  now: number = Date.now(),
): DayGroup[] {
  const groups: DayGroup[] = [];
  let currentGroup: DayGroup | null = null;

  for (const msg of messages) {
    const key = getDayKey(msg.createdAt);
    if (!currentGroup || currentGroup.dayKey !== key) {
      currentGroup = {
        dayKey: key,
        label: formatDayLabel(msg.createdAt, now),
        messages: [msg],
      };
      groups.push(currentGroup);
    } else {
      currentGroup.messages.push(msg);
    }
  }

  return groups;
}

export function searchMessages(messages: ChatMessage[], query: string): ChatMessage[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return messages;
  }
  return messages.filter((m) => m.content.toLowerCase().includes(normalized));
}

export function mergeTranscriptText(existing: string, incoming: string): string {
  const cleanIncoming = incoming.trim();
  if (!cleanIncoming) {
    return existing;
  }
  if (!existing.trim()) {
    return cleanIncoming;
  }
  const needsSpace = !/[\s\n]$/.test(existing) && !/^[,.;:!?)]/.test(cleanIncoming);
  return `${existing}${needsSpace ? ' ' : ''}${cleanIncoming}`;
}

/**
 * Prepares the continuous lifelong conversation for the backend without
 * exposing any memory mechanics on the client UI. Recent turns are sent
 * verbatim; older turns are silently condensed into an invisible summary.
 */
export function buildContextPayload(
  messages: ChatMessage[],
  maxRecentTurns: number = 16,
): ContextPayload {
  const valid = messages.filter(
    (m) => !m.isError && (m.content.trim().length > 0 || Boolean(m.attachment)),
  );

  if (valid.length <= maxRecentTurns) {
    return {
      messages: valid.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.attachment
          ? {
              attachment: {
                mimeType: m.attachment.mimeType,
                data: m.attachment.data,
              },
            }
          : {}),
      })),
      contextSummary: '',
    };
  }

  const splitIndex = valid.length - maxRecentTurns;
  const older = valid.slice(0, splitIndex);
  const recent = valid.slice(splitIndex);

  const condensedLines = older.slice(-24).map((m) => {
    const speaker = m.role === 'user' ? 'User' : 'Miruo';
    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    return `${speaker}: ${snippet}${m.content.length > 180 ? '…' : ''}`;
  });

  return {
    messages: recent.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.attachment
        ? {
            attachment: {
              mimeType: m.attachment.mimeType,
              data: m.attachment.data,
            },
          }
        : {}),
    })),
    contextSummary: condensedLines.join('\n'),
  };
}

export function getTimeAwareGreeting(hour: number = new Date().getHours()): string {
  if (hour >= 5 && hour < 12) {
    return 'Morning. What are we thinking through?';
  }
  if (hour >= 12 && hour < 18) {
    return 'What is on your mind?';
  }
  if (hour >= 18 && hour < 23) {
    return 'Evening. Pick up wherever you left off.';
  }
  return 'Late night. Speak freely.';
}

export function parseStoredThread(raw: string | null): ChatMessage[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is ChatMessage => {
      if (!item || typeof item !== 'object') {
        return false;
      }
      const candidate = item as Record<string, unknown>;
      return (
        typeof candidate.id === 'string' &&
        (candidate.role === 'user' || candidate.role === 'assistant') &&
        typeof candidate.content === 'string' &&
        typeof candidate.createdAt === 'number'
      );
    });
  } catch {
    return [];
  }
}

export function loadThread(): ChatMessage[] {
  if (typeof window === 'undefined' || !window.localStorage) {
    return [];
  }
  try {
    return parseStoredThread(window.localStorage.getItem(STREAM_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function saveThread(messages: ChatMessage[]): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  const persistable = messages.filter(
    (m) =>
      !m.isError &&
      (m.content.trim().length > 0 || Boolean(m.attachment) || Boolean(m.listenSessionId)),
  );
  try {
    const serializable = persistable.map((m) => ({
      ...m,
      attachment: m.attachment
        ? {
            name: m.attachment.name,
            mimeType: m.attachment.mimeType,
            data: m.attachment.data,
            previewUrl: m.attachment.previewUrl,
          }
        : undefined,
    }));
    window.localStorage.setItem(STREAM_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    try {
      const compact = persistable.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
        ...(m.listenSessionId ? { listenSessionId: m.listenSessionId } : {}),
        ...(m.listenCitations && m.listenCitations.length > 0
          ? { listenCitations: m.listenCitations }
          : {}),
      }));
      window.localStorage.setItem(STREAM_STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // Ignore storage write failures gracefully
    }
  }
}

export function resolveThemePreference(options: {
  savedTheme: string | null | undefined;
  systemPrefersDark: boolean;
}): ThemePolarity {
  if (options.savedTheme === 'light' || options.savedTheme === 'dark') {
    return options.savedTheme;
  }
  return options.systemPrefersDark ? 'dark' : 'light';
}

export function getSystemTheme(): ThemePolarity {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function loadSavedThemeOverride(): ThemePolarity | null {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null;
  }
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

export function loadTheme(): ThemePolarity {
  return resolveThemePreference({
    savedTheme: loadSavedThemeOverride(),
    systemPrefersDark: getSystemTheme() === 'dark',
  });
}

export function applyTheme(theme: ThemePolarity): void {
  if (typeof window === 'undefined') {
    return;
  }
  const root = document.documentElement;
  if (theme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  root.style.colorScheme = theme;
}

export function saveTheme(theme: ThemePolarity | null): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    if (theme === null) {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {
    // Ignore storage write failures
  }
  applyTheme(theme ?? getSystemTheme());
}

export function subscribeToSystemTheme(
  onChange: (systemTheme: ThemePolarity) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent) => {
    onChange(event.matches ? 'dark' : 'light');
  };
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', listener);
    return () => mediaQuery.removeEventListener('change', listener);
  }
  if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(listener);
    return () => mediaQuery.removeListener(listener);
  }
  return () => {};
}

let sharedBrowserMemoryAdapter: BrowserStorageMemoryStoreAdapter | null = null;
let sharedBrowserPueRepository: BrowserStorageUnderstandingRepository | null = null;

function getBrowserMemoryAdapter(): BrowserStorageMemoryStoreAdapter {
  if (!sharedBrowserMemoryAdapter) {
    sharedBrowserMemoryAdapter = new BrowserStorageMemoryStoreAdapter();
  }
  return sharedBrowserMemoryAdapter;
}

function getBrowserPueRepository(): BrowserStorageUnderstandingRepository {
  if (!sharedBrowserPueRepository) {
    sharedBrowserPueRepository = new BrowserStorageUnderstandingRepository();
  }
  return sharedBrowserPueRepository;
}

export function getClientMemorySessionId(): string {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_STREAM_SESSION_ID;
  }
  try {
    const existing = window.localStorage.getItem(MEMORY_SESSION_STORAGE_KEY);
    if (existing && existing.trim()) {
      return existing.trim();
    }
    window.localStorage.setItem(MEMORY_SESSION_STORAGE_KEY, DEFAULT_STREAM_SESSION_ID);
  } catch {
    // Ignore storage read/write issues
  }
  return DEFAULT_STREAM_SESSION_ID;
}

export function getClientPueSnapshot(): PueRepositorySnapshot {
  try {
    const repo = getBrowserPueRepository();
    return buildCompactPueTransportSnapshot(repo.readSnapshot());
  } catch {
    return createEmptyPueSnapshot();
  }
}

export function applyIncomingPueSnapshot(
  incoming: unknown,
  options?: { replace?: boolean },
): PueRepositorySnapshot | null {
  if (!isValidPueSnapshot(incoming)) {
    return null;
  }
  try {
    const repo = getBrowserPueRepository();
    if (options?.replace) {
      repo.writeSnapshot(incoming);
      return incoming;
    }
    const merged = mergePueSnapshots(repo.readSnapshot(), incoming);
    repo.writeSnapshot(merged);
    return merged;
  } catch {
    return null;
  }
}

export function getClientMemoryEnvelope(
  messages: readonly ChatMessage[] = [],
): {
  sessionId: string;
  memorySnapshot: MemoryStoreSnapshot;
  pueSnapshot: PueRepositorySnapshot;
} {
  const sessionId = getClientMemorySessionId();
  const adapter = getBrowserMemoryAdapter();
  const controller = new MemoryController(adapter);
  if (messages.length > 0) {
    controller.migrateLegacyMessages(messages, sessionId);
  }
  return {
    sessionId,
    memorySnapshot: buildCompactMemoryTransportSnapshot(controller.getSnapshot()),
    pueSnapshot: getClientPueSnapshot(),
  };
}

export function buildHierarchicalContextPayload(
  messages: ChatMessage[],
  maxRecentTurns: number = 16,
): ContextPayload {
  const base = buildContextPayload(messages, maxRecentTurns);
  const valid = messages.filter(
    (m) => !m.isError && (m.content.trim().length > 0 || Boolean(m.attachment)),
  );
  const recentSlice = valid.length <= maxRecentTurns ? valid : valid.slice(valid.length - maxRecentTurns);
  const { sessionId, memorySnapshot, pueSnapshot } = getClientMemoryEnvelope(valid);

  return {
    messages: recentSlice.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      ...(m.attachment
        ? {
            attachment: {
              mimeType: m.attachment.mimeType,
              data: m.attachment.data,
              name: m.attachment.name,
            },
          }
        : {}),
    })),
    contextSummary: base.contextSummary,
    sessionId,
    memorySnapshot,
    pueSnapshot,
  };
}

export function applyIncomingMemorySnapshot(incoming: unknown): MemoryStoreSnapshot | null {
  if (!isValidMemorySnapshot(incoming)) {
    return null;
  }
  const adapter = getBrowserMemoryAdapter();
  const merged = mergeMemorySnapshots(adapter.readSnapshot(), incoming);
  adapter.writeSnapshot(merged);
  return merged;
}

export function commitClientExperienceTurns(
  turns: ReadonlyArray<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt?: number;
    channel?: ExperienceChannel;
    attachment?: {
      name: string;
      mimeType: string;
    };
  }>,
  channel: ExperienceChannel = 'chat',
): MemoryStoreSnapshot {
  const sessionId = getClientMemorySessionId();
  const adapter = getBrowserMemoryAdapter();
  const controller = new MemoryController(adapter);

  for (const turn of turns) {
    const trimmed = turn.content.trim();
    if (!trimmed && !turn.attachment) continue;
    const occurredAt =
      typeof turn.createdAt === 'number' && Number.isFinite(turn.createdAt)
        ? new Date(turn.createdAt).toISOString()
        : new Date().toISOString();
    const deterministicId = createDeterministicId(
      'message',
      `${sessionId}:${turn.id}:${turn.role}`,
    );

    try {
      controller.appendExperience({
        id: deterministicId,
        sessionId,
        channel: turn.channel ?? channel,
        role: turn.role,
        content: trimmed || `[Attachment: ${turn.attachment?.name ?? 'file'}]`,
        occurredAt,
        ...(turn.attachment
          ? {
              attachmentMeta: {
                name: turn.attachment.name,
                mimeType: turn.attachment.mimeType,
              },
            }
          : {}),
      });
    } catch {
      // Non-fatal
    }
  }

  return buildCompactMemoryTransportSnapshot(controller.getSnapshot());
}

export interface SyncClientMemoryTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  occurredAt?: string;
  channel?: ExperienceChannel;
  attachmentMeta?: {
    name: string;
    mimeType: string;
  };
}

export async function syncClientMemoryInBackground(params: {
  sessionId?: string;
  userId?: string;
  keepalive?: boolean;
  turns: ReadonlyArray<SyncClientMemoryTurn>;
}): Promise<{
  memorySnapshot?: unknown;
  pueSnapshot?: unknown;
  pueProfileDeleted?: boolean;
} | null> {
  if (typeof fetch !== 'function' || params.turns.length === 0) {
    return null;
  }

  const sessionId = params.sessionId ?? getClientMemorySessionId();
  const adapter = getBrowserMemoryAdapter();
  const memorySnapshot = buildCompactMemoryTransportSnapshot(adapter.readSnapshot());
  const pueSnapshot = getClientPueSnapshot();

  try {
    const response = await fetch('/api/memory-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: Boolean(params.keepalive),
      body: JSON.stringify({
        sessionId,
        ...(params.userId ? { userId: params.userId } : {}),
        turns: params.turns,
        memorySnapshot,
        pueSnapshot,
      }),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      memorySnapshot?: unknown;
      pueSnapshot?: unknown;
      pueProfileDeleted?: boolean;
    };
    if (data?.memorySnapshot) {
      applyIncomingMemorySnapshot(data.memorySnapshot);
    }
    if (data?.pueSnapshot) {
      applyIncomingPueSnapshot(data.pueSnapshot, {
        replace: Boolean(data.pueProfileDeleted),
      });
    }
    return data;
  } catch {
    // Background memory sync is strictly silent and non-blocking
    return null;
  }
}

export function flushClientMemoryBeacon(params: {
  sessionId?: string;
  userId?: string;
  turns: ReadonlyArray<SyncClientMemoryTurn>;
}): void {
  if (params.turns.length === 0 || typeof window === 'undefined') {
    return;
  }

  const sessionId = params.sessionId ?? getClientMemorySessionId();
  const adapter = getBrowserMemoryAdapter();
  const memorySnapshot = buildCompactMemoryTransportSnapshot(adapter.readSnapshot());
  const pueSnapshot = getClientPueSnapshot();

  const payload = JSON.stringify({
    sessionId,
    ...(params.userId ? { userId: params.userId } : {}),
    turns: params.turns,
    memorySnapshot,
    pueSnapshot,
  });

  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const sent = navigator.sendBeacon(
        '/api/memory-sync',
        new Blob([payload], { type: 'application/json' }),
      );
      if (sent) return;
    } catch {
      // Fall back to keepalive fetch
    }
  }

  if (typeof fetch === 'function') {
    void fetch('/api/memory-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: payload,
    }).catch(() => {
      // Non-fatal
    });
  }
}

