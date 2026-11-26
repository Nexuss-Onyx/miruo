interface PauseVoiceWaveIconProps {
  className?: string;
  frequencies?: readonly number[];
  audioLevel?: number;
  isMuted?: boolean;
}

const BAR_CENTER_X = [12.2, 15.1, 18.0, 20.9, 23.8] as const;
const BAR_WIDTH = 1.9;
const BAR_RADIUS = 0.95;
const BAR_BASE_HEIGHTS = [4.4, 6.2, 8.4, 6.2, 4.4] as const;
const BAR_PEAK_WEIGHTS = [0.76, 0.94, 1.0, 0.92, 0.74] as const;
const MAX_BAR_HEIGHT = 23.5;

/**
 * Pause silhouette (`||`) fused with five live vertical center lines driven
 * by real-time microphone frequency energy so the inner wave rises and falls cleanly.
 */
export function PauseVoiceWaveIcon({
  className = 'h-9 w-9',
  frequencies = [0, 0, 0, 0, 0],
  audioLevel = 0,
  isMuted = false,
}: PauseVoiceWaveIconProps) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {/* Left Pause Pillar */}
      <rect
        x="5.0"
        y="7.0"
        width="4.2"
        height="22.0"
        rx="2.1"
        fill="currentColor"
      />

      {/* Five vertical live frequency wave bars centered inside the Pause mark */}
      {BAR_CENTER_X.map((cx, idx) => {
        const rawBand = frequencies[idx] ?? 0;
        const leftNeighbor = frequencies[Math.max(0, idx - 1)] ?? 0;
        const rightNeighbor = frequencies[Math.min(4, idx + 1)] ?? 0;
        const blendedBand = rawBand * 0.72 + (leftNeighbor + rightNeighbor) * 0.14;
        const energy = isMuted
          ? 0
          : Math.min(1, Math.max(blendedBand, audioLevel * 0.78 * BAR_PEAK_WEIGHTS[idx]));

        const height = isMuted
          ? 3.2
          : Math.min(
              MAX_BAR_HEIGHT,
              BAR_BASE_HEIGHTS[idx] +
                energy * (MAX_BAR_HEIGHT - BAR_BASE_HEIGHTS[idx]) * BAR_PEAK_WEIGHTS[idx],
            );
        const y = 18 - height / 2;

        return (
          <rect
            key={idx}
            x={cx - BAR_WIDTH / 2}
            y={y}
            width={BAR_WIDTH}
            height={height}
            rx={BAR_RADIUS}
            fill="currentColor"
            opacity={isMuted ? 0.38 : 0.95}
            style={{
              transition: 'height 70ms linear, y 70ms linear, opacity 180ms ease',
            }}
          />
        );
      })}

      {/* Right Pause Pillar */}
      <rect
        x="26.8"
        y="7.0"
        width="4.2"
        height="22.0"
        rx="2.1"
        fill="currentColor"
      />
    </svg>
  );
}
