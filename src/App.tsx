import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Box,
  Check,
  Contrast,
  Copy,
  Ear,
  Pause,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { MiruoMark, MiruoPresence } from './components/MiruoMascot';
import { MiniChairPresence } from './components/MiniChairPresence';
import { PlayVoiceIcon } from './components/PlayVoiceIcon';
import { MicVoiceIcon } from './components/MicVoiceIcon';
import { ListenSessionsPanel } from './components/ListenSessionsPanel';
import { MessageContent } from './components/MessageContent';
import { StreamComposer } from './components/StreamComposer';
import { LiveVoiceStage } from './components/LiveVoiceStage';
import { ConnectorsModal } from './components/ConnectorsModal';
import { ListenActivationModal } from './components/ListenActivationModal';
import { ListenRecordingBanner } from './components/ListenRecordingBanner';
import { ListenSessionCard } from './components/ListenSessionCard';
import { ListenLibraryDrawer } from './components/ListenLibraryDrawer';
import { ListenSessionModal } from './components/ListenSessionModal';
import { useLiveStream } from './hooks/useLiveStream';
import { useListenManager } from './hooks/useListenManager';
import type { ListenSession, ListenSessionType } from './listen/contracts';
import type { ListenSourceCitation } from './listen/search';
import {
  getOrCreateMiruoUserId,
  loadEnabledConnectors,
  loadRecentConnectors,
  recordRecentConnectors,
  saveEnabledConnectors,
} from './utils/connectors';
import {
  applyIncomingMemorySnapshot,
  applyIncomingPueSnapshot,
  applyTheme,
  buildHierarchicalContextPayload,
  commitClientExperienceTurns,
  createMessageId,
  flushClientMemoryBeacon,
  formatMessageTime,
  getClientMemorySessionId,
  getClientTimeContext,
  getSystemTheme,
  getTimeAwareGreeting,
  groupMessagesByDay,
  loadSavedThemeOverride,
  loadTheme,
  loadThread,
  saveTheme,
  saveThread,
  searchMessages,
  subscribeToSystemTheme,
  syncClientMemoryInBackground,
  type ChatMessage,
  type MessageAttachment,
  type SyncClientMemoryTurn,
  type ThemePolarity,
} from './utils/thread';

export default function App() {
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadThread());
  const [theme, setTheme] = useState<ThemePolarity>(() => loadTheme());
  const [inputValue, setInputValue] = useState('');
  const [attachment, setAttachment] = useState<MessageAttachment | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [isHomeView, setIsHomeView] = useState(true);
  const [isLiveMode, setIsLiveMode] = useState(false);
  const [liveSurface, setLiveSurface] = useState<'voice' | 'keyboard'>('voice');
  const [lastLiveAssistantText, setLastLiveAssistantText] = useState('');
  const [isConnectorsOpen, setIsConnectorsOpen] = useState(false);
  const [show3DChair, setShow3DChair] = useState(false);
  const [selectedListenType, setSelectedListenType] = useState<ListenSessionType>('other');
  const [isListenActivationOpen, setIsListenActivationOpen] = useState(false);
  const [isStartingListen, setIsStartingListen] = useState(false);
  const [isListenLibraryOpen, setIsListenLibraryOpen] = useState(false);
  const [isSessionsPanelOpen, setIsSessionsPanelOpen] = useState(false);
  const [listenInspectorTarget, setListenInspectorTarget] = useState<{
    sessionId: string;
    chunkId?: string | null;
    timestampMs?: number | null;
  } | null>(null);
  const [activeToolStatus, setActiveToolStatus] = useState<string | null>(null);
  const [miruoUserId] = useState<string>(() => getOrCreateMiruoUserId());
  const [enabledConnectors, setEnabledConnectors] = useState<string[]>(() =>
    loadEnabledConnectors(),
  );
  const [recentConnectors, setRecentConnectors] = useState<string[]>(() =>
    loadRecentConnectors(),
  );

  const abortControllerRef = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const streamContentRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const bottomAnchorRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isNearBottomRef = useRef(true);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticResetTimerRef = useRef<number | null>(null);
  const wasEmptyStateRef = useRef(true);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const enabledConnectorsAtModalOpenRef = useRef<string | null>(null);
  const authCompletedWhileOpenRef = useRef<boolean>(false);
  const pendingLiveTurnsRef = useRef<SyncClientMemoryTurn[]>([]);

  const handleAttachStoppedListenSession = useCallback((stoppedSession: ListenSession) => {
    setMessages((prev) => {
      if (prev.some((m) => m.listenSessionId === stoppedSession.sessionId)) {
        return prev;
      }
      const cardMessage: ChatMessage = {
        id: createMessageId(),
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
        listenSessionId: stoppedSession.sessionId,
      };
      const next = [...prev, cardMessage];
      messagesRef.current = next;
      return next;
    });
    setIsHomeView(false);
    isNearBottomRef.current = true;
  }, []);

  const listenManager = useListenManager({
    userId: miruoUserId,
    onSessionAttachedToStream: handleAttachStoppedListenSession,
  });

  const pinnedListenSessionSummary = useMemo(() => {
    if (!listenManager.pinnedSessionId) return null;
    const found = listenManager.sessionMap.get(listenManager.pinnedSessionId);
    return found ? { sessionId: found.sessionId, title: found.title } : null;
  }, [listenManager.pinnedSessionId, listenManager.sessionMap]);

  const isListenRecordingActive =
    Boolean(listenManager.activeSession) &&
    (listenManager.recorderState === 'recording' ||
      listenManager.recorderState === 'paused' ||
      listenManager.recorderState === 'stopping');

  const hasMessages = messages.length > 0;
  const showEmptyState = !hasMessages || isHomeView || isLiveMode;

  const flushPendingLiveSync = useCallback(
    (options?: { keepalive?: boolean; beacon?: boolean }) => {
      if (pendingLiveTurnsRef.current.length === 0) return;
      const turnsToSync = pendingLiveTurnsRef.current.splice(0);
      const sessionId = getClientMemorySessionId();
      if (options?.beacon) {
        flushClientMemoryBeacon({
          sessionId,
          userId: miruoUserId,
          turns: turnsToSync,
        });
        return;
      }
      void syncClientMemoryInBackground({
        sessionId,
        userId: miruoUserId,
        keepalive: options?.keepalive,
        turns: turnsToSync,
      });
    },
    [miruoUserId],
  );

  const getLiveContextPayload = useCallback(() => {
    const currentMessages = messagesRef.current;
    const hierarchical = buildHierarchicalContextPayload(currentMessages, 16);
    return {
      sessionId: hierarchical.sessionId,
      messages: hierarchical.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      })),
      contextSummary: hierarchical.contextSummary,
      memorySnapshot: hierarchical.memorySnapshot,
      pueSnapshot: hierarchical.pueSnapshot,
      listenSnapshot: listenManager.transportSnapshot,
      pinnedListenSessionId: listenManager.pinnedSessionId,
      userId: miruoUserId,
      enabledToolkits: enabledConnectors,
      clientOrigin: typeof window !== 'undefined' ? window.location.origin : '',
      ...getClientTimeContext(),
    };
  }, [enabledConnectors, listenManager.pinnedSessionId, listenManager.transportSnapshot, miruoUserId]);

  const handleLiveTurnMessage = useCallback(
    (role: 'user' | 'assistant', content: string, listenCitations?: ListenSourceCitation[]) => {
      const trimmed = content.trim();
      if (!trimmed) return;
      const msgId = createMessageId();
      const createdAt = Date.now();
      const occurredAt = new Date(createdAt).toISOString();

      if (role === 'user') {
        setLastLiveAssistantText('');
      } else {
        setLastLiveAssistantText(trimmed);
      }

      setMessages((prev) => {
        const next = [
          ...prev,
          {
            id: msgId,
            role,
            content: trimmed,
            createdAt,
            ...(role === 'assistant' && listenCitations && listenCitations.length > 0
              ? { listenCitations }
              : {}),
          },
        ];
        messagesRef.current = next;
        return next;
      });

      commitClientExperienceTurns(
        [{ id: msgId, role, content: trimmed, createdAt, channel: 'live' }],
        'live',
      );

      pendingLiveTurnsRef.current.push({
        id: msgId,
        role,
        content: trimmed,
        occurredAt,
        channel: 'live',
      });
      if (role === 'assistant') {
        flushPendingLiveSync();
      }
    },
    [flushPendingLiveSync],
  );

  const handleLiveMemorySync = useCallback(
    (
      snapshot: Parameters<typeof applyIncomingMemorySnapshot>[0],
      pueSnapshot?: Parameters<typeof applyIncomingPueSnapshot>[0],
      pueProfileDeleted?: boolean,
    ) => {
      applyIncomingMemorySnapshot(snapshot);
      if (pueSnapshot) {
        applyIncomingPueSnapshot(pueSnapshot, { replace: Boolean(pueProfileDeleted) });
      }
    },
    [],
  );

  const {
    liveState,
    micStatus,
    isListening,
    isMuted,
    audioLevel,
    interimText,
    liveError,
    liveToolStatus,
    pendingAuthUrl,
    clearPendingAuthUrl,
    startSession: startLiveSession,
    endSession: endLiveSession,
    sendTextPrompt: sendLiveTextPrompt,
    toggleMic,
  } = useLiveStream({
    onTurnMessage: handleLiveTurnMessage,
    onMemorySync: handleLiveMemorySync,
    getLiveContext: getLiveContextPayload,
  });

  const handleEnterLive = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery('');
    setIsHomeView(true);
    setLastLiveAssistantText('');
    setLiveSurface('voice');
    setIsLiveMode(true);
    if (enabledConnectors.length > 0) {
      setRecentConnectors(recordRecentConnectors(enabledConnectors));
    }
    void startLiveSession({
      withMic: true,
      ...getLiveContextPayload(),
    });
  }, [enabledConnectors, getLiveContextPayload, startLiveSession]);

  const handleExitLive = useCallback(() => {
    setIsLiveMode(false);
    setLiveSurface('voice');
    endLiveSession('idle');
    flushPendingLiveSync({ keepalive: true });
  }, [endLiveSession, flushPendingLiveSync]);

  useEffect(() => {
    const handleVisibilityOrHide = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingLiveSync({ beacon: true });
      }
    };
    const handlePageHide = () => {
      flushPendingLiveSync({ beacon: true });
    };
    document.addEventListener('visibilitychange', handleVisibilityOrHide);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrHide);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [flushPendingLiveSync]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('miruo_composio_auth');
    channel.onmessage = (event) => {
      const payload = event.data as { type?: string; ok?: boolean } | null;
      if (payload?.type === 'COMPOSIO_AUTH_COMPLETE' && payload.ok) {
        clearPendingAuthUrl();
        if (isConnectorsOpen) {
          authCompletedWhileOpenRef.current = true;
        } else if (isLiveMode) {
          void startLiveSession({
            withMic: !isMuted && micStatus !== 'denied' && micStatus !== 'unavailable',
            ...getLiveContextPayload(),
          });
        }
      }
    };
    return () => channel.close();
  }, [
    clearPendingAuthUrl,
    getLiveContextPayload,
    isConnectorsOpen,
    isLiveMode,
    isMuted,
    micStatus,
    startLiveSession,
  ]);

  useEffect(() => {
    saveThread(messages);
  }, [messages]);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    return subscribeToSystemTheme((systemTheme) => {
      if (!loadSavedThemeOverride()) {
        setTheme(systemTheme);
      }
    });
  }, []);

  useEffect(() => {
    saveEnabledConnectors(enabledConnectors);
  }, [enabledConnectors]);

  const handleOpenConnectors = useCallback(() => {
    enabledConnectorsAtModalOpenRef.current = JSON.stringify([...enabledConnectors].sort());
    authCompletedWhileOpenRef.current = false;
    setIsConnectorsOpen(true);
  }, [enabledConnectors]);

  const handleCloseConnectors = useCallback(() => {
    setIsConnectorsOpen(false);
    const prevKey = enabledConnectorsAtModalOpenRef.current;
    const nextKey = JSON.stringify([...enabledConnectors].sort());
    enabledConnectorsAtModalOpenRef.current = null;
    const authUpdated = authCompletedWhileOpenRef.current;
    authCompletedWhileOpenRef.current = false;

    if (isLiveMode && (prevKey !== nextKey || authUpdated)) {
      if (enabledConnectors.length > 0) {
        setRecentConnectors(recordRecentConnectors(enabledConnectors));
      }
      void startLiveSession({
        withMic: !isMuted && micStatus !== 'denied' && micStatus !== 'unavailable',
        ...getLiveContextPayload(),
      });
    }
  }, [
    enabledConnectors,
    getLiveContextPayload,
    isLiveMode,
    isMuted,
    micStatus,
    startLiveSession,
  ]);

  const handleToggleConnector = useCallback((slug: string, enable: boolean) => {
    const clean = slug.trim().toLowerCase();
    if (!clean) return;
    setEnabledConnectors((prev) => {
      if (enable) {
        return prev.includes(clean) ? prev : [...prev, clean];
      }
      return prev.filter((item) => item !== clean);
    });
    if (enable) {
      setRecentConnectors(recordRecentConnectors([clean]));
    }
  }, []);

  // Global Cmd/Ctrl+K shortcut & Escape exit from Live Focus or Search
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (isLiveMode || showEmptyState) return;
        e.preventDefault();
        setIsSearchOpen((prev) => {
          const next = !prev;
          if (!next) {
            setSearchQuery('');
          }
          return next;
        });
      } else if (e.key === 'Escape') {
        if (isLiveMode) {
          handleExitLive();
        } else if (isSearchOpen) {
          setIsSearchOpen(false);
          setSearchQuery('');
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [handleExitLive, isLiveMode, isSearchOpen, showEmptyState]);

  useEffect(() => {
    if (isSearchOpen) {
      searchInputRef.current?.focus();
    }
  }, [isSearchOpen]);

  useEffect(() => {
    return () => {
      if (programmaticResetTimerRef.current !== null) {
        window.clearTimeout(programmaticResetTimerRef.current);
      }
    };
  }, []);

  const getTargetBottomScrollTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const anchor = bottomAnchorRef.current;
    if (!container || !anchor) return 0;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const dockHeight = dockRef.current?.getBoundingClientRect().height ?? 120;
    const clearance = dockHeight + 24;
    const containerRect = container.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const anchorBottomInContent =
      anchorRect.bottom - containerRect.top + container.scrollTop;
    const desiredTop = anchorBottomInContent - (container.clientHeight - clearance);
    return Math.max(0, Math.min(maxScrollTop, desiredTop));
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'smooth') => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const targetTop = getTargetBottomScrollTop();
      isNearBottomRef.current = true;
      setShowScrollBottom(false);

      if (programmaticResetTimerRef.current !== null) {
        window.clearTimeout(programmaticResetTimerRef.current);
        programmaticResetTimerRef.current = null;
      }
      isProgrammaticScrollRef.current = true;

      if (behavior === 'auto') {
        container.scrollTop = targetTop;
        programmaticResetTimerRef.current = window.setTimeout(() => {
          isProgrammaticScrollRef.current = false;
        }, 60);
      } else {
        container.scrollTo({ top: targetTop, behavior: 'smooth' });
        programmaticResetTimerRef.current = window.setTimeout(() => {
          isProgrammaticScrollRef.current = false;
        }, 480);
      }
    },
    [getTargetBottomScrollTop],
  );

  const handleUserScrollIntent = useCallback(() => {
    if (isProgrammaticScrollRef.current) {
      isProgrammaticScrollRef.current = false;
      if (programmaticResetTimerRef.current !== null) {
        window.clearTimeout(programmaticResetTimerRef.current);
        programmaticResetTimerRef.current = null;
      }
    }
  }, []);

  const handleStreamScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const targetTop = getTargetBottomScrollTop();
    const distanceAboveLatest = targetTop - container.scrollTop;

    if (!isProgrammaticScrollRef.current) {
      isNearBottomRef.current = Math.abs(container.scrollTop - targetTop) < 110;
    }

    setShowScrollBottom(distanceAboveLatest > 160);
  }, [getTargetBottomScrollTop]);

  useLayoutEffect(() => {
    if (!showEmptyState && wasEmptyStateRef.current) {
      scrollToBottom('auto');
    }
    wasEmptyStateRef.current = showEmptyState;
  }, [showEmptyState, scrollToBottom]);

  useEffect(() => {
    if (showEmptyState) return;
    if (isNearBottomRef.current) {
      scrollToBottom(isStreaming ? 'auto' : 'smooth');
    }
  }, [messages, isStreaming, showEmptyState, scrollToBottom]);

  useEffect(() => {
    if (showEmptyState) return;
    const contentEl = streamContentRef.current;
    const containerEl = scrollContainerRef.current;
    if (!contentEl || !containerEl || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      if (isNearBottomRef.current) {
        scrollToBottom('auto');
      } else {
        const targetTop = getTargetBottomScrollTop();
        setShowScrollBottom(targetTop - containerEl.scrollTop > 160);
      }
    });

    observer.observe(contentEl);
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [showEmptyState, scrollToBottom, getTargetBottomScrollTop]);

  const filteredMessages = useMemo(
    () => (isSearchOpen && searchQuery.trim() ? searchMessages(messages, searchQuery) : messages),
    [messages, isSearchOpen, searchQuery],
  );

  const dayGroups = useMemo(() => groupMessagesByDay(filteredMessages), [filteredMessages]);

  const mascotState: 'idle' | 'typing' | 'thinking' =
    isStreaming || liveState === 'thinking' || liveState === 'connecting'
      ? 'thinking'
      : isComposerFocused || inputValue.length > 0
        ? 'typing'
        : 'idle';

  const sendMessage = useCallback(
    async (overrideMessages?: ChatMessage[]) => {
      if (!overrideMessages && isLiveMode && !attachment) {
        const trimmed = inputValue.trim();
        if (!trimmed) return;
        setInputValue('');
        const liveContext = getLiveContextPayload();
        void sendLiveTextPrompt(trimmed, liveContext.contextSummary, liveContext);
        return;
      }

      let currentThread: ChatMessage[];

      if (overrideMessages) {
        currentThread = overrideMessages;
      } else {
        const trimmed = inputValue.trim();
        if (!trimmed && !attachment) return;

        const userMsg: ChatMessage = {
          id: createMessageId(),
          role: 'user',
          content: trimmed,
          createdAt: Date.now(),
          ...(attachment ? { attachment } : {}),
        };

        currentThread = [...messages, userMsg];
        setInputValue('');
        setAttachment(null);
      }

      const assistantId = createMessageId();
      const assistantPlaceholder: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        createdAt: Date.now(),
      };

      isNearBottomRef.current = true;
      setIsLiveMode(false);
      endLiveSession('idle');
      flushPendingLiveSync({ keepalive: true });
      setIsHomeView(false);
      setMessages([...currentThread, assistantPlaceholder]);
      setIsStreaming(true);
      setActiveToolStatus(null);
      window.requestAnimationFrame(() => {
        scrollToBottom('smooth');
      });

      if (enabledConnectors.length > 0) {
        setRecentConnectors(recordRecentConnectors(enabledConnectors));
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const payload = buildHierarchicalContextPayload(currentThread);
        const listenSnapshot = await listenManager.getTransportSnapshot().catch(
          () => listenManager.transportSnapshot,
        );
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...payload,
            listenSnapshot,
            pinnedListenSessionId: listenManager.pinnedSessionId,
            userId: miruoUserId,
            enabledToolkits: enabledConnectors,
            clientOrigin: window.location.origin,
            ...getClientTimeContext(),
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          let errText = 'Unable to reach Miruo right now.';
          try {
            const errJson = (await response.json()) as { error?: string };
            if (errJson.error) errText = errJson.error;
          } catch {
            // Keep default message
          }
          throw new Error(errText);
        }

        if (!response.body) {
          throw new Error('Empty response stream.');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let accumulated = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';

          for (const eventChunk of events) {
            const line = eventChunk
              .split('\n')
              .find((l) => l.startsWith('data: '));
            if (!line) continue;

            const jsonStr = line.slice(6).trim();
            if (!jsonStr) continue;

            const parsed = JSON.parse(jsonStr) as {
              text?: string;
              toolStatus?: string;
              done?: boolean;
              error?: string;
              memorySnapshot?: unknown;
              pueSnapshot?: unknown;
              pueProfileDeleted?: boolean;
              listenCitations?: ListenSourceCitation[];
            };

            if (parsed.error) {
              throw new Error(parsed.error);
            }
            if (parsed.toolStatus) {
              setActiveToolStatus(parsed.toolStatus);
            }
            if (parsed.text) {
              setActiveToolStatus(null);
              accumulated += parsed.text;
              const snapshot = accumulated;
              setMessages((prev) =>
                prev.map((m) => (m.id === assistantId ? { ...m, content: snapshot } : m)),
              );
            }
            if (Array.isArray(parsed.listenCitations) && parsed.listenCitations.length > 0) {
              const nextCitations = parsed.listenCitations;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, listenCitations: nextCitations } : m,
                ),
              );
            }
            if (parsed.memorySnapshot) {
              applyIncomingMemorySnapshot(parsed.memorySnapshot);
            }
            if (parsed.pueSnapshot) {
              applyIncomingPueSnapshot(parsed.pueSnapshot, {
                replace: Boolean(parsed.pueProfileDeleted),
              });
            }
          }
        }

        if (!accumulated.trim()) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: 'No response was returned. Try sending again.',
                    isError: true,
                  }
                : m,
            ),
          );
        } else {
          const lastUserMsg = [...currentThread].reverse().find((m) => m.role === 'user');
          const finishedAt = Date.now();
          const turnsToCommit = [
            ...(lastUserMsg
              ? [
                  {
                    id: lastUserMsg.id,
                    role: 'user' as const,
                    content: lastUserMsg.content,
                    createdAt: lastUserMsg.createdAt,
                    channel: 'chat' as const,
                    ...(lastUserMsg.attachment
                      ? {
                          attachment: {
                            name: lastUserMsg.attachment.name,
                            mimeType: lastUserMsg.attachment.mimeType,
                          },
                        }
                      : {}),
                  },
                ]
              : []),
            {
              id: assistantId,
              role: 'assistant' as const,
              content: accumulated.trim(),
              createdAt: finishedAt,
              channel: 'chat' as const,
            },
          ];

          commitClientExperienceTurns(turnsToCommit, 'chat');
          void syncClientMemoryInBackground({
            sessionId: payload.sessionId,
            userId: miruoUserId,
            turns: turnsToCommit.map((t) => ({
              id: t.id,
              role: t.role,
              content: t.content,
              occurredAt: new Date(t.createdAt).toISOString(),
              channel: 'chat',
              ...('attachment' in t && t.attachment ? { attachmentMeta: t.attachment } : {}),
            })),
          });
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          setMessages((prev) =>
            prev.filter((m) => !(m.id === assistantId && !m.content.trim())),
          );
        } else {
          const message =
            err instanceof Error ? err.message : 'Unable to reach Miruo right now.';
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, content: message, isError: true }
                : m,
            ),
          );
        }
      } finally {
        abortControllerRef.current = null;
        setActiveToolStatus(null);
        setIsStreaming(false);
      }
    },
    [
      attachment,
      enabledConnectors,
      endLiveSession,
      flushPendingLiveSync,
      getLiveContextPayload,
      inputValue,
      isLiveMode,
      listenManager,
      messages,
      miruoUserId,
      scrollToBottom,
      sendLiveTextPrompt,
    ],
  );

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const handleRetry = useCallback(
    (errorMsgId: string) => {
      if (isStreaming) return;
      const cleaned = messages.filter((m) => m.id !== errorMsgId);
      sendMessage(cleaned);
    },
    [isStreaming, messages, sendMessage],
  );

  const handleCopyMessage = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      // Clipboard unavailable
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: ThemePolarity = prev === 'dark' ? 'light' : 'dark';
      const systemTheme = getSystemTheme();
      saveTheme(next === systemTheme ? null : next);
      return next;
    });
  }, []);

  const greeting = useMemo(() => getTimeAwareGreeting(), []);

  const handleReturnHome = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery('');
    setIsLiveMode(false);
    setLiveSurface('voice');
    endLiveSession('idle');
    flushPendingLiveSync({ keepalive: true });
    setIsHomeView(true);
  }, [endLiveSession, flushPendingLiveSync]);

  const handleOpenInspector = useCallback(
    (sessionId: string, chunkId?: string | null, timestampMs?: number | null) => {
      setListenInspectorTarget({ sessionId, chunkId, timestampMs });
    },
    [],
  );

  const handleOpenListenCitation = useCallback(
    (citation: ListenSourceCitation) => {
      setListenInspectorTarget({
        sessionId: citation.sessionId,
        chunkId: citation.chunkId,
        timestampMs: citation.startMs,
      });
    },
    [],
  );

  const handlePinListenSessionToDiscuss = useCallback(
    (sessionId: string) => {
      listenManager.setPinnedSessionId((prev) => (prev === sessionId ? null : sessionId));
    },
    [listenManager],
  );

  const handleDeleteListenSession = useCallback(
    async (sessionId: string) => {
      const removed = await listenManager.deleteSession(sessionId);
      if (removed) {
        setListenInspectorTarget((prev) => (prev?.sessionId === sessionId ? null : prev));
        setMessages((prev) => prev.filter((m) => m.listenSessionId !== sessionId));
      }
      return removed;
    },
    [listenManager],
  );

  useEffect(() => {
    if (!show3DChair) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShow3DChair(false);
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [show3DChair]);

  const isListenActivelyRecording =
    isListenRecordingActive && listenManager.recorderState === 'recording';
  const isListenPaused =
    isListenRecordingActive && listenManager.recorderState === 'paused';

  const handleListenPrimaryAction = () => {
    if (isListenActivelyRecording) {
      void listenManager.pauseListenSession();
      return;
    }
    if (isListenPaused) {
      void listenManager.resumeListenSession();
      return;
    }
    if (!isListenRecordingActive) {
      setIsListenActivationOpen(true);
    }
  };

  const LISTEN_BADGE_OPTIONS: ReadonlyArray<{
    value: Exclude<ListenSessionType, 'other'>;
    label: string;
  }> = [
    { value: 'meeting', label: 'Meeting' },
    { value: 'lecture', label: 'Lecture' },
    { value: 'conversation', label: 'Conversation' },
  ];

  const handleToggleListenBadge = (value: Exclude<ListenSessionType, 'other'>) => {
    setSelectedListenType((prev) => (prev === value ? 'other' : value));
  };

  return (
    <div className="fixed inset-0 flex w-full flex-col overflow-hidden bg-[#dfe2e6] text-zinc-950 dark:bg-[#060607] dark:text-zinc-100">
      {show3DChair ? (
        <div className="relative flex h-full w-full flex-1 items-center justify-center overflow-hidden">
          <MiniChairPresence fullScreen />

          {/* Voice record icon + X close — top-right group */}
          <div className="absolute right-4 top-4 z-30 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIsSessionsPanelOpen((v) => !v)}
              aria-label={isSessionsPanelOpen ? 'Close sessions' : 'Open sessions'}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-full backdrop-blur-sm transition-all ${
                isSessionsPanelOpen
                  ? 'bg-zinc-950/[0.08] text-zinc-700 dark:bg-white/[0.12] dark:text-zinc-200'
                  : isListenActivelyRecording
                    ? 'animate-pulse text-red-500 dark:text-red-400'
                    : 'text-zinc-400 hover:bg-zinc-950/[0.08] hover:text-zinc-600 dark:text-zinc-500 dark:hover:bg-white/[0.08] dark:hover:text-zinc-300'
              }`}
            >
              <MicVoiceIcon className="h-[18px] w-[18px]" />
            </button>
            <button
              type="button"
              onClick={() => setShow3DChair(false)}
              aria-label="Close 3D view"
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-zinc-500 backdrop-blur-sm transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <X size={18} strokeWidth={2} />
            </button>
          </div>

          {/* Liquid-glass sessions panel — drops from MicVoice icon */}
          <ListenSessionsPanel
            isOpen={isSessionsPanelOpen}
            sessions={listenManager.sessions}
            onClose={() => setIsSessionsPanelOpen(false)}
            onSelectSession={(sid) => {
              setIsSessionsPanelOpen(false);
              listenManager.setPinnedSessionId(sid);
              setShow3DChair(false);
              setIsHomeView(false);
              handleOpenInspector(sid);
            }}
          />

          {/* Prominent Play + small Voice Listen control & machined category pills below the 3D scene */}
          <div className="pointer-events-none fixed inset-x-0 top-[55%] z-20 flex flex-col items-center gap-6 px-4">
            <button
              type="button"
              onClick={handleListenPrimaryAction}
              disabled={listenManager.recorderState === 'stopping'}
              aria-label={
                isListenActivelyRecording
                  ? 'Pause Listen recording'
                  : isListenPaused
                    ? 'Resume Listen recording'
                    : 'Start Listen recording'
              }
              title={
                isListenActivelyRecording
                  ? 'Pause recording'
                  : isListenPaused
                    ? 'Resume recording'
                    : 'Start recording'
              }
              className={`chrome-button-primary pointer-events-auto relative inline-flex h-[72px] w-[72px] cursor-pointer items-center justify-center rounded-full shadow-[0_14px_34px_-12px_rgba(9,9,11,0.45)] transition-transform duration-200 hover:scale-[1.04] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-50 dark:shadow-[0_18px_40px_-14px_rgba(0,0,0,0.9)] ${
                isListenActivelyRecording
                  ? 'ring-2 ring-zinc-950/25 ring-offset-4 ring-offset-[#dfe2e6] dark:ring-white/30 dark:ring-offset-[#060607]'
                  : ''
              }`}
            >
              {isListenActivelyRecording && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 animate-ping rounded-full bg-zinc-950/15 dark:bg-white/15"
                />
              )}
              {isListenActivelyRecording ? (
                <Pause className="relative h-7 w-7 fill-current" strokeWidth={1.8} />
              ) : (
                <PlayVoiceIcon className="relative h-9 w-9 translate-x-[1px]" />
              )}
            </button>

            <div
              role="group"
              aria-label="Session category"
              className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 sm:gap-3"
            >
              {LISTEN_BADGE_OPTIONS.map((option) => {
                const isSelected = selectedListenType === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={isListenRecordingActive}
                    aria-pressed={isSelected}
                    data-selected={isSelected}
                    onClick={() => handleToggleListenBadge(option.value)}
                    className="chrome-pill inline-flex h-9 cursor-pointer items-center justify-center rounded-full px-4 text-[12.5px] font-medium tracking-[-0.01em] whitespace-nowrap transition-[transform,color,box-shadow] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] hover:-translate-y-[0.5px] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:cursor-not-allowed disabled:opacity-60 sm:h-[38px] sm:px-[18px]"
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-flex items-center overflow-hidden transition-[width,margin,opacity] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                        isSelected ? 'mr-1.5 w-3.5 opacity-100' : 'mr-0 w-0 opacity-0'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                    </span>
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </div>

            {isListenRecordingActive && listenManager.activeSession && (
              <div className="pointer-events-auto w-full max-w-[740px]">
                <ListenRecordingBanner
                  session={listenManager.activeSession}
                  recorderState={listenManager.recorderState}
                  activeDurationMs={listenManager.activeDurationMs}
                  audioLevel={listenManager.audioLevel}
                  segmentCount={listenManager.segmentCount}
                  passages={listenManager.liveTranscriptPassages}
                  interimText={listenManager.interimTranscriptText}
                  onPause={() => void listenManager.pauseListenSession()}
                  onResume={() => void listenManager.resumeListenSession()}
                  onStop={() => void listenManager.stopListenSession()}
                />
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
      {/* Subtle architectural monochrome surface sheen */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-72 bg-[radial-gradient(ellipse_75%_55%_at_50%_0%,rgba(9,9,11,0.055),transparent)] dark:bg-[radial-gradient(ellipse_75%_55%_at_50%_0%,rgba(255,255,255,0.045),transparent)]"
      />

      {/* Ultra-minimal Header: smoothly clears brand & utility clutter in Live Focus */}
      <header
        className={`relative z-20 flex shrink-0 items-center justify-between gap-4 px-4 sm:gap-8 sm:px-7 ${
          isLiveMode ? 'h-11 sm:h-14' : 'h-14'
        }`}
      >
        <button
          type="button"
          onClick={handleReturnHome}
          aria-label="MIRUO — Return to home"
          aria-hidden={isLiveMode}
          tabIndex={isLiveMode ? -1 : 0}
          title="Home"
          className={`flex shrink-0 cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-full py-1 pr-2 text-left transition-[opacity,transform] duration-400 ease-[cubic-bezier(0.16,1,0.3,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${
            isLiveMode
              ? 'pointer-events-none -translate-y-2 opacity-0'
              : 'translate-y-0 opacity-100 hover:opacity-80'
          }`}
        >
          <MiruoMark size={32} state={mascotState} />
          <span className="font-display text-[15px] font-semibold tracking-[0.14em] text-zinc-950 dark:text-white">
            MIRUO
          </span>
        </button>

        <div className="relative flex shrink-0 items-center gap-1 sm:gap-1.5">
          {!isLiveMode && (
            <button
              type="button"
              onClick={() => setShow3DChair(true)}
              aria-label="Show 3D chair"
              title="3D Chair"
              className="inline-flex h-11 items-center justify-center gap-1 rounded-full px-2.5 text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10"
            >
              <Box className="h-[17px] w-[17px]" strokeWidth={1.75} />
              <span className="font-mono-code text-[11px] font-semibold tracking-tight">3D</span>
            </button>
          )}

          {!isLiveMode && (
            <button
              type="button"
              onClick={() => setIsListenLibraryOpen(true)}
              aria-label="Open Listen sessions library"
              title="Sessions"
              className="inline-flex h-11 w-11 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <Ear className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          {!showEmptyState && hasMessages && (
            <button
              type="button"
              onClick={() => {
                setIsHomeView(false);
                setIsSearchOpen((prev) => {
                  const next = !prev;
                  if (!next) setSearchQuery('');
                  return next;
                });
              }}
              aria-label={isSearchOpen ? 'Close search' : 'Search conversation'}
              aria-expanded={isSearchOpen}
              title="Search (⌘K)"
              className="inline-flex h-11 w-11 items-center justify-center rounded-full text-zinc-600 transition-[opacity,transform,background-color,color] duration-300 hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <Search className="h-[17px] w-[17px]" strokeWidth={1.75} />
            </button>
          )}

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={
              theme === 'dark'
                ? 'Switch to light chromium theme'
                : 'Switch to dark chromium theme'
            }
            aria-hidden={isLiveMode}
            tabIndex={isLiveMode ? -1 : 0}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
            className={`inline-flex h-11 w-11 items-center justify-center rounded-full text-zinc-600 transition-[opacity,transform,background-color,color] duration-300 hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10 ${
              isLiveMode ? 'pointer-events-none scale-90 opacity-0' : 'scale-100 opacity-100'
            }`}
          >
            <Contrast className="h-[17px] w-[17px]" strokeWidth={1.75} />
          </button>

          {isLiveMode && (
            <button
              type="button"
              onClick={handleExitLive}
              aria-label="Exit live focus"
              title="Exit live focus (Esc)"
              className="inline-flex h-11 w-11 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <X className="h-[18px] w-[18px]" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>

      {/* Persistent Active Listen Recording Banner */}
      {isListenRecordingActive && listenManager.activeSession && !isLiveMode && (
        <ListenRecordingBanner
          session={listenManager.activeSession}
          recorderState={listenManager.recorderState}
          activeDurationMs={listenManager.activeDurationMs}
          audioLevel={listenManager.audioLevel}
          segmentCount={listenManager.segmentCount}
          passages={listenManager.liveTranscriptPassages}
          interimText={listenManager.interimTranscriptText}
          onPause={() => void listenManager.pauseListenSession()}
          onResume={() => void listenManager.resumeListenSession()}
          onStop={() => void listenManager.stopListenSession()}
        />
      )}

      {/* Quiet Inline Stream Search */}
      {isSearchOpen && !isLiveMode && (
        <div className="relative z-20 mx-auto w-full max-w-[720px] px-4 pb-3">
          <div className="chrome-frame flex items-center gap-2.5 rounded-full px-4 py-2">
            <Search className="h-4 w-4 shrink-0 text-zinc-600 dark:text-zinc-400" strokeWidth={1.75} />
            <label htmlFor="miruo-stream-search" className="sr-only">
              Search conversation
            </label>
            <input
              id="miruo-stream-search"
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Find anything you said..."
              className="w-full bg-transparent text-sm text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
            {searchQuery && (
              <span className="font-mono-code shrink-0 text-xs text-zinc-600 dark:text-zinc-400">
                {filteredMessages.length}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setIsSearchOpen(false);
                setSearchQuery('');
              }}
              aria-label="Clear and close search"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area: Calm Arrival / Live Focus OR Continuous Lifelong Stream */}
      {showEmptyState ? (
        <main
          className={`relative flex min-h-0 flex-1 overscroll-y-contain px-4 sm:px-6 ${
            isLiveMode ? 'overflow-hidden py-1 sm:py-3' : 'overflow-y-auto py-4 sm:py-8'
          }`}
        >
          <div
            className={`m-auto flex w-full max-w-[680px] flex-col items-center ${
              isLiveMode ? 'pb-1 sm:pb-2' : 'pb-4 sm:pb-8'
            }`}
          >
            <MiruoPresence
              state={mascotState}
              liveMode={isLiveMode}
              compactLive={isLiveMode && liveSurface === 'keyboard'}
              isListening={isListening || liveState === 'speaking'}
              audioLevel={audioLevel}
            />

            {/* Greeting smoothly clears and collapses away when entering Live Focus */}
            <div
              aria-hidden={isLiveMode}
              className={`grid w-full transition-[grid-template-rows,opacity,transform,margin] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                isLiveMode
                  ? 'pointer-events-none mt-0 grid-rows-[0fr] -translate-y-2 opacity-0'
                  : 'mt-4 grid-rows-[1fr] translate-y-0 opacity-100 sm:mt-6'
              }`}
            >
              <div className="overflow-hidden">
                <h1 className="font-display mx-auto max-w-md text-balance text-center text-[21px] leading-[1.25] font-medium tracking-[-0.02em] text-zinc-950 sm:text-[28px] dark:text-white">
                  {greeting}
                </h1>
              </div>
            </div>

            <div
              className={`w-full transition-[margin] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                isLiveMode
                  ? liveSurface === 'keyboard'
                    ? 'mt-1.5 sm:mt-3'
                    : 'mt-2 sm:mt-4'
                  : 'mt-5 sm:mt-8'
              }`}
            >
              {isLiveMode ? (
                <div className="flex w-full flex-col items-center">
                  <LiveVoiceStage
                    liveState={liveState}
                    isListening={isListening}
                    isMuted={isMuted}
                    micStatus={micStatus}
                    audioLevel={audioLevel}
                    interimText={interimText}
                    lastAssistantText={lastLiveAssistantText}
                    errorMessage={liveError}
                    toolStatus={liveToolStatus}
                    pendingAuthUrl={pendingAuthUrl}
                    compact={liveSurface === 'keyboard'}
                    onShowKeyboard={() => setLiveSurface('keyboard')}
                    onToggleMic={toggleMic}
                    onDismissAuthUrl={clearPendingAuthUrl}
                    onStopLive={handleExitLive}
                  />
                  {liveSurface === 'keyboard' && (
                    <div className="mt-2 w-full sm:mt-3">
                      <StreamComposer
                        centered
                        value={inputValue}
                        onChange={setInputValue}
                        onSubmit={() => sendMessage()}
                        onStop={handleStop}
                        isStreaming={isStreaming}
                        attachment={attachment}
                        onAttach={setAttachment}
                        onFocusStateChange={setIsComposerFocused}
                        showLiveTrigger={false}
                        isLiveMode
                        onEnterLive={handleEnterLive}
                        onReturnToLiveVoice={() => setLiveSurface('voice')}
                        isListening={isListening}
                        isTranscribing={false}
                        micStatus={micStatus}
                        interimText={interimText}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <StreamComposer
                  centered
                  value={inputValue}
                  onChange={setInputValue}
                  onSubmit={() => sendMessage()}
                  onStop={handleStop}
                  isStreaming={isStreaming}
                  attachment={attachment}
                  onAttach={setAttachment}
                  onOpenConnectors={handleOpenConnectors}
                  onOpenListen={() => {
                    if (!isListenRecordingActive) {
                      setIsListenActivationOpen(true);
                    }
                  }}
                  isListenRecording={isListenRecordingActive}
                  pinnedListenSession={pinnedListenSessionSummary}
                  onClearPinnedListenSession={() => listenManager.setPinnedSessionId(null)}
                  enabledConnectorsCount={enabledConnectors.length}
                  onFocusStateChange={setIsComposerFocused}
                  showLiveTrigger={showEmptyState}
                  isLiveMode={false}
                  onEnterLive={handleEnterLive}
                  isListening={isListening}
                  isTranscribing={false}
                  micStatus={micStatus}
                  interimText={interimText}
                />
              )}
            </div>

            {hasMessages && (
              <div
                aria-hidden={isLiveMode}
                className={`grid transition-[grid-template-rows,opacity,transform,margin] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                  isLiveMode
                    ? 'pointer-events-none mt-0 grid-rows-[0fr] translate-y-2 opacity-0'
                    : 'mt-4 grid-rows-[1fr] translate-y-0 opacity-100 sm:mt-5'
                }`}
              >
                <div className="overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setIsHomeView(false)}
                    tabIndex={isLiveMode ? -1 : 0}
                    className="inline-flex min-h-[36px] items-center px-3 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:text-white"
                  >
                    Return to conversation
                  </button>
                </div>
              </div>
            )}
          </div>
        </main>
      ) : (
        <>
          <main
            ref={scrollContainerRef}
            onScroll={handleStreamScroll}
            onWheel={handleUserScrollIntent}
            onTouchMove={handleUserScrollIntent}
            className="relative z-10 min-h-0 flex-1 overflow-y-auto overscroll-y-contain [overflow-anchor:none] px-3.5 pt-4 sm:px-4 sm:pt-6"
          >
            <div ref={streamContentRef} className="mx-auto w-full max-w-[720px] space-y-6 sm:space-y-8">
              {dayGroups.length === 0 ? (
                <div className="py-24 text-center text-sm text-zinc-600 dark:text-zinc-400">
                  Nothing matching "{searchQuery}"
                </div>
              ) : (
                dayGroups.map((group) => (
                  <section key={group.dayKey} aria-label={group.label} className="space-y-5 sm:space-y-6">
                    {/* Subtle Unboxed Temporal Divider */}
                    <div className="flex items-center gap-4">
                      <div className="h-px flex-1 bg-zinc-950/[0.12] dark:bg-white/[0.08]" />
                      <span className="font-mono-code shrink-0 text-[11px] font-medium tracking-wider text-zinc-600 dark:text-zinc-400">
                        {group.label}
                      </span>
                      <div className="h-px flex-1 bg-zinc-950/[0.12] dark:bg-white/[0.08]" />
                    </div>

                    <div className="space-y-5 sm:space-y-6">
                      {group.messages.map((msg, idx) => {
                        const isUser = msg.role === 'user';
                        const isLastAssistant =
                          !isUser &&
                          isStreaming &&
                          idx === group.messages.length - 1 &&
                          group.dayKey === dayGroups[dayGroups.length - 1]?.dayKey;

                        if (isUser) {
                          return (
                            <article key={msg.id} className="flex flex-col items-end gap-1.5">
                              <div className="chrome-user-bubble max-w-[88%] rounded-[20px] rounded-br-[6px] px-3.5 py-2.5 sm:max-w-[78%] sm:px-4 sm:py-3">
                                {msg.attachment && (
                                  <img
                                    src={msg.attachment.previewUrl}
                                    alt={msg.attachment.name}
                                    className="mb-2.5 max-h-56 rounded-xl object-cover grayscale"
                                  />
                                )}
                                {msg.content && (
                                  <p className="whitespace-pre-wrap break-words text-[15px] leading-[1.6]">
                                    {msg.content}
                                  </p>
                                )}
                              </div>
                              <span className="font-mono-code pr-1 text-[11px] text-zinc-600 dark:text-zinc-500">
                                {formatMessageTime(msg.createdAt)}
                              </span>
                            </article>
                          );
                        }

                        if (msg.listenSessionId) {
                          const linkedSession = listenManager.sessionMap.get(msg.listenSessionId);
                          if (!linkedSession) {
                            return null;
                          }
                          return (
                            <article key={msg.id} className="space-y-1.5">
                              <ListenSessionCard
                                session={linkedSession}
                                chunkCount={
                                  (listenManager.chunksBySession[linkedSession.sessionId] ?? []).length
                                }
                                isPinned={
                                  listenManager.pinnedSessionId === linkedSession.sessionId
                                }
                                onOpen={(sid) => handleOpenInspector(sid)}
                                onPinToDiscuss={handlePinListenSessionToDiscuss}
                              />
                            </article>
                          );
                        }

                        return (
                          <article key={msg.id} className="group flex items-start gap-2.5 sm:gap-3.5">
                            <div className="mt-0.5 shrink-0">
                              <MiruoMark
                                size={28}
                                state={isLastAssistant ? 'thinking' : 'idle'}
                              />
                            </div>

                            <div className="min-w-0 flex-1 space-y-1.5">
                              {msg.isError ? (
                                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-950/15 bg-zinc-950/[0.05] px-4 py-3 text-sm text-zinc-800 dark:border-white/12 dark:bg-white/[0.04] dark:text-zinc-300">
                                  <span>{msg.content}</span>
                                  <button
                                    type="button"
                                    onClick={() => handleRetry(msg.id)}
                                    className="inline-flex items-center gap-1.5 rounded-full border border-zinc-950/20 px-3 py-1.5 text-xs font-medium text-zinc-950 transition-colors hover:bg-zinc-950/5 dark:border-white/15 dark:text-white dark:hover:bg-white/10"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                    <span>Retry</span>
                                  </button>
                                </div>
                              ) : msg.content ? (
                                <MessageContent
                                  content={msg.content}
                                  listenCitations={msg.listenCitations}
                                  onOpenCitation={handleOpenListenCitation}
                                />
                              ) : (
                                <div
                                  aria-label={activeToolStatus || 'Miruo is thinking'}
                                  className="flex h-7 items-center gap-3"
                                >
                                  <div className="relative h-[2px] w-16 overflow-hidden rounded-full bg-zinc-950/15 dark:bg-white/10">
                                    <div className="animate-miruo-shimmer h-full w-8 rounded-full bg-gradient-to-r from-transparent via-zinc-900/75 to-transparent dark:via-white/80" />
                                  </div>
                                  {activeToolStatus && (
                                    <span className="text-xs text-zinc-600 dark:text-zinc-400">
                                      {activeToolStatus}
                                    </span>
                                  )}
                                </div>
                              )}

                              {msg.content && !msg.isError && !isLastAssistant && (
                                <div className="flex items-center gap-3 pt-0.5">
                                  <span className="font-mono-code text-[11px] text-zinc-600 dark:text-zinc-500">
                                    {formatMessageTime(msg.createdAt)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => handleCopyMessage(msg.id, msg.content)}
                                    aria-label={
                                      copiedId === msg.id ? 'Copied message' : 'Copy message'
                                    }
                                    className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 opacity-75 transition-opacity sm:h-7 sm:w-7 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 hover:bg-zinc-950/5 hover:text-zinc-950 dark:text-zinc-500 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                                  >
                                    {copiedId === msg.id ? (
                                      <Check className="h-3.5 w-3.5" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" />
                                    )}
                                  </button>
                                </div>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </section>
                ))
              )}

              <div ref={bottomAnchorRef} className="h-px shrink-0" />
              {/* Generous editorial focus space so user can glide the latest reply up into clear focus */}
              <div
                aria-hidden="true"
                className="h-[clamp(220px,calc(100dvh-225px),680px)] shrink-0 sm:h-[clamp(240px,calc(100dvh-245px),840px)]"
              />
            </div>
          </main>

          {/* Bottom Floating Single-Input Dock */}
          <div
            ref={dockRef}
            className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-[#dfe2e6] via-[#dfe2e6]/92 to-transparent px-3.5 pt-5 pb-3.5 dark:from-[#060607] dark:via-[#060607]/90 sm:px-4 sm:pt-8 sm:pb-5"
          >
            {showScrollBottom && (
              <div className="pointer-events-auto mb-3 flex justify-center">
                <button
                  type="button"
                  onClick={() => scrollToBottom('smooth')}
                  aria-label="Jump to latest"
                  className="chrome-frame inline-flex h-9 w-9 items-center justify-center rounded-full text-zinc-700 transition-transform hover:scale-105 dark:text-zinc-200"
                >
                  <ArrowDown className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>
            )}

            <div className="pointer-events-auto">
              <StreamComposer
                value={inputValue}
                onChange={setInputValue}
                onSubmit={() => sendMessage()}
                onStop={handleStop}
                isStreaming={isStreaming}
                attachment={attachment}
                onAttach={setAttachment}
                onOpenConnectors={handleOpenConnectors}
                onOpenListen={() => {
                  if (!isListenRecordingActive) {
                    setIsListenActivationOpen(true);
                  }
                }}
                isListenRecording={isListenRecordingActive}
                pinnedListenSession={pinnedListenSessionSummary}
                onClearPinnedListenSession={() => listenManager.setPinnedSessionId(null)}
                enabledConnectorsCount={enabledConnectors.length}
                onFocusStateChange={setIsComposerFocused}
                showLiveTrigger
                isLiveMode={false}
                onEnterLive={handleEnterLive}
              />
            </div>
          </div>
        </>
      )}
        </>
      )}

      <ConnectorsModal
        isOpen={isConnectorsOpen}
        userId={miruoUserId}
        enabledConnectors={enabledConnectors}
        recentConnectors={recentConnectors}
        onToggleConnector={handleToggleConnector}
        onClose={handleCloseConnectors}
      />

      <ListenActivationModal
        isOpen={isListenActivationOpen}
        isStarting={isStartingListen}
        defaultSessionType={show3DChair ? selectedListenType : 'meeting'}
        errorMessage={listenManager.recorderError}
        onClose={() => setIsListenActivationOpen(false)}
        onStart={async (input) => {
          setIsStartingListen(true);
          try {
            await listenManager.startListenSession(input);
            setIsListenActivationOpen(false);
          } catch {
            // Inline error displayed inside modal
          } finally {
            setIsStartingListen(false);
          }
        }}
      />

      <ListenLibraryDrawer
        isOpen={isListenLibraryOpen}
        sessions={listenManager.sessions}
        chunksBySession={listenManager.chunksBySession}
        passagesBySession={listenManager.passagesBySession}
        pinnedSessionId={listenManager.pinnedSessionId}
        isRecording={isListenRecordingActive}
        onClose={() => setIsListenLibraryOpen(false)}
        onStartNewListen={() => setIsListenActivationOpen(true)}
        onDiscussSession={(sid) => {
          listenManager.setPinnedSessionId(sid);
          setIsHomeView(false);
        }}
        onSelectSession={(sid, chunkId, ts) => {
          setIsListenLibraryOpen(false);
          handleOpenInspector(sid, chunkId ?? null, ts ?? null);
        }}
      />

      <ListenSessionModal
        isOpen={Boolean(listenInspectorTarget)}
        session={
          listenInspectorTarget
            ? listenManager.sessionMap.get(listenInspectorTarget.sessionId) ?? null
            : null
        }
        chunks={
          listenInspectorTarget
            ? listenManager.chunksBySession[listenInspectorTarget.sessionId] ?? []
            : []
        }
        passages={
          listenInspectorTarget
            ? listenManager.passagesBySession[listenInspectorTarget.sessionId] ?? []
            : []
        }
        audioStore={listenManager.audioStore}
        isPinned={
          Boolean(listenInspectorTarget) &&
          listenManager.pinnedSessionId === listenInspectorTarget?.sessionId
        }
        initialChunkId={listenInspectorTarget?.chunkId}
        initialTimestampMs={listenInspectorTarget?.timestampMs}
        onClose={() => setListenInspectorTarget(null)}
        onPinToDiscuss={(sid) => {
          listenManager.setPinnedSessionId(sid);
          setIsHomeView(false);
        }}
        onRenameSession={listenManager.renameSession}
        onAddBookmark={listenManager.addBookmark}
        onRemoveBookmark={listenManager.removeBookmark}
        onAddAnnotation={listenManager.addAnnotation}
        onUpdateAnnotation={listenManager.updateAnnotation}
        onDeleteAnnotation={listenManager.deleteAnnotation}
        onCorrectPassage={listenManager.correctPassage}
        onUpdateRetention={listenManager.updateRetention}
        onRetryIncompleteTasks={listenManager.retryIncompleteTasks}
        onDeleteSession={handleDeleteListenSession}
      />
    </div>
  );
}
