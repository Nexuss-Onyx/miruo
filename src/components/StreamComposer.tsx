import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from 'react';
import { ArrowUp, AudioLines, FileAudio, Paperclip, Plus, Puzzle, Radio, Square, X } from 'lucide-react';
import type { MicStatus } from '../hooks/useVoiceListener';
import type { MessageAttachment } from '../utils/thread';

interface StreamComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  isStreaming: boolean;
  attachment: MessageAttachment | null;
  onAttach: (attachment: MessageAttachment | null) => void;
  onOpenConnectors?: () => void;
  onOpenListen?: () => void;
  isListenRecording?: boolean;
  pinnedListenSession?: { sessionId: string; title: string } | null;
  onClearPinnedListenSession?: () => void;
  enabledConnectorsCount?: number;
  onFocusStateChange?: (focused: boolean) => void;
  centered?: boolean;
  showLiveTrigger?: boolean;
  isLiveMode?: boolean;
  onEnterLive?: () => void;
  onReturnToLiveVoice?: () => void;
  isListening?: boolean;
  isTranscribing?: boolean;
  micStatus?: MicStatus;
  interimText?: string;
}

function readFileAsAttachment(file: File): Promise<MessageAttachment | null> {
  return new Promise((resolve) => {
    if (!file.type.startsWith('image/')) {
      resolve(null);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        resolve(null);
        return;
      }
      resolve({
        name: file.name || 'image',
        mimeType: file.type,
        data: result.slice(commaIdx + 1),
        previewUrl: result,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function StreamComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  isStreaming,
  attachment,
  onAttach,
  onOpenConnectors,
  onOpenListen,
  isListenRecording = false,
  pinnedListenSession = null,
  onClearPinnedListenSession,
  enabledConnectorsCount = 0,
  onFocusStateChange,
  centered = false,
  showLiveTrigger = false,
  isLiveMode = false,
  onEnterLive,
  onReturnToLiveVoice,
  isListening = false,
  isTranscribing = false,
  micStatus = 'idle',
  interimText = '',
}: StreamComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  useEffect(() => {
    if (!isMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setIsMenuOpen(false);
      }
    };
    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isMenuOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 26), 180);
    el.style.height = `${nextHeight}px`;
  }, [value, isLiveMode]);

  useEffect(() => {
    if (isLiveMode) {
      const timer = window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 160);
      return () => window.clearTimeout(timer);
    }
  }, [isLiveMode]);

  const canSend = !isStreaming && (value.trim().length > 0 || attachment !== null);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSend) {
        onSubmit();
      }
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const parsed = await readFileAsAttachment(file);
      if (parsed) {
        onAttach(parsed);
      }
    }
    e.target.value = '';
  };

  const handlePaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          const parsed = await readFileAsAttachment(file);
          if (parsed) {
            onAttach(parsed);
            break;
          }
        }
      }
    }
  };

  const placeholderText = !isLiveMode
    ? 'Say anything...'
    : isTranscribing
      ? 'Transcribing speech...'
      : isListening
        ? 'Speak or type...'
        : 'Type to Miruo...';

  return (
    <div
      className={`mx-auto w-full transition-[max-width,transform] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
        centered
          ? isLiveMode
            ? 'max-w-[520px]'
            : 'max-w-[680px]'
          : 'max-w-[720px]'
      }`}
    >
      <div
        data-composer-mode={isLiveMode ? 'live' : 'default'}
        className={`transition-[border-radius,padding,box-shadow] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isLiveMode
            ? 'chrome-frame-live rounded-[28px] px-2.5 py-1.5 sm:px-3 sm:py-2'
            : 'chrome-frame rounded-[22px] p-1.5 sm:p-2'
        }`}
      >
        {pinnedListenSession && !isLiveMode && (
          <div className="flex items-center justify-between gap-2 border-b border-zinc-950/[0.07] px-3 py-1.5 text-xs text-zinc-700 dark:border-white/[0.08] dark:text-zinc-300">
            <span className="flex min-w-0 items-center gap-2">
              <FileAudio className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
              <span className="truncate">
                Discussing: <strong className="font-medium text-zinc-950 dark:text-white">{pinnedListenSession.title}</strong>
              </span>
            </span>
            {onClearPinnedListenSession && (
              <button
                type="button"
                onClick={onClearPinnedListenSession}
                aria-label="Clear focused session"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-950/10 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        {attachment && !isLiveMode && (
          <div className="px-2 pb-2 pt-1">
            <div className="relative inline-flex max-w-full items-center gap-2.5 rounded-xl border border-zinc-900/10 bg-zinc-900/[0.04] p-1.5 pr-2.5 dark:border-white/10 dark:bg-white/[0.05]">
              <img
                src={attachment.previewUrl}
                alt={attachment.name}
                className="h-11 w-11 rounded-lg object-cover grayscale"
              />
              <span className="max-w-[140px] truncate text-xs text-zinc-600 dark:text-zinc-300 sm:max-w-[180px]">
                {attachment.name}
              </span>
              <button
                type="button"
                onClick={() => onAttach(null)}
                aria-label="Remove attachment"
                className="inline-flex h-6 w-6 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-900/10 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        <div
          className={`flex items-end transition-[gap,padding] duration-300 ${
            isLiveMode ? 'gap-2 pl-2 pr-0.5' : 'gap-1.5 pl-1.5 pr-1 sm:gap-2 sm:pl-2.5'
          }`}
        >
          {!isLiveMode && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="hidden"
                aria-hidden="true"
              />

              <div ref={menuContainerRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setIsMenuOpen((prev) => !prev)}
                  aria-label="Open composer actions"
                  aria-expanded={isMenuOpen}
                  aria-haspopup="menu"
                  title="Connectors & Attachments"
                  className="relative mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:mb-1 sm:h-9 sm:w-9"
                >
                  <Plus className="h-[18px] w-[18px]" strokeWidth={1.85} />
                </button>

                {isMenuOpen && (
                  <div
                    role="menu"
                    aria-label="Composer actions"
                    className="chrome-frame absolute bottom-[calc(100%+12px)] left-0 z-30 min-w-[208px] rounded-2xl p-1.5"
                  >
                    {onOpenListen && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setIsMenuOpen(false);
                          onOpenListen();
                        }}
                        className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-zinc-900 transition-colors hover:bg-zinc-950/[0.07] focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:outline-none dark:text-zinc-100 dark:hover:bg-white/[0.08]"
                      >
                        <span className="flex items-center gap-2.5">
                          <Radio className="h-4 w-4 text-zinc-600 dark:text-zinc-400" strokeWidth={1.75} />
                          <span>Listen</span>
                        </span>
                        {isListenRecording && (
                          <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            Active
                          </span>
                        )}
                      </button>
                    )}

                    {onOpenConnectors && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setIsMenuOpen(false);
                          onOpenConnectors();
                        }}
                        className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-zinc-900 transition-colors hover:bg-zinc-950/[0.07] focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:outline-none dark:text-zinc-100 dark:hover:bg-white/[0.08]"
                      >
                        <span className="flex items-center gap-2.5">
                          <Puzzle className="h-4 w-4 text-zinc-600 dark:text-zinc-400" strokeWidth={1.75} />
                          <span>Connectors</span>
                        </span>
                        {enabledConnectorsCount > 0 && (
                          <span className="font-mono-code rounded-md bg-zinc-950/[0.07] px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-white/10 dark:text-zinc-300">
                            {enabledConnectorsCount}
                          </span>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsMenuOpen(false);
                        fileInputRef.current?.click();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-zinc-900 transition-colors hover:bg-zinc-950/[0.07] focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:outline-none dark:text-zinc-100 dark:hover:bg-white/[0.08]"
                    >
                      <Paperclip className="h-4 w-4 text-zinc-600 dark:text-zinc-400" strokeWidth={1.75} />
                      <span>Attachments</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          <label htmlFor="miruo-composer-input" className="sr-only">
            Message Miruo
          </label>
          <textarea
            id="miruo-composer-input"
            ref={textareaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onFocus={() => onFocusStateChange?.(true)}
            onBlur={() => onFocusStateChange?.(false)}
            placeholder={placeholderText}
            autoFocus
            className="max-h-[160px] min-h-[28px] w-full flex-1 resize-none bg-transparent py-2.5 text-[15px] leading-[1.5] text-zinc-950 placeholder:text-zinc-500 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500 sm:max-h-[180px] sm:py-2 sm:leading-[1.55]"
          />

          {/* Empty-state Wave / Live Focus trigger placed immediately before Send */}
          {showLiveTrigger && !isLiveMode && !isStreaming && (
            <button
              type="button"
              onClick={onEnterLive}
              aria-label="Enter live focus"
              title="Live voice & focus"
              className="mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-all duration-150 hover:bg-zinc-950/[0.08] hover:text-zinc-950 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <AudioLines className="h-[18px] w-[18px]" strokeWidth={1.85} />
            </button>
          )}

          {isLiveMode && onOpenConnectors && (
            <button
              type="button"
              onClick={onOpenConnectors}
              aria-label="Connectors"
              title="Connectors"
              className="relative mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <Puzzle className="h-[17px] w-[17px]" strokeWidth={1.8} />
              {enabledConnectorsCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full bg-zinc-950 dark:bg-white"
                />
              )}
            </button>
          )}

          {/* Active Live keyboard view: replace voice icon with live icon to return to pure voice UI */}
          {isLiveMode && !isStreaming && onReturnToLiveVoice && (
            <button
              type="button"
              onClick={onReturnToLiveVoice}
              aria-label="Return to live voice"
              title="Back to live voice"
              className="mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-all duration-150 hover:bg-zinc-950/[0.08] hover:text-zinc-950 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <AudioLines className="h-[18px] w-[18px]" strokeWidth={1.85} />
            </button>
          )}

          {isStreaming ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop response"
              className="chrome-button-primary mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-transform duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:h-10 sm:w-10"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onSubmit}
              disabled={!canSend}
              aria-label="Send message"
              className="chrome-button-primary mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-95 disabled:cursor-not-allowed disabled:opacity-25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:h-10 sm:w-10"
            >
              <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
