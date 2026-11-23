import test from 'node:test';
import assert from 'node:assert/strict';
import { computeWaveformBars } from './waveform';

test('computeWaveformBars returns 7 sculpted bars matching reference silhouette', () => {
  const bars = computeWaveformBars(0.5, 1.2, 'speaking');
  assert.equal(bars.length, 7);

  for (const bar of bars) {
    assert.ok(bar.outerHeightPct >= 16 && bar.outerHeightPct <= 100);
    assert.ok(bar.innerHeightPct >= 14 && bar.innerHeightPct <= bar.outerHeightPct);
    assert.ok(bar.glowIntensity >= 0.2 && bar.glowIntensity <= 1);
    assert.ok(bar.outerOpacity > 0 && bar.outerOpacity <= 1);
  }

  // Center core bar is substantially taller than outer edge dots even at rest
  const resting = computeWaveformBars(0, 0.5, 'idle');
  assert.ok(resting[2].outerHeightPct > 45);
  assert.ok(resting[2].outerHeightPct > resting[0].outerHeightPct * 2);
  assert.ok(resting[2].outerHeightPct > resting[6].outerHeightPct * 2);
});

test('higher vocal energy increases bar height and glow intensity', () => {
  const calm = computeWaveformBars(0, 0.8, 'listening');
  const loud = computeWaveformBars(0.95, 0.8, 'listening');

  assert.ok(loud[2].outerHeightPct > calm[2].outerHeightPct);
  assert.ok(loud[2].glowIntensity >= calm[2].glowIntensity);
});

test('reducedMotion eliminates vertical inner offset jitter', () => {
  const bars = computeWaveformBars(0.4, 2.5, 'speaking', true);
  for (const bar of bars) {
    assert.equal(bar.innerOffsetPct, 0);
  }
});
