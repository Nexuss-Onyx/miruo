import type { TranscriptPassage } from './contracts';

export const LIVE_CAPTION_IDLE_FADE_MS = 4500;
export const LIVE_CAPTION_PAUSED_FADE_MS = 2200;

export type LiveCaptionSource = 'none' | 'interim' | 'passage';

export interface LiveCaptionState {
  turnSeq: number;
  source: LiveCaptionSource;
  lastPassageId: string | null;
  text: string;
  speakerLabel?: string;
  visible: boolean;
  updatedAtMs: number;
}

export const INITIAL_LIVE_CAPTION_STATE: LiveCaptionState = {
  turnSeq: 0,
  source: 'none',
  lastPassageId: null,
  text: '',
  speakerLabel: undefined,
  visible: false,
  updatedAtMs: 0,
};

export function normalizeLiveCaptionText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function tokenizeComparableWords(text: string): string[] {
  return normalizeLiveCaptionText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .split(' ')
    .filter(Boolean);
}

export function shouldReuseTurnOnFinalization(
  prevInterimText: string,
  finalizedText: string,
): boolean {
  const prevWords = tokenizeComparableWords(prevInterimText);
  const nextWords = tokenizeComparableWords(finalizedText);
  if (prevWords.length === 0 || nextWords.length === 0) {
    return false;
  }

  const prevJoined = prevWords.join(' ');
  const nextJoined = nextWords.join(' ');
  if (nextJoined.startsWith(prevJoined) || prevJoined.startsWith(nextJoined)) {
    return true;
  }

  return prevWords[0] === nextWords[0];
}

export function computeRemainingFadeMs(
  updatedAtMs: number,
  nowMs: number,
  fadeAfterMs: number,
): number {
  if (updatedAtMs <= 0 || fadeAfterMs <= 0) return 0;
  const elapsed = Math.max(0, nowMs - updatedAtMs);
  return Math.max(0, fadeAfterMs - elapsed);
}

export function fadeOutLiveCaption(prev: LiveCaptionState): LiveCaptionState {
  if (!prev.visible) return prev;
  return {
    ...prev,
    visible: false,
  };
}

export function reduceLiveCaptionState(
  prev: LiveCaptionState,
  input: {
    passages: readonly TranscriptPassage[];
    interimText: string;
    isActive: boolean;
    nowMs: number;
  },
): LiveCaptionState {
  if (!input.isActive) {
    if (prev.source === 'none' && !prev.visible && !prev.text) {
      return prev;
    }
    return {
      ...INITIAL_LIVE_CAPTION_STATE,
      turnSeq: prev.turnSeq,
    };
  }

  const normalizedInterim = normalizeLiveCaptionText(input.interimText);
  const latestPassage =
    input.passages.length > 0 ? input.passages[input.passages.length - 1] : null;
  const normalizedPassageText = latestPassage
    ? normalizeLiveCaptionText(latestPassage.text)
    : '';

  if (normalizedInterim) {
    if (prev.source === 'interim' && prev.visible) {
      if (prev.text === normalizedInterim) {
        return prev;
      }
      return {
        ...prev,
        text: normalizedInterim,
        updatedAtMs: input.nowMs,
      };
    }

    return {
      turnSeq: prev.turnSeq + 1,
      source: 'interim',
      lastPassageId: latestPassage?.passageId ?? prev.lastPassageId,
      text: normalizedInterim,
      speakerLabel: undefined,
      visible: true,
      updatedAtMs: input.nowMs,
    };
  }

  if (latestPassage && normalizedPassageText) {
    if (latestPassage.passageId !== prev.lastPassageId) {
      const reuseTurn =
        prev.source === 'interim' &&
        prev.visible &&
        shouldReuseTurnOnFinalization(prev.text, normalizedPassageText);

      return {
        turnSeq: reuseTurn ? prev.turnSeq : prev.turnSeq + 1,
        source: 'passage',
        lastPassageId: latestPassage.passageId,
        text: normalizedPassageText,
        speakerLabel: latestPassage.speakerLabel?.trim() || undefined,
        visible: true,
        updatedAtMs: input.nowMs,
      };
    }

    return prev;
  }

  if (prev.source !== 'none' || prev.visible || prev.text) {
    return {
      ...INITIAL_LIVE_CAPTION_STATE,
      turnSeq: prev.turnSeq,
    };
  }

  return prev;
}
