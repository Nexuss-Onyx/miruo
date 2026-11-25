import { useId } from 'react';

interface PlayVoiceIconProps {
  className?: string;
}

/**
 * Single unified icon combining a prominent Play triangle with a small
 * integrated voice-waveform mark in its bottom-right notch to indicate
 * starting a Listen voice recording.
 */
export function PlayVoiceIcon({ className = 'h-9 w-9' }: PlayVoiceIconProps) {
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
          <rect width="36" height="36" fill="black" />
          <path
            d="M 7.5 7.4 C 7.5 5.6 9.4 4.5 11.0 5.4 L 27.0 15.6 C 28.5 16.5 28.5 19.1 27.0 20.0 L 11.0 30.2 C 9.4 31.1 7.5 30.0 7.5 28.2 Z"
            fill="white"
          />
          <rect x="18.2" y="18.8" width="16.5" height="14.5" rx="4.5" fill="black" />
        </mask>
      </defs>

      {/* Prominent Play triangle */}
      <path
        d="M 7.5 7.4 C 7.5 5.6 9.4 4.5 11.0 5.4 L 27.0 15.6 C 28.5 16.5 28.5 19.1 27.0 20.0 L 11.0 30.2 C 9.4 31.1 7.5 30.0 7.5 28.2 Z"
        fill="currentColor"
        mask={`url(#${maskId})`}
      />

      {/* Small integrated voice waveform inside the single icon */}
      <rect x="20.4" y="23.25" width="2.1" height="4.5" rx="1.05" fill="currentColor" />
      <rect x="23.6" y="20.75" width="2.1" height="9.5" rx="1.05" fill="currentColor" />
      <rect x="26.8" y="22.0" width="2.1" height="7.0" rx="1.05" fill="currentColor" />
      <rect x="30.0" y="23.75" width="2.1" height="3.5" rx="1.05" fill="currentColor" />
    </svg>
  );
}
