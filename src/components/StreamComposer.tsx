import { useEffect, useRef, type ChangeEvent, type ClipboardEvent, type KeyboardEvent } from 'react';
import { ArrowUp, AudioLines, Loader2, MicOff, Paperclip, Square, X } from 'lucide-react';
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
  onFocusStateChange?: (focused: boolean) => void;
  centered?: boolean;
  showLiveTrigger?: boolean;
  isLiveMode?: boolean;
  onEnterLive?: () => void;
  onToggleMic?: () => void;
  isListening?: boolean;
  isTranscribing?: boolean;
  audioLevel?: number;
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

function LiveWaveBars({ audioLevel, active }: { audioLevel: number; active: boolean }) {
  const weights = [0.55, 1.0, 0.78, 0.62];
  return (
    <span className="inline-flex h-4 items-center gap-[2.5px]" aria-hidden="true">
      {weights.map((w, idx) => {
        const dynamicHeight = active
          ? Math.max(4, Math.min(15, 4 + audioLevel * 12 * w))
          : 4;
        return (
          <span
            key={idx}
            style={{ height: `${dynamicHeight}px` }}
            className="w-[2px] rounded-full bg-current transition-[height] duration-75"
          />
        );
      })}
    </span>
  );
}

export function StreamComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  isStreaming,
  attachment,
  onAttach,
  onFocusStateChange,
  centered = false,
  showLiveTrigger = false,
  isLiveMode = false,
  onEnterLive,
  onToggleMic,
  isListening = false,
  isTranscribing = false,
  audioLevel = 0,
  micStatus = 'idle',
  interimText = '',
}: StreamComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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
        ? 'Listening — speak or type...'
        : micStatus === 'denied'
          ? 'Type freely or allow mic...'
          : 'Speak or type to Miruo...';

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

        {isLiveMode && interimText && (
          <div className="px-3 pb-1 text-xs text-zinc-500 dark:text-zinc-400">
            {interimText}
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

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Attach image"
                title="Attach image"
                className="mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:mb-1 sm:h-9 sm:w-9"
              >
                <Paperclip className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </button>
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
            className="max-h-[160px] min-h-[28px] w-full flex-1 resize-none bg-transparent py-2.5 text-[15px] leading-[1.5] text-zinc-950 placeholder:text-zinc-400 focus:outline-none dark:text-zinc-100 dark:placeholder:text-zinc-500 sm:max-h-[180px] sm:py-2 sm:leading-[1.55]"
          />

          {/* Empty-state Wave / Live Focus trigger placed immediately before Send */}
          {showLiveTrigger && !isLiveMode && !isStreaming && (
            <button
              type="button"
              onClick={onEnterLive}
              aria-label="Enter live focus"
              title="Live voice & focus"
              className="mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-all duration-150 hover:bg-zinc-900/[0.06] hover:text-zinc-950 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white sm:h-10 sm:w-10"
            >
              <AudioLines className="h-[18px] w-[18px]" strokeWidth={1.85} />
            </button>
          )}

          {/* Active Live Focus hearing toggle right before Send */}
          {isLiveMode && !isStreaming && (
            <button
              type="button"
              onClick={onToggleMic}
              aria-label={isListening ? 'Pause microphone' : 'Resume microphone'}
              title={
                isListening
                  ? 'Listening — tap to pause'
                  : micStatus === 'denied'
                    ? 'Microphone permission denied — tap to retry'
                    : 'Tap to listen'
              }
              className={`mb-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:h-10 sm:w-10 ${
                isListening
                  ? 'bg-zinc-900/[0.07] text-zinc-950 hover:bg-zinc-900/[0.12] dark:bg-white/[0.1] dark:text-white dark:hover:bg-white/[0.16]'
                  : 'text-zinc-500 hover:bg-zinc-900/[0.06] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white'
              }`}
            >
              {isTranscribing ? (
                <Loader2 className="h-[17px] w-[17px] animate-spin" />
              ) : isListening ? (
                <LiveWaveBars audioLevel={audioLevel} active={isListening} />
              ) : micStatus === 'denied' ? (
                <MicOff className="h-[17px] w-[17px]" strokeWidth={1.75} />
              ) : (
                <AudioLines className="h-[18px] w-[18px] opacity-70" strokeWidth={1.85} />
              )}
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
