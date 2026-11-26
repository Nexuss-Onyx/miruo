import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { TranscriptPassage } from '../listen/contracts';
import {
  computeRemainingFadeMs,
  fadeOutLiveCaption,
  INITIAL_LIVE_CAPTION_STATE,
  LIVE_CAPTION_IDLE_FADE_MS,
  LIVE_CAPTION_PAUSED_FADE_MS,
  reduceLiveCaptionState,
  type LiveCaptionState,
} from '../listen/liveCaption';

interface ListenLiveCaptionProps {
  isActive: boolean;
  isPaused: boolean;
  passages: readonly TranscriptPassage[];
  interimText: string;
}

export function ListenLiveCaption({
  isActive,
  isPaused,
  passages,
  interimText,
}: ListenLiveCaptionProps) {
  const prefersReducedMotion = useReducedMotion();
  const [state, setState] = useState<LiveCaptionState>(INITIAL_LIVE_CAPTION_STATE);

  useEffect(() => {
    setState((prev) =>
      reduceLiveCaptionState(prev, {
        passages,
        interimText,
        isActive,
        nowMs: Date.now(),
      }),
    );
  }, [isActive, passages, interimText]);

  const fadeAfterMs = isPaused ? LIVE_CAPTION_PAUSED_FADE_MS : LIVE_CAPTION_IDLE_FADE_MS;

  useEffect(() => {
    if (!isActive || !state.visible || state.updatedAtMs <= 0) {
      return;
    }

    const remainingMs = computeRemainingFadeMs(state.updatedAtMs, Date.now(), fadeAfterMs);
    const timerId = window.setTimeout(() => {
      setState((prev) => fadeOutLiveCaption(prev));
    }, remainingMs);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [fadeAfterMs, isActive, state.updatedAtMs, state.visible]);

  const activeEntry = isActive && state.visible && state.text ? state : null;

  return (
    <div
      data-testid="listen-live-caption"
      aria-live="polite"
      aria-atomic="true"
      className="pointer-events-none absolute left-1/2 top-[12px] flex h-[48px] w-[min(680px,calc(100vw-2.5rem))] -translate-x-1/2 items-center justify-center overflow-hidden"
    >
      <AnimatePresence initial={false}>
        {activeEntry && (
          <motion.div
            key={activeEntry.turnSeq}
            initial={
              prefersReducedMotion
                ? { opacity: 0 }
                : { opacity: 0, y: 12, filter: 'blur(2px)' }
            }
            animate={
              prefersReducedMotion
                ? { opacity: 1, transition: { duration: 0.14 } }
                : {
                    opacity: 1,
                    y: 0,
                    filter: 'blur(0px)',
                    transition: {
                      duration: 0.3,
                      delay: 0.06,
                      ease: [0.16, 1, 0.3, 1],
                    },
                  }
            }
            exit={
              prefersReducedMotion
                ? { opacity: 0, transition: { duration: 0.12 } }
                : {
                    opacity: 0,
                    y: -16,
                    filter: 'blur(2px)',
                    transition: {
                      duration: 0.24,
                      ease: [0.4, 0, 1, 1],
                    },
                  }
            }
            className="absolute inset-0 flex items-center justify-center"
          >
            <div className="flex w-full justify-center overflow-hidden px-4 [mask-image:linear-gradient(90deg,transparent_0%,black_7%,black_98%,transparent_100%)]">
              <div className="flex max-w-full justify-end overflow-hidden pl-4 pr-1">
                <p
                  className={`whitespace-nowrap font-display text-[14px] tracking-[-0.015em] transition-colors duration-300 drop-shadow-[0_1px_12px_rgba(223,226,230,0.92)] dark:drop-shadow-[0_2px_14px_rgba(6,6,7,0.95)] sm:text-[15px] ${
                    activeEntry.source === 'interim'
                      ? 'font-normal text-zinc-600/95 dark:text-zinc-300/80'
                      : 'font-normal text-zinc-900/90 dark:text-zinc-100/95'
                  }`}
                >
                  {activeEntry.speakerLabel && (
                    <span className="mr-2 font-medium text-zinc-950 dark:text-white">
                      {activeEntry.speakerLabel}
                    </span>
                  )}
                  <span>{activeEntry.text}</span>
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
