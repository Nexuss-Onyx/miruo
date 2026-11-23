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
}

export interface DayGroup {
  dayKey: string;
  label: string;
  messages: ChatMessage[];
}

export interface ContextPayload {
  messages: Array<{
    role: MessageRole;
    content: string;
    attachment?: {
      mimeType: string;
      data: string;
    };
  }>;
  contextSummary: string;
}

export const STREAM_STORAGE_KEY = 'miruo_stream_v1';
export const THEME_STORAGE_KEY = 'miruo_theme_v1';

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
  const persistable = messages.filter((m) => !m.isError && (m.content.trim().length > 0 || Boolean(m.attachment)));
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
      }));
      window.localStorage.setItem(STREAM_STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // Ignore storage write failures gracefully
    }
  }
}

export function loadTheme(): ThemePolarity {
  if (typeof window === 'undefined' || !window.localStorage) {
    return 'dark';
  }
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveTheme(theme: ThemePolarity): void {
  if (typeof window === 'undefined') {
    return;
  }
  const root = document.documentElement;
  if (theme === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage write failures
  }
}
