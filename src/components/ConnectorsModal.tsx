import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Loader2,
  Pin,
  Puzzle,
  Search,
  Unlink,
  X,
} from 'lucide-react';

const PAGE_SIZE = 20;

export interface ConnectorCategoryItem {
  id: string;
  name: string;
}

export interface ConnectorAppItem {
  slug: string;
  name: string;
  logo: string | null;
  description: string;
  categories: Array<{ slug: string; name: string }>;
  toolsCount: number | null;
  isNoAuth: boolean;
  isConnected: boolean;
  connectedAccountId: string | null;
  connectionStatus: string | null;
  isPinnedRecent?: boolean;
}

interface ConnectorsModalProps {
  isOpen: boolean;
  userId: string;
  enabledConnectors: string[];
  recentConnectors: string[];
  onToggleConnector: (slug: string, enable: boolean) => void;
  onClose: () => void;
}

export function ConnectorsModal({
  isOpen,
  userId,
  enabledConnectors,
  recentConnectors,
  onToggleConnector,
  onClose,
}: ConnectorsModalProps) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [activeTab, setActiveTab] = useState<'all' | 'connected'>('all');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [categories, setCategories] = useState<ConnectorCategoryItem[]>([]);
  const [pinnedItems, setPinnedItems] = useState<ConnectorAppItem[]>([]);
  const [items, setItems] = useState<ConnectorAppItem[]>([]);
  const [pageCursors, setPageCursors] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState<number>(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [configured, setConfigured] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [connectingSlug, setConnectingSlug] = useState<string | null>(null);
  const [disconnectingSlug, setDisconnectingSlug] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [fallbackAuthUrl, setFallbackAuthUrl] = useState<{
    slug: string;
    url: string;
  } | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const popupWatchTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recentConnectorsRef = useRef<string[]>(recentConnectors);
  const fetchRequestIdRef = useRef<number>(0);
  const categoriesFetchedRef = useRef<boolean>(false);

  recentConnectorsRef.current = recentConnectors;

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 240);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!isOpen) return;
    const focusTimer = setTimeout(() => {
      searchInputRef.current?.focus();
    }, 40);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    return () => {
      if (popupWatchTimerRef.current) {
        clearInterval(popupWatchTimerRef.current);
      }
    };
  }, []);

  const fetchCategories = useCallback(async () => {
    if (categoriesFetchedRef.current) return;
    try {
      const res = await fetch('/api/composio/categories');
      if (!res.ok) return;
      const data = (await res.json()) as {
        configured?: boolean;
        categories?: ConnectorCategoryItem[];
      };
      if (Array.isArray(data.categories)) {
        setCategories(data.categories);
        categoriesFetchedRef.current = true;
      }
    } catch {
      // Categories are optional
    }
  }, []);

  const fetchToolkitsPage = useCallback(
    async (cursorForPage: string | null) => {
      if (!isOpen) return;
      const requestId = ++fetchRequestIdRef.current;
      setIsLoading(true);
      setModalError(null);
      try {
        const params = new URLSearchParams({
          userId,
          limit: String(PAGE_SIZE),
          clientOrigin: window.location.origin,
        });
        if (debouncedSearch) params.set('search', debouncedSearch);
        if (selectedCategory !== 'all' && !debouncedSearch) {
          params.set('category', selectedCategory);
        }
        if (activeTab === 'connected') {
          params.set('connectedOnly', 'true');
        }
        if (cursorForPage) {
          params.set('cursor', cursorForPage);
        }
        const recentSlice = recentConnectorsRef.current.slice(0, 8);
        if (recentSlice.length > 0) {
          params.set('recent', recentSlice.join(','));
        }

        const res = await fetch(`/api/composio/toolkits?${params.toString()}`);
        const data = (await res.json()) as {
          configured?: boolean;
          pinnedItems?: ConnectorAppItem[];
          items?: ConnectorAppItem[];
          cursor?: string | null;
          error?: string;
        };
        if (requestId !== fetchRequestIdRef.current) return;

        if (data.configured === false) {
          setConfigured(false);
          setPinnedItems([]);
          setItems([]);
          setNextCursor(null);
          return;
        }
        setConfigured(true);
        if (data.error) {
          setModalError(data.error);
        }
        setPinnedItems(Array.isArray(data.pinnedItems) ? data.pinnedItems : []);
        setItems(Array.isArray(data.items) ? data.items : []);
        setNextCursor(data.cursor ?? null);
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0;
        }
      } catch {
        if (requestId !== fetchRequestIdRef.current) return;
        setModalError('Failed to load connectors. Please try again.');
      } finally {
        if (requestId === fetchRequestIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    [isOpen, userId, debouncedSearch, selectedCategory, activeTab],
  );

  useEffect(() => {
    if (!isOpen) return;
    void fetchCategories();
  }, [isOpen, fetchCategories]);

  useEffect(() => {
    if (!isOpen) return;
    setPageCursors([null]);
    setPageIndex(0);
    void fetchToolkitsPage(null);
  }, [isOpen, fetchToolkitsPage]);

  const refreshCurrentPage = useCallback(() => {
    const activeCursor = pageCursors[pageIndex] ?? null;
    void fetchToolkitsPage(activeCursor);
  }, [fetchToolkitsPage, pageCursors, pageIndex]);

  const handleNextPage = () => {
    if (!nextCursor || isLoading) return;
    const nextIdx = pageIndex + 1;
    setPageCursors((prev) => {
      const updated = prev.slice(0, nextIdx);
      updated.push(nextCursor);
      return updated;
    });
    setPageIndex(nextIdx);
    void fetchToolkitsPage(nextCursor);
  };

  const handlePreviousPage = () => {
    if (pageIndex <= 0 || isLoading) return;
    const prevIdx = pageIndex - 1;
    const prevCursor = pageCursors[prevIdx] ?? null;
    setPageIndex(prevIdx);
    void fetchToolkitsPage(prevCursor);
  };

  const stopAuthPolling = useCallback(() => {
    if (popupWatchTimerRef.current) {
      clearInterval(popupWatchTimerRef.current);
      popupWatchTimerRef.current = null;
    }
  }, []);

  const startAuthPolling = useCallback(
    (targetSlug: string) => {
      stopAuthPolling();
      let elapsedMs = 0;
      popupWatchTimerRef.current = setInterval(() => {
        elapsedMs += 2000;
        if (elapsedMs > 180_000) {
          stopAuthPolling();
          setConnectingSlug((prev) => (prev === targetSlug ? null : prev));
          return;
        }
        void (async () => {
          try {
            const statusParams = new URLSearchParams({
              userId,
              toolkitSlug: targetSlug,
              clientOrigin: window.location.origin,
            });
            const checkRes = await fetch(`/api/composio/status?${statusParams.toString()}`);
            if (!checkRes.ok) return;
            const checkData = (await checkRes.json()) as { isConnected?: boolean };
            if (checkData.isConnected) {
              stopAuthPolling();
              onToggleConnector(targetSlug, true);
              setConnectingSlug(null);
              setFallbackAuthUrl(null);
              refreshCurrentPage();
            }
          } catch {
            // Keep polling quietly while user finishes OAuth in popup/tab
          }
        })();
      }, 2000);
    },
    [onToggleConnector, refreshCurrentPage, stopAuthPolling, userId],
  );

  useEffect(() => {
    if (!isOpen) return;

    const applyAuthPayload = (data: {
      type?: string;
      toolkit?: string;
      ok?: boolean;
      error?: string | null;
    }) => {
      if (data?.type !== 'COMPOSIO_AUTH_COMPLETE') return;
      stopAuthPolling();
      setConnectingSlug(null);
      setFallbackAuthUrl(null);
      if (data.ok && data.toolkit) {
        onToggleConnector(data.toolkit.toLowerCase(), true);
        refreshCurrentPage();
      } else if (!data.ok) {
        setModalError(data.error || 'Authorization did not complete.');
      }
    };

    const handleMessage = (event: MessageEvent) => {
      const data = event.data as
        | { type?: string; toolkit?: string; ok?: boolean; error?: string | null }
        | undefined;
      if (data) applyAuthPayload(data);
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('miruo_composio_auth');
        channel.onmessage = (event) => {
          const data = event.data as
            | { type?: string; toolkit?: string; ok?: boolean; error?: string | null }
            | undefined;
          if (data) applyAuthPayload(data);
        };
      }
    } catch {
      // Ignore BroadcastChannel unavailability
    }

    const handleReturnFocus = () => {
      if (!connectingSlug) return;
      void (async () => {
        try {
          const statusParams = new URLSearchParams({
            userId,
            toolkitSlug: connectingSlug,
            clientOrigin: window.location.origin,
          });
          const checkRes = await fetch(`/api/composio/status?${statusParams.toString()}`);
          if (!checkRes.ok) return;
          const checkData = (await checkRes.json()) as { isConnected?: boolean };
          if (checkData.isConnected) {
            stopAuthPolling();
            onToggleConnector(connectingSlug, true);
            setConnectingSlug(null);
            setFallbackAuthUrl(null);
            refreshCurrentPage();
          }
        } catch {
          // Ignore focus re-check errors
        }
      })();
    };

    window.addEventListener('message', handleMessage);
    window.addEventListener('focus', handleReturnFocus);
    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('focus', handleReturnFocus);
      if (channel) {
        channel.close();
      }
    };
  }, [isOpen, connectingSlug, userId, refreshCurrentPage, onToggleConnector, stopAuthPolling]);

  const handleConnect = async (app: ConnectorAppItem) => {
    if (app.isNoAuth) {
      onToggleConnector(app.slug, !enabledConnectors.includes(app.slug));
      return;
    }
    setConnectingSlug(app.slug);
    setModalError(null);
    setFallbackAuthUrl(null);
    try {
      const res = await fetch('/api/composio/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          toolkitSlug: app.slug,
          clientOrigin: window.location.origin,
        }),
      });
      const data = (await res.json()) as {
        redirectUrl?: string | null;
        error?: string;
      };
      if (!res.ok || !data.redirectUrl) {
        throw new Error(data.error || `Could not start authorization for ${app.name}.`);
      }

      const popup = window.open(
        data.redirectUrl,
        'composio_oauth_popup',
        'width=620,height=720',
      );
      if (!popup) {
        setFallbackAuthUrl({ slug: app.slug, url: data.redirectUrl });
        setConnectingSlug(null);
        return;
      }

      startAuthPolling(app.slug);
    } catch (err) {
      setConnectingSlug(null);
      setModalError(err instanceof Error ? err.message : 'Failed to connect app.');
    }
  };

  const handleDisconnect = async (app: ConnectorAppItem) => {
    if (!app.connectedAccountId) return;
    setDisconnectingSlug(app.slug);
    setModalError(null);
    try {
      const res = await fetch(
        `/api/composio/connections/${encodeURIComponent(app.connectedAccountId)}?userId=${encodeURIComponent(userId)}`,
        { method: 'DELETE' },
      );
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to disconnect account.');
      }
      onToggleConnector(app.slug, false);
      refreshCurrentPage();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to disconnect account.');
    } finally {
      setDisconnectingSlug(null);
    }
  };

  if (!isOpen) return null;

  const renderAppCard = (app: ConnectorAppItem, isPinned = false) => {
    const isEnabled = enabledConnectors.includes(app.slug);
    const isBusy = connectingSlug === app.slug || disconnectingSlug === app.slug;
    const canToggle = app.isConnected || app.isNoAuth;

    return (
      <div
        key={app.slug}
        className="flex flex-col justify-between gap-3 rounded-2xl border border-zinc-950/10 bg-white/75 p-3.5 transition-colors hover:border-zinc-950/20 dark:border-white/10 dark:bg-zinc-900/60 dark:hover:border-white/20"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-zinc-950/10 bg-zinc-100 dark:border-white/10 dark:bg-zinc-950">
            {app.logo ? (
              <img
                src={app.logo}
                alt={`${app.name} logo`}
                className="h-6 w-6 object-contain"
                loading="lazy"
              />
            ) : (
              <span className="text-sm font-bold text-zinc-950 dark:text-white">
                {app.name.slice(0, 1).toUpperCase()}
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate text-sm font-semibold text-zinc-950 dark:text-zinc-100">
                {app.name}
              </h3>
              <div className="flex shrink-0 items-center gap-1">
                {isPinned && (
                  <span
                    title="Recently used"
                    className="inline-flex items-center gap-0.5 rounded-md bg-zinc-950/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-white/10 dark:text-zinc-300"
                  >
                    <Pin className="h-2.5 w-2.5" />
                    Recent
                  </span>
                )}
                {app.isConnected && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
                    <Check className="h-3 w-3" />
                    Connected
                  </span>
                )}
              </div>
            </div>
            <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
              {app.description || `${app.name} tools & actions for Miruo`}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-zinc-950/[0.07] pt-2.5 dark:border-white/[0.08]">
          <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
            {typeof app.toolsCount === 'number' && app.toolsCount > 0 ? (
              <span>{app.toolsCount} tools</span>
            ) : app.isNoAuth ? (
              <span>No auth required</span>
            ) : (
              <span>OAuth</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {app.isConnected && app.connectedAccountId && (
              <button
                type="button"
                onClick={() => {
                  void handleDisconnect(app);
                }}
                disabled={isBusy}
                title={`Disconnect ${app.name}`}
                aria-label={`Disconnect ${app.name}`}
                className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-zinc-500 transition-colors hover:bg-red-500/10 hover:text-red-600 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-red-500/15 dark:hover:text-red-300"
              >
                {disconnectingSlug === app.slug ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Unlink className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {canToggle ? (
              <button
                type="button"
                role="switch"
                aria-checked={isEnabled}
                aria-label={`Enable ${app.name} for Miruo`}
                onClick={() => onToggleConnector(app.slug, !isEnabled)}
                className={`relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none ${
                  isEnabled
                    ? 'bg-zinc-950 dark:bg-white'
                    : 'bg-zinc-300 dark:bg-zinc-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full shadow-xs transition-transform ${
                    isEnabled
                      ? 'translate-x-5 bg-white dark:bg-zinc-950'
                      : 'translate-x-1 bg-white dark:bg-zinc-200'
                  }`}
                />
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  void handleConnect(app);
                }}
                className="chrome-button-primary inline-flex h-7.5 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none disabled:opacity-60"
              >
                {connectingSlug === app.slug ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>Connecting...</span>
                  </>
                ) : (
                  <span>Connect</span>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const hasAnyItems = pinnedItems.length > 0 || items.length > 0;
  const showPagination = configured && !isLoading && (pageIndex > 0 || Boolean(nextCursor));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Connectors"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 dark:bg-black/75 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="chrome-frame flex max-h-[88dvh] w-full max-w-3xl flex-col overflow-hidden rounded-[24px]">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-zinc-950/10 px-5 py-4 dark:border-white/10 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-950/10 bg-white/80 text-zinc-950 dark:border-white/10 dark:bg-zinc-900 dark:text-white">
              <Puzzle className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-zinc-950 dark:text-white">
                Connectors
              </h2>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Connect your favorite tools and let Miruo take action across 1,000+ apps.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Connectors modal"
            className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search + Filter Controls */}
        {configured && (
          <div className="flex flex-col gap-3 border-b border-zinc-950/10 px-5 py-3.5 dark:border-white/10 sm:px-6">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-zinc-500 dark:text-zinc-400" />
                <label htmlFor="miruo-connectors-search" className="sr-only">
                  Search connectors
                </label>
                <input
                  id="miruo-connectors-search"
                  ref={searchInputRef}
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Search 1,000+ apps (Gmail, GitHub, Slack, Notion...)"
                  className="h-9.5 w-full rounded-xl border border-zinc-950/12 bg-white/80 pr-3 pl-9 text-sm text-zinc-950 placeholder:text-zinc-500 focus:border-zinc-950/35 focus:outline-none dark:border-white/12 dark:bg-zinc-900/75 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/35"
                />
              </div>

              {categories.length > 0 && !debouncedSearch && (
                <select
                  aria-label="Filter by category"
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  className="h-9.5 rounded-xl border border-zinc-950/12 bg-white/80 px-3 text-xs font-medium text-zinc-950 focus:border-zinc-950/35 focus:outline-none dark:border-white/12 dark:bg-zinc-900/75 dark:text-zinc-100 dark:focus:border-white/35 sm:w-44"
                >
                  <option value="all">All Categories</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 rounded-xl border border-zinc-950/10 bg-zinc-950/[0.04] p-0.5 dark:border-white/10 dark:bg-white/[0.04]">
                <button
                  type="button"
                  onClick={() => setActiveTab('all')}
                  className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                    activeTab === 'all'
                      ? 'bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-white'
                      : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  All Apps
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('connected')}
                  className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                    activeTab === 'connected'
                      ? 'bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-white'
                      : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  Connected
                </button>
              </div>

              {enabledConnectors.length > 0 && (
                <span className="font-mono-code text-xs font-medium text-zinc-600 dark:text-zinc-400">
                  {enabledConnectors.length} enabled for chat
                </span>
              )}
            </div>
          </div>
        )}

        {/* Banners */}
        {modalError && (
          <div className="mx-5 mt-3 rounded-xl border border-red-500/25 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 sm:mx-6">
            {modalError}
          </div>
        )}

        {fallbackAuthUrl && (
          <div className="mx-5 mt-3 flex items-center justify-between gap-3 rounded-xl border border-zinc-950/12 bg-white/80 px-3.5 py-2.5 text-xs text-zinc-950 dark:border-white/12 dark:bg-zinc-900/80 dark:text-zinc-100 sm:mx-6">
            <span>Popup was blocked by your browser. Continue authorization in a new tab:</span>
            <a
              href={fallbackAuthUrl.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                const slug = fallbackAuthUrl.slug;
                setFallbackAuthUrl(null);
                setConnectingSlug(slug);
                startAuthPolling(slug);
              }}
              className="chrome-button-primary inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium"
            >
              <span>Authorize</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        )}

        {/* Body */}
        <div
          ref={scrollContainerRef}
          className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6"
        >
          {!configured ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-950/15 bg-white/60 px-6 py-12 text-center dark:border-white/15 dark:bg-zinc-900/40">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-zinc-950/[0.06] text-zinc-950 dark:bg-white/10 dark:text-white">
                <Puzzle className="h-5 w-5" />
              </div>
              <h3 className="mt-3.5 text-sm font-semibold text-zinc-950 dark:text-white">
                Composio Connectors Ready to Configure
              </h3>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                Add{' '}
                <code className="font-mono-code rounded bg-zinc-950/[0.06] px-1.5 py-0.5 text-zinc-950 dark:bg-white/10 dark:text-white">
                  COMPOSIO_API_KEY
                </code>{' '}
                in{' '}
                <strong className="font-semibold text-zinc-950 dark:text-white">
                  Settings &gt; Secrets
                </strong>{' '}
                to unlock 1,000+ prebuilt app integrations (Gmail, Slack, GitHub, Notion, Google
                Calendar, and more).
              </p>
            </div>
          ) : isLoading ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="h-28 animate-pulse rounded-2xl border border-zinc-950/10 bg-zinc-950/[0.04] dark:border-white/10 dark:bg-white/[0.04]"
                />
              ))}
            </div>
          ) : !hasAnyItems ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-zinc-950/10 bg-white/60 px-6 py-12 text-center dark:border-white/10 dark:bg-zinc-900/40">
              <p className="text-sm font-medium text-zinc-950 dark:text-white">
                {activeTab === 'connected'
                  ? 'No connected apps yet'
                  : 'No matching connectors found'}
              </p>
              <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                {activeTab === 'connected'
                  ? 'Switch to All Apps to search and connect from 1,000+ integrations.'
                  : 'Try a different search term or category.'}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {pinnedItems.length > 0 && (
                <div>
                  <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                    <Pin className="h-3 w-3" />
                    <span>Pinned · Recently Used</span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {pinnedItems.map((app) => renderAppCard(app, true))}
                  </div>
                </div>
              )}

              {items.length > 0 && (
                <div>
                  {pinnedItems.length > 0 && (
                    <div className="mb-2.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                      Top Apps
                    </div>
                  )}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {items.map((app) => renderAppCard(app, false))}
                  </div>
                </div>
              )}

              {showPagination && (
                <div className="flex items-center justify-between border-t border-zinc-950/10 pt-3.5 dark:border-white/10">
                  <button
                    type="button"
                    disabled={pageIndex === 0 || isLoading}
                    onClick={handlePreviousPage}
                    className="inline-flex h-8.5 items-center gap-1.5 rounded-xl border border-zinc-950/12 bg-white/80 px-3 text-xs font-medium text-zinc-950 transition-colors hover:bg-zinc-950/[0.06] disabled:pointer-events-none disabled:opacity-40 dark:border-white/12 dark:bg-zinc-900/75 dark:text-zinc-100 dark:hover:bg-white/10"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    <span>Previous</span>
                  </button>

                  <span className="font-mono-code text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    Page {pageIndex + 1}
                  </span>

                  <button
                    type="button"
                    disabled={!nextCursor || isLoading}
                    onClick={handleNextPage}
                    className="inline-flex h-8.5 items-center gap-1.5 rounded-xl border border-zinc-950/12 bg-white/80 px-3 text-xs font-medium text-zinc-950 transition-colors hover:bg-zinc-950/[0.06] disabled:pointer-events-none disabled:opacity-40 dark:border-white/12 dark:bg-zinc-900/75 dark:text-zinc-100 dark:hover:bg-white/10"
                  >
                    <span>Next</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
