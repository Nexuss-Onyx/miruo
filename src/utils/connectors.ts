const MIRUO_COMPOSIO_USER_ID_KEY = 'miruo_composio_user_id_v1';
const ENABLED_CONNECTORS_KEY = 'miruo_enabled_connectors_v1';
const RECENT_CONNECTORS_KEY = 'miruo_recent_connectors_v1';

export function sanitizeConnectorList(raw: unknown, maxItems = 100): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const slug = item.trim().toLowerCase();
    if (!/^[a-z0-9_-]{1,80}$/.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function getOrCreateMiruoUserId(): string {
  if (typeof window === 'undefined') return 'miruo-default-user';
  try {
    const existing = window.localStorage.getItem(MIRUO_COMPOSIO_USER_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{4,80}$/.test(existing)) {
      return existing;
    }
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `miruo_${crypto.randomUUID()}`
        : `miruo_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(MIRUO_COMPOSIO_USER_ID_KEY, generated);
    return generated;
  } catch {
    return 'miruo-default-user';
  }
}

export function loadEnabledConnectors(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(ENABLED_CONNECTORS_KEY);
    if (!raw) return [];
    return sanitizeConnectorList(JSON.parse(raw), 100);
  } catch {
    return [];
  }
}

export function saveEnabledConnectors(slugs: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = sanitizeConnectorList(slugs, 100);
    window.localStorage.setItem(ENABLED_CONNECTORS_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota errors gracefully
  }
}

export function mergeRecentConnectors(
  newlyUsed: string[],
  existing: string[],
  maxItems = 20,
): string[] {
  const cleanNew = sanitizeConnectorList(newlyUsed, maxItems);
  const cleanExisting = sanitizeConnectorList(existing, maxItems);
  const seen = new Set(cleanNew);
  const merged = [...cleanNew];
  for (const slug of cleanExisting) {
    if (!seen.has(slug)) {
      seen.add(slug);
      merged.push(slug);
      if (merged.length >= maxItems) break;
    }
  }
  return merged.slice(0, maxItems);
}

export function loadRecentConnectors(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_CONNECTORS_KEY);
    if (!raw) return [];
    return sanitizeConnectorList(JSON.parse(raw), 20);
  } catch {
    return [];
  }
}

export function saveRecentConnectors(slugs: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = sanitizeConnectorList(slugs, 20);
    window.localStorage.setItem(RECENT_CONNECTORS_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota errors gracefully
  }
}

export function recordRecentConnectors(newlyUsed: string[]): string[] {
  const updated = mergeRecentConnectors(newlyUsed, loadRecentConnectors(), 20);
  saveRecentConnectors(updated);
  return updated;
}
