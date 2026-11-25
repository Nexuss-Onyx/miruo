import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from 'lucide-react';
import type { ListenAudioStoreAdapter, SegmentPlaybackHandle } from '../listen/audioStore';
import { formatTimestampMmSs } from '../listen/chunker';
import type { AudioSegmentRecord, ListenBookmark } from '../listen/contracts';

export interface ListenAudioSeekRequest {
  timestampMs: number;
  nonce: number;
  autoPlay?: boolean;
}

interface ListenAudioPlayerProps {
  sessionId: string;
  totalDurationMs: number;
  audioStore: ListenAudioStoreAdapter;
  bookmarks?: ListenBookmark[];
  seekRequest?: ListenAudioSeekRequest | null;
  onTimeUpdate?: (timestampMs: number) => void;
}

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

export function ListenAudioPlayer({
  sessionId,
  totalDurationMs,
  audioStore,
  bookmarks = [],
  seekRequest,
  onTimeUpdate,
}: ListenAudioPlayerProps) {
  const [segments, setSegments] = useState<AudioSegmentRecord[]>([]);
  const [isLoadingSegments, setIsLoadingSegments] = useState(true);
  const [activeSegmentIndex, setActiveSegmentIndex] = useState(0);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<(typeof PLAYBACK_RATES)[number]>(1);
  const [playbackNotice, setPlaybackNotice] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const handlesRef = useRef<Map<string, SegmentPlaybackHandle>>(new Map());
  const pendingSeekOffsetSecRef = useRef<number | null>(null);
  const shouldPlayOnLoadRef = useRef(false);
  const segmentsRef = useRef<AudioSegmentRecord[]>([]);
  segmentsRef.current = segments;
  const activeSegmentIndexRef = useRef(0);
  activeSegmentIndexRef.current = activeSegmentIndex;
  const onTimeUpdateRef = useRef(onTimeUpdate);
  onTimeUpdateRef.current = onTimeUpdate;

  const effectiveTotalDurationMs = useMemo(() => {
    const segMax = segments.reduce((max, seg) => Math.max(max, seg.endMs), 0);
    return Math.max(totalDurationMs, segMax, 1_000);
  }, [segments, totalDurationMs]);

  useEffect(() => {
    let cancelled = false;
    setIsLoadingSegments(true);
    setPlaybackNotice(null);
    setIsPlaying(false);
    setCurrentTimeMs(0);
    setActiveSegmentIndex(0);

    const handles = handlesRef.current;
    for (const h of handles.values()) {
      h.revoke();
    }
    handles.clear();

    void audioStore
      .listSessionSegments(sessionId)
      .then((list) => {
        if (!cancelled) {
          setSegments(list);
          setIsLoadingSegments(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSegments([]);
          setIsLoadingSegments(false);
        }
      });

    return () => {
      cancelled = true;
      for (const h of handles.values()) {
        h.revoke();
      }
      handles.clear();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
      }
    };
  }, [audioStore, sessionId]);

  const loadAndSeekSegment = useCallback(
    async (targetGlobalMs: number, autoPlay: boolean) => {
      const clampedMs = Math.max(0, Math.min(targetGlobalMs, effectiveTotalDurationMs));
      setCurrentTimeMs(clampedMs);
      onTimeUpdateRef.current?.(clampedMs);
      setPlaybackNotice(null);

      const list = segmentsRef.current;
      if (list.length === 0) return;

      let segIdx = list.findIndex((s) => clampedMs >= s.startMs && clampedMs <= s.endMs);
      if (segIdx === -1) {
        segIdx = list.findIndex((s) => s.endMs >= clampedMs);
      }
      if (segIdx === -1) {
        segIdx = list.length - 1;
      }

      const targetSeg = list[segIdx];
      const offsetSec = Math.max(0, (clampedMs - targetSeg.startMs) / 1_000);
      setActiveSegmentIndex(segIdx);
      activeSegmentIndexRef.current = segIdx;

      const audioEl = audioRef.current;
      if (!audioEl) return;

      let handle = handlesRef.current.get(targetSeg.segId);
      if (!handle) {
        const created = await audioStore.createSegmentPlaybackUrl(targetSeg.segId).catch(() => null);
        if (!created) {
          setPlaybackNotice('Audio data unavailable for this segment.');
          setIsPlaying(false);
          return;
        }
        handle = created;
        handlesRef.current.set(targetSeg.segId, handle);
      }

      audioEl.playbackRate = playbackRate;
      const alreadyLoadedSame = audioEl.dataset.segId === targetSeg.segId && Boolean(audioEl.src);
      if (alreadyLoadedSame && audioEl.readyState >= 1) {
        try {
          audioEl.currentTime = offsetSec;
        } catch {
          // Ignore seek range errors before buffer ready
        }
        if (autoPlay) {
          void audioEl
            .play()
            .then(() => setIsPlaying(true))
            .catch(() => setIsPlaying(false));
        }
      } else {
        pendingSeekOffsetSecRef.current = offsetSec;
        shouldPlayOnLoadRef.current = autoPlay;
        audioEl.dataset.segId = targetSeg.segId;
        audioEl.src = handle.url;
        audioEl.load();
      }
    },
    [audioStore, effectiveTotalDurationMs, playbackRate],
  );

  // Respond to external jump requests (chunks, highlights, passages, bookmarks, citations)
  useEffect(() => {
    if (!seekRequest) return;
    void loadAndSeekSegment(seekRequest.timestampMs, seekRequest.autoPlay !== false);
  }, [seekRequest, loadAndSeekSegment]);

  const handleTogglePlay = useCallback(() => {
    const audioEl = audioRef.current;
    if (!audioEl || segments.length === 0) return;

    if (isPlaying) {
      audioEl.pause();
      setIsPlaying(false);
      return;
    }

    if (audioEl.src && audioEl.dataset.segId) {
      audioEl.playbackRate = playbackRate;
      void audioEl
        .play()
        .then(() => setIsPlaying(true))
        .catch(() => {
          void loadAndSeekSegment(currentTimeMs, true);
        });
    } else {
      void loadAndSeekSegment(currentTimeMs, true);
    }
  }, [currentTimeMs, isPlaying, loadAndSeekSegment, playbackRate, segments.length]);

  const handleCycleSpeed = useCallback(() => {
    const nextIdx = (PLAYBACK_RATES.indexOf(playbackRate) + 1) % PLAYBACK_RATES.length;
    const nextRate = PLAYBACK_RATES[nextIdx];
    setPlaybackRate(nextRate);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }
  }, [playbackRate]);

  if (isLoadingSegments) {
    return (
      <div className="flex h-12 items-center justify-between rounded-xl border border-zinc-950/10 bg-zinc-950/[0.03] px-3.5 text-xs text-zinc-600 dark:border-white/10 dark:bg-white/[0.03] dark:text-zinc-400">
        <span>Loading saved audio segments...</span>
      </div>
    );
  }

  if (segments.length === 0) {
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-zinc-950/10 bg-zinc-950/[0.03] px-3.5 py-2.5 text-xs text-zinc-600 dark:border-white/10 dark:bg-white/[0.03] dark:text-zinc-400">
        <VolumeX className="h-4 w-4 shrink-0 text-zinc-500" />
        <span>
          Original audio is not stored for this session. Timestamp references still navigate sections
          and transcript passages.
        </span>
      </div>
    );
  }

  const progressPct = Math.min(100, Math.max(0, (currentTimeMs / effectiveTotalDurationMs) * 100));

  return (
    <div
      data-testid="listen-audio-player"
      className="rounded-xl border border-zinc-950/10 bg-zinc-950/[0.03] px-3.5 py-2.5 dark:border-white/10 dark:bg-white/[0.03]"
    >
      <audio
        ref={audioRef}
        preload="metadata"
        onLoadedMetadata={() => {
          const el = audioRef.current;
          if (!el) return;
          el.playbackRate = playbackRate;
          if (pendingSeekOffsetSecRef.current !== null) {
            try {
              el.currentTime = pendingSeekOffsetSecRef.current;
            } catch {
              // Ignore seek errors on partial headers
            }
            pendingSeekOffsetSecRef.current = null;
          }
          if (shouldPlayOnLoadRef.current) {
            shouldPlayOnLoadRef.current = false;
            void el
              .play()
              .then(() => setIsPlaying(true))
              .catch(() => setIsPlaying(false));
          }
        }}
        onTimeUpdate={() => {
          const el = audioRef.current;
          const seg = segmentsRef.current[activeSegmentIndexRef.current];
          if (!el || !seg) return;
          const globalMs = seg.startMs + Math.round(el.currentTime * 1_000);
          setCurrentTimeMs(globalMs);
          onTimeUpdateRef.current?.(globalMs);
        }}
        onEnded={() => {
          const nextIdx = activeSegmentIndexRef.current + 1;
          const nextSeg = segmentsRef.current[nextIdx];
          if (nextSeg) {
            void loadAndSeekSegment(nextSeg.startMs, true);
          } else {
            setIsPlaying(false);
          }
        }}
        onError={() => {
          setIsPlaying(false);
          setPlaybackNotice('Browser could not decode this audio segment.');
        }}
      />

      <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
        {/* Transport Controls */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void loadAndSeekSegment(currentTimeMs - 10_000, isPlaying)}
            aria-label="Rewind 10 seconds"
            title="Rewind 10s"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-700 transition-colors hover:bg-zinc-950/[0.08] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={isPlaying ? 'Pause audio playback' : 'Play session audio'}
            className="chrome-button-primary inline-flex h-8 w-8 items-center justify-center rounded-full transition-transform active:scale-95"
          >
            {isPlaying ? (
              <Pause className="h-3.5 w-3.5" />
            ) : (
              <Play className="ml-0.5 h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => void loadAndSeekSegment(currentTimeMs + 10_000, isPlaying)}
            aria-label="Forward 10 seconds"
            title="Forward 10s"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-700 transition-colors hover:bg-zinc-950/[0.08] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Interactive Scrubber */}
        <div className="relative flex min-w-[140px] flex-1 items-center">
          <div className="relative h-5 w-full flex items-center">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-950/12 dark:bg-white/12">
              <div
                style={{ width: `${progressPct}%` }}
                className="h-full rounded-full bg-zinc-950 transition-[width] duration-100 dark:bg-white"
              />
            </div>

            {/* Bookmark Markers */}
            {bookmarks.map((bm) => {
              const leftPct = Math.min(
                100,
                Math.max(0, (bm.timestampMs / effectiveTotalDurationMs) * 100),
              );
              return (
                <button
                  key={bm.bookmarkId}
                  type="button"
                  onClick={() => void loadAndSeekSegment(bm.timestampMs, true)}
                  title={`${formatTimestampMmSs(bm.timestampMs)} · ${bm.label}`}
                  aria-label={`Jump to bookmark: ${bm.label}`}
                  style={{ left: `${leftPct}%` }}
                  className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white bg-zinc-900 dark:border-zinc-900 dark:bg-zinc-100"
                />
              );
            })}

            <input
              type="range"
              aria-label="Audio timeline position"
              min={0}
              max={effectiveTotalDurationMs}
              value={Math.min(effectiveTotalDurationMs, currentTimeMs)}
              onChange={(e) => {
                const nextMs = Number(e.target.value);
                void loadAndSeekSegment(nextMs, isPlaying);
              }}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
          </div>
        </div>

        {/* Tabular Timestamp + Speed */}
        <div className="flex shrink-0 items-center gap-2">
          <span
            data-testid="listen-player-time"
            className="font-mono-code text-[11px] font-medium whitespace-nowrap text-zinc-700 dark:text-zinc-300"
          >
            {formatTimestampMmSs(currentTimeMs)} / {formatTimestampMmSs(effectiveTotalDurationMs)}
          </span>
          <button
            type="button"
            onClick={handleCycleSpeed}
            aria-label={`Playback speed ${playbackRate}x`}
            className="font-mono-code inline-flex min-h-[26px] items-center rounded-md border border-zinc-950/12 px-1.5 text-[11px] font-medium text-zinc-700 transition-colors hover:bg-zinc-950/[0.06] dark:border-white/12 dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            {playbackRate}x
          </button>
          <Volume2 className="hidden h-3.5 w-3.5 text-zinc-500 sm:block" />
        </div>
      </div>

      {playbackNotice && (
        <p className="mt-1.5 text-[11px] text-zinc-600 dark:text-zinc-400">{playbackNotice}</p>
      )}
    </div>
  );
}
