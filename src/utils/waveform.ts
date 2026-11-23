export type WaveformState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

export interface WaveformBarFrame {
  index: number;
  outerHeightPct: number;
  innerHeightPct: number;
  innerOffsetPct: number;
  hotspotAtTop: boolean;
  glowIntensity: number;
  outerOpacity: number;
}

// Reference-matched sculpted silhouette across 7 bars:
// soft outer dots -> mid shoulders -> tall center-left & center-right core
const BAR_ENVELOPE = [0.22, 0.62, 0.96, 0.78, 0.72, 0.56, 0.2] as const;
const BAR_PHASE_OFFSETS = [0.35, 1.4, 2.25, 3.15, 4.2, 5.1, 6.0] as const;
const BAR_HOTSPOT_TOP = [false, true, false, true, false, false, false] as const;

export function computeWaveformBars(
  energy: number,
  phase: number,
  state: WaveformState,
  reducedMotion = false,
): WaveformBarFrame[] {
  const clampedEnergy = Number.isFinite(energy) ? Math.min(1, Math.max(0, energy)) : 0;

  return BAR_ENVELOPE.map((envelope, index) => {
    const offset = BAR_PHASE_OFFSETS[index];
    const primaryWave = reducedMotion ? 0 : Math.sin(phase * 1.45 + offset);
    const secondaryWave = reducedMotion ? 0 : Math.cos(phase * 2.2 - offset * 1.25);

    const stateBase =
      state === 'speaking'
        ? 0.66
        : state === 'listening'
          ? 0.58
          : state === 'thinking'
            ? 0.6
            : state === 'connecting'
              ? 0.52
              : 0.52;

    const motionAmplitude =
      state === 'speaking' || state === 'listening'
        ? 0.16 + clampedEnergy * 0.34
        : state === 'thinking'
          ? 0.2
          : state === 'connecting'
            ? 0.14
            : 0.1;

    const waveNormalized = (primaryWave * 0.68 + secondaryWave * 0.32 + 1) * 0.5;
    const outerHeightRaw =
      (stateBase + motionAmplitude * waveNormalized + clampedEnergy * 0.28) * envelope * 100;
    const outerHeightPct = Math.min(100, Math.max(16, Math.round(outerHeightRaw * 10) / 10));

    const innerRatio = 0.54 + 0.26 * ((secondaryWave + 1) * 0.5);
    const innerHeightPct = Math.min(
      outerHeightPct,
      Math.max(14, Math.round(outerHeightPct * innerRatio * 10) / 10),
    );

    const maxShift = Math.max(0, (outerHeightPct - innerHeightPct) * 0.42);
    const innerOffsetPct = reducedMotion
      ? 0
      : Math.round(primaryWave * maxShift * 10) / 10;

    const isOuterDot = index === 0 || index === BAR_ENVELOPE.length - 1;
    const baseGlow = isOuterDot ? 0.32 : 0.72;
    const glowIntensity = Math.min(
      1,
      Math.max(0.2, baseGlow + clampedEnergy * 0.28 + (state === 'speaking' ? 0.12 : 0)),
    );

    const outerOpacity = isOuterDot ? 0.16 : 0.17 + clampedEnergy * 0.15;

    return {
      index,
      outerHeightPct,
      innerHeightPct,
      innerOffsetPct,
      hotspotAtTop: BAR_HOTSPOT_TOP[index],
      glowIntensity,
      outerOpacity,
    };
  });
}
