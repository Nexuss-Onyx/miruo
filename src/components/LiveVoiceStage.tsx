import { useEffect, useRef, useState } from 'react';
import { Keyboard } from 'lucide-react';
import type { LiveSessionState } from '../hooks/useLiveStream';
import type { MicStatus } from '../hooks/useVoiceListener';
import { computeWaveformBars } from '../utils/waveform';

interface LiveVoiceStageProps {
  liveState: LiveSessionState;
  isListening: boolean;
  micStatus: MicStatus;
  audioLevel: number;
  interimText: string;
  lastAssistantText?: string;
  errorMessage?: string | null;
  compact?: boolean;
  onShowKeyboard: () => void;
  onStopLive: () => void;
}

export function LiveVoiceStage({
  liveState,
  isListening,
  micStatus,
  audioLevel,
  interimText,
  lastAssistantText = '',
  errorMessage = null,
  compact = false,
  onShowKeyboard,
  onStopLive,
}: LiveVoiceStageProps) {
  const [phase, setPhase] = useState(0.6);
  const [reducedMotion, setReducedMotion] = useState(false);

  const audioLevelRef = useRef(audioLevel);
  audioLevelRef.current = audioLevel;
  const stateRef = useRef(liveState);
  stateRef.current = liveState;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (reducedMotion) return;
    let rafId = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.008, (now - lastTime) / 1000));
      lastTime = now;
      const energy = Math.min(1, Math.max(0, audioLevelRef.current));
      const state = stateRef.current;
      const speed =
        state === 'speaking' || state === 'listening'
          ? 2.2 + energy * 4.8
          : state === 'thinking'
            ? 2.8
            : state === 'connecting'
              ? 1.9
              : 1.1;
      setPhase((prev) => prev + dt * speed);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [reducedMotion]);

  const effectiveState: LiveSessionState =
    liveState === 'idle' && isListening ? 'listening' : liveState;

  const bars = computeWaveformBars(audioLevel, phase, effectiveState, reducedMotion);

  const caption =
    interimText.trim() ||
    errorMessage?.trim() ||
    lastAssistantText.trim() ||
    (effectiveState === 'connecting'
      ? 'Connecting...'
      : effectiveState === 'thinking'
        ? 'Thinking...'
        : compact
          ? isListening
            ? 'Listening — speak or type'
            : 'Type below — Miruo replies in voice'
          : isListening
            ? 'Listening...'
            : micStatus === 'denied' || micStatus === 'unavailable'
              ? 'Tap keyboard to type'
              : 'Listening...');

  const isStatusPlaceholder = !interimText.trim() && !lastAssistantText.trim() && !errorMessage?.trim();

  return (
    <div
      data-live-stage={compact ? 'voice-compact' : 'voice'}
      className={`mx-auto flex w-full max-w-[520px] flex-col items-center px-2 ${
        compact ? 'pt-0 pb-1' : 'pt-0.5 pb-1'
      }`}
    >
      {/* Luminous 7-bar live voice waveform */}
      <div
        aria-label="Live voice waveform"
        data-testid="live-waveform"
        className={`flex items-center justify-center ${
          compact
            ? 'h-[clamp(34px,6.5dvh,54px)] gap-2 sm:gap-2.5'
            : 'h-[clamp(52px,10.5dvh,96px)] gap-2.5 sm:gap-3'
        }`}
      >
        {bars.map((bar) => {
          const isEdge = bar.index === 0 || bar.index === bars.length - 1;
          const widthClass = compact
            ? isEdge
              ? 'w-[6px] sm:w-[7px]'
              : bar.index === 1 || bar.index === 5
                ? 'w-[7px] sm:w-[8px]'
                : 'w-[8px] sm:w-[9px]'
            : isEdge
              ? 'w-[8px] sm:w-[9px]'
              : bar.index === 1 || bar.index === 5
                ? 'w-[9px] sm:w-[11px]'
                : 'w-[10px] sm:w-[12px]';
          const edgeFade = bar.index === bars.length - 1 ? 0.5 : 1;
          const hotspotGradient = bar.hotspotAtTop
            ? 'bg-[linear-gradient(180deg,rgba(24,24,27,0.98)_0%,rgba(63,63,70,0.72)_55%,rgba(113,113,122,0.45)_100%)] dark:bg-[linear-gradient(180deg,#ffffff_0%,rgba(244,244,245,0.86)_42%,rgba(212,212,216,0.42)_100%)]'
            : 'bg-[linear-gradient(180deg,rgba(113,113,122,0.45)_0%,rgba(63,63,70,0.72)_45%,rgba(24,24,27,0.98)_100%)] dark:bg-[linear-gradient(180deg,rgba(212,212,216,0.42)_0%,rgba(244,244,245,0.86)_58%,#ffffff_100%)]';

          return (
            <div
              key={bar.index}
              style={{
                height: `${bar.outerHeightPct}%`,
                opacity: edgeFade,
              }}
              className={`relative flex items-center justify-center rounded-full ${widthClass}`}
            >
              <span
                aria-hidden="true"
                style={{ opacity: bar.outerOpacity }}
                className="absolute inset-0 rounded-full bg-zinc-900 dark:bg-white"
              />
              <span
                aria-hidden="true"
                style={{
                  height: `${(bar.innerHeightPct / bar.outerHeightPct) * 100}%`,
                  transform: `translateY(${bar.innerOffsetPct}%)`,
                  opacity: bar.glowIntensity,
                  boxShadow: `0 ${bar.hotspotAtTop ? '-3px' : '3px'} ${Math.round(
                    12 + bar.glowIntensity * 14,
                  )}px rgba(255, 255, 255, ${bar.glowIntensity * 0.44})`,
                }}
                className={`relative w-full rounded-full ${hotspotGradient}`}
              />
            </div>
          );
        })}
      </div>

      {/* Live spoken caption */}
      <p
        aria-live="polite"
        className={`max-w-[min(86vw,460px)] text-center font-normal tracking-[-0.01em] ${
          compact
            ? 'mt-1.5 line-clamp-2 text-[14px] leading-[1.35] sm:mt-2 sm:text-[15px]'
            : 'mt-2.5 line-clamp-3 text-[15px] leading-[1.4] sm:mt-4 sm:text-[18px]'
        } ${
          isStatusPlaceholder
            ? 'text-zinc-600 dark:text-zinc-500'
            : 'text-zinc-950 dark:text-white/95'
        }`}
      >
        {caption}
      </p>

      {/* Mini keyboard icon to reveal composer + orange-ring stop control (voice-only mode) */}
      {!compact && (
        <div className="mt-3 flex items-center justify-center gap-3.5 sm:mt-5">
          <button
            type="button"
            onClick={onShowKeyboard}
            aria-label="Open keyboard"
            title="Keyboard"
            className="relative inline-flex h-8 w-8 items-center justify-center rounded-full border border-zinc-950/20 bg-zinc-950/[0.06] text-zinc-700 transition-colors after:absolute after:-inset-1.5 hover:bg-zinc-950/[0.12] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:border-white/15 dark:bg-white/[0.07] dark:text-zinc-400 dark:hover:bg-white/[0.14] dark:hover:text-white"
          >
            <Keyboard className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>

          <button
            type="button"
            onClick={onStopLive}
            aria-label="Stop live voice"
            title="End live voice"
            className="inline-flex h-11 w-11 items-center justify-center rounded-full border-[2.5px] border-[#d97706] bg-transparent transition-transform duration-150 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d97706]/60 dark:border-[#f59e0b] dark:focus-visible:ring-[#f59e0b]/60"
          >
            <span className="h-3.5 w-3.5 rounded-[3px] bg-[#d97706] dark:bg-[#f59e0b]" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
