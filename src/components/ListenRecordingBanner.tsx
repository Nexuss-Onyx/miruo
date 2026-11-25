import { useState } from 'react';
import { ChevronDown, ChevronUp, Pause, Play, Square } from 'lucide-react';
import { formatTimestampMmSs } from '../listen/chunker';
import type { ListenSession, TranscriptPassage } from '../listen/contracts';
import type { ListenRecorderState } from '../hooks/useListenRecorder';

interface ListenRecordingBannerProps {
  session: ListenSession;
  recorderState: ListenRecorderState;
  activeDurationMs: number;
  audioLevel: number;
  segmentCount: number;
  passages: TranscriptPassage[];
  interimText: string;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}

const SESSION_TYPE_NAMES: Record<ListenSession['type'], string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Session',
};

export function ListenRecordingBanner({
  session,
  recorderState,
  activeDurationMs,
  audioLevel,
  segmentCount,
  passages,
  interimText,
  onPause,
  onResume,
  onStop,
}: ListenRecordingBannerProps) {
  const [showTranscript, setShowTranscript] = useState(false);

  const isPaused = recorderState === 'paused';
  const isStopping = recorderState === 'stopping';
  const durationLabel = formatTimestampMmSs(activeDurationMs);
  const clampedLevel = Math.min(1, Math.max(0, audioLevel));

  const barMultipliers = [0.45, 0.85, 0.65, 1.0, 0.55];

  return (
    <div
      role="region"
      aria-label="Active Listen recording controls"
      className="relative z-20 mx-auto w-full max-w-[740px] px-3.5 pb-2 sm:px-4"
    >
      <div className="chrome-frame overflow-hidden rounded-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 sm:px-4">
          {/* Left: Active State, Elapsed Duration & Title */}
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-zinc-950/[0.06] dark:bg-white/[0.08]">
              <div
                aria-hidden="true"
                className="flex h-4 items-center gap-[2px]"
              >
                {barMultipliers.map((mult, idx) => {
                  const activeHeight = isPaused || isStopping
                    ? 22
                    : Math.round(24 + clampedLevel * mult * 76);
                  return (
                    <span
                      key={idx}
                      style={{ height: `${Math.min(100, activeHeight)}%` }}
                      className={`w-[2px] rounded-full transition-[height] duration-100 ${
                        isPaused
                          ? 'bg-zinc-400 dark:bg-zinc-500'
                          : 'bg-zinc-950 dark:bg-white'
                      }`}
                    />
                  );
                })}
              </div>
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                {!isPaused && !isStopping && (
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-zinc-950 dark:bg-white"
                  />
                )}
                <span className="truncate text-[13px] font-semibold text-zinc-950 dark:text-white">
                  {session.title}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-400">
                <span>{isStopping ? 'Saving audio' : isPaused ? 'Paused' : 'Listening'}</span>
                <span aria-hidden="true">·</span>
                <span>{SESSION_TYPE_NAMES[session.type]}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-code font-medium text-zinc-900 dark:text-zinc-200">
                  {durationLabel}
                </span>
                {segmentCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-code">
                      {segmentCount} {segmentCount === 1 ? 'part saved' : 'parts saved'}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Right: Live Transcript Toggle + Pause/Resume + Stop */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowTranscript((prev) => !prev)}
              aria-expanded={showTranscript}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-full px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <span>Transcript</span>
              {showTranscript ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>

            {isPaused ? (
              <button
                type="button"
                onClick={onResume}
                disabled={isStopping}
                aria-label="Resume recording"
                className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border border-zinc-950/16 px-3 text-xs font-medium whitespace-nowrap text-zinc-900 transition-colors hover:bg-zinc-950/[0.06] disabled:opacity-40 dark:border-white/16 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
              >
                <Play className="h-3.5 w-3.5" strokeWidth={2} />
                <span>Resume</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onPause}
                disabled={isStopping}
                aria-label="Pause recording"
                className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border border-zinc-950/16 px-3 text-xs font-medium whitespace-nowrap text-zinc-900 transition-colors hover:bg-zinc-950/[0.06] disabled:opacity-40 dark:border-white/16 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
              >
                <Pause className="h-3.5 w-3.5" strokeWidth={2} />
                <span>Pause</span>
              </button>
            )}

            <button
              type="button"
              onClick={onStop}
              disabled={isStopping}
              aria-label="Stop and save Listen session"
              className="chrome-button-primary inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold whitespace-nowrap transition-opacity disabled:opacity-45"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>{isStopping ? 'Stopping...' : 'Stop'}</span>
            </button>
          </div>
        </div>

        {/* Optional Live Transcript Preview Drawer */}
        {showTranscript && (
          <div className="max-h-40 overflow-y-auto border-t border-zinc-950/[0.08] bg-zinc-950/[0.025] px-4 py-2.5 text-xs leading-relaxed dark:border-white/[0.08] dark:bg-white/[0.025]">
            {passages.length === 0 && !interimText.trim() ? (
              <p className="text-zinc-500 dark:text-zinc-400">
                Listening for speech. Incremental transcript appears here cleanly in real time.
              </p>
            ) : (
              <div className="space-y-1.5">
                {passages.slice(-8).map((p) => (
                  <p key={p.passageId} className="text-zinc-800 dark:text-zinc-200">
                    <span className="font-mono-code mr-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      {formatTimestampMmSs(p.startMs)}
                    </span>
                    {p.speakerLabel && (
                      <span className="mr-1.5 font-semibold text-zinc-950 dark:text-white">
                        {p.speakerLabel}:
                      </span>
                    )}
                    <span>{p.text}</span>
                  </p>
                ))}
                {interimText.trim() && (
                  <p className="italic text-zinc-600 dark:text-zinc-400">
                    {interimText}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
