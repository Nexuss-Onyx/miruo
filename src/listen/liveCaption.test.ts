import test from 'node:test';
import assert from 'node:assert/strict';
import type { TranscriptPassage } from './contracts';
import {
  computeRemainingFadeMs,
  fadeOutLiveCaption,
  INITIAL_LIVE_CAPTION_STATE,
  LIVE_CAPTION_IDLE_FADE_MS,
  normalizeLiveCaptionText,
  reduceLiveCaptionState,
  shouldReuseTurnOnFinalization,
} from './liveCaption';

function makePassage(
  passageId: string,
  text: string,
  speakerLabel?: string,
): TranscriptPassage {
  return {
    passageId,
    sessionId: 'lsn_sess_test',
    segmentId: 'lsn_seg_test',
    startMs: 0,
    endMs: 1200,
    text,
    rawText: text,
    userEdited: false,
    confidence: 'high',
    createdAt: '2026-11-26T00:00:00.000Z',
    ...(speakerLabel ? { speakerLabel } : {}),
  };
}

test('normalizeLiveCaptionText collapses newlines and extra whitespace onto one line', () => {
  assert.equal(normalizeLiveCaptionText('  hello \n  world\t\tthere  '), 'hello world there');
});

test('interim text streams in place on the same turn without bumping turnSeq', () => {
  const s1 = reduceLiveCaptionState(INITIAL_LIVE_CAPTION_STATE, {
    passages: [],
    interimText: 'We should',
    isActive: true,
    nowMs: 1000,
  });
  assert.equal(s1.turnSeq, 1);
  assert.equal(s1.source, 'interim');
  assert.equal(s1.visible, true);

  const s2 = reduceLiveCaptionState(s1, {
    passages: [],
    interimText: 'We should ship this today',
    isActive: true,
    nowMs: 1400,
  });
  assert.equal(s2.turnSeq, 1);
  assert.equal(s2.text, 'We should ship this today');
  assert.equal(s2.updatedAtMs, 1400);
});

test('finalizing a matching interim utterance reuses turnSeq smoothly, while a new passage increments turnSeq', () => {
  const s1 = reduceLiveCaptionState(INITIAL_LIVE_CAPTION_STATE, {
    passages: [],
    interimText: 'Let us review the roadmap',
    isActive: true,
    nowMs: 2000,
  });

  const settled = reduceLiveCaptionState(s1, {
    passages: [makePassage('lsn_pas_1', 'Let us review the roadmap.', 'Alex')],
    interimText: '',
    isActive: true,
    nowMs: 2500,
  });
  assert.equal(settled.turnSeq, s1.turnSeq);
  assert.equal(settled.source, 'passage');
  assert.equal(settled.speakerLabel, 'Alex');
  assert.equal(settled.text, 'Let us review the roadmap.');

  const nextTurn = reduceLiveCaptionState(settled, {
    passages: [
      makePassage('lsn_pas_1', 'Let us review the roadmap.', 'Alex'),
      makePassage('lsn_pas_2', 'Sounds great, starting with Q2.', 'Sam'),
    ],
    interimText: '',
    isActive: true,
    nowMs: 4000,
  });
  assert.equal(nextTurn.turnSeq, settled.turnSeq + 1);
  assert.equal(nextTurn.text, 'Sounds great, starting with Q2.');
  assert.equal(nextTurn.speakerLabel, 'Sam');
});

test('new interim speech after a faded-out line starts a fresh visible turn', () => {
  const s1 = reduceLiveCaptionState(INITIAL_LIVE_CAPTION_STATE, {
    passages: [makePassage('lsn_pas_1', 'First thought')],
    interimText: '',
    isActive: true,
    nowMs: 1000,
  });
  const faded = fadeOutLiveCaption(s1);
  assert.equal(faded.visible, false);

  const s2 = reduceLiveCaptionState(faded, {
    passages: [makePassage('lsn_pas_1', 'First thought')],
    interimText: 'Second thought starting',
    isActive: true,
    nowMs: 7000,
  });
  assert.equal(s2.visible, true);
  assert.equal(s2.turnSeq, faded.turnSeq + 1);
  assert.equal(s2.text, 'Second thought starting');
});

test('fade timer remaining ms counts down accurately and resets when inactive', () => {
  assert.equal(computeRemainingFadeMs(1000, 3200, LIVE_CAPTION_IDLE_FADE_MS), 2300);
  assert.equal(computeRemainingFadeMs(1000, 6000, LIVE_CAPTION_IDLE_FADE_MS), 0);
  assert.equal(
    shouldReuseTurnOnFinalization('hello world', 'Completely unrelated sentence'),
    false,
  );

  const active = reduceLiveCaptionState(INITIAL_LIVE_CAPTION_STATE, {
    passages: [],
    interimText: 'Testing',
    isActive: true,
    nowMs: 1000,
  });
  const stopped = reduceLiveCaptionState(active, {
    passages: [],
    interimText: '',
    isActive: false,
    nowMs: 2000,
  });
  assert.equal(stopped.visible, false);
  assert.equal(stopped.source, 'none');
  assert.equal(stopped.text, '');
});
