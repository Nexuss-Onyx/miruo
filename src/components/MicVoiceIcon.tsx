import { useId } from 'react';

interface MicVoiceIconProps {
  className?: string;
}

/**
 * Single unified icon combining a prominent Mic silhouette with small
 * integrated voice-waveform bars in the bottom-right corner — mirrors
 * the PlayVoiceIcon style for the voice-record action.
 */
export function MicVoiceIcon({ className = 'h-[18px] w-[18px]' }: MicVoiceIconProps) {
  const maskId = useId();

  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <mask id={maskId}>
          <rect width="36" height="36" fill="white" />
          {/* Carve out space for the waveform bars */}
          <rect x="19" y="20" width="18" height="17" rx="3" fill="black" />
        </mask>
      </defs>

      {/* Mic body — rounded capsule */}
      <rect
        x="12" y="3" width="12" height="18" rx="6"
        fill="currentColor"
        mask={`url(#${maskId})`}
      />

      {/* Mic cradle arc */}
      <path
        d="M 8 18 C 8 24.6 12.5 28 18 28 C 20 28 21 27.6 21 27.6"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        fill="none"
        mask={`url(#${maskId})`}
      />

      {/* Stand stem */}
      <line
        x1="18" y1="28" x2="18" y2="33"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />

      {/* Stand base */}
      <line
        x1="13.5" y1="33" x2="22.5" y2="33"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />

      {/* Small integrated voice waveform bars — bottom-right */}
      <rect x="21.0" y="25.0"  width="2.1" height="4.5" rx="1.05" fill="currentColor" />
      <rect x="24.2" y="22.5"  width="2.1" height="9.5" rx="1.05" fill="currentColor" />
      <rect x="27.4" y="24.0"  width="2.1" height="6.0" rx="1.05" fill="currentColor" />
      <rect x="30.6" y="25.5"  width="2.1" height="3.5" rx="1.05" fill="currentColor" />
    </svg>
  );
}
