import { useEffect, useState, type FormEvent } from 'react';
import { Mic, ShieldCheck, X } from 'lucide-react';
import {
  LISTEN_AUDIO_RETENTION_POLICIES,
  LISTEN_SESSION_TYPES,
  type ListenAudioRetentionPolicy,
  type ListenSessionType,
} from '../listen/contracts';

interface ListenActivationModalProps {
  isOpen: boolean;
  isStarting: boolean;
  defaultSessionType?: ListenSessionType;
  errorMessage?: string | null;
  onStart: (input: {
    type: ListenSessionType;
    title?: string;
    consentConfirmed: boolean;
    audioRetentionPolicy: ListenAudioRetentionPolicy;
  }) => Promise<void> | void;
  onClose: () => void;
}

const SESSION_TYPE_OPTIONS: Array<{
  value: ListenSessionType;
  label: string;
  hint: string;
}> = [
  { value: 'meeting', label: 'Meeting', hint: 'Decisions, actions, and follow-ups' },
  { value: 'lecture', label: 'Lecture', hint: 'Concepts, definitions, and key points' },
  { value: 'conversation', label: 'Conversation', hint: 'Ideas, reflections, and context' },
  { value: 'other', label: 'Other', hint: 'General session capture' },
];

const RETENTION_LABELS: Record<ListenAudioRetentionPolicy, { label: string; detail: string }> = {
  retain_indefinitely: {
    label: 'Keep audio indefinitely',
    detail: 'Audio and transcript remain available on this device.',
  },
  retain_90_days: {
    label: 'Keep audio 90 days',
    detail: 'Audio expires after 90 days; transcript stays searchable.',
  },
  retain_30_days: {
    label: 'Keep audio 30 days',
    detail: 'Audio expires after 30 days; transcript stays searchable.',
  },
  transcript_only_after_processing: {
    label: 'Transcript only after processing',
    detail: 'Audio segments are removed once transcript & memory finish.',
  },
};

export function ListenActivationModal({
  isOpen,
  isStarting,
  defaultSessionType,
  errorMessage,
  onStart,
  onClose,
}: ListenActivationModalProps) {
  const [sessionType, setSessionType] = useState<ListenSessionType>(defaultSessionType ?? 'meeting');
  const [title, setTitle] = useState('');
  const [retentionPolicy, setRetentionPolicy] =
    useState<ListenAudioRetentionPolicy>('retain_indefinitely');
  const [consentConfirmed, setConsentConfirmed] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    if (defaultSessionType) {
      setSessionType(defaultSessionType);
    }
    setConsentConfirmed(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isStarting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, isStarting, onClose, defaultSessionType]);

  if (!isOpen) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!consentConfirmed || isStarting) return;
    await onStart({
      type: sessionType,
      title: title.trim() || undefined,
      consentConfirmed: true,
      audioRetentionPolicy: retentionPolicy,
    });
    setTitle('');
    setConsentConfirmed(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/35 p-4 backdrop-blur-[6px] dark:bg-black/65"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isStarting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="listen-activation-title"
        className="chrome-frame flex max-h-[90dvh] w-full max-w-[500px] flex-col overflow-hidden rounded-[22px]"
      >
        <div className="flex items-center justify-between gap-4 border-b border-zinc-950/[0.08] px-5 py-4 dark:border-white/[0.08]">
          <div className="min-w-0">
            <h2
              id="listen-activation-title"
              className="font-display text-[17px] font-semibold tracking-tight text-zinc-950 dark:text-white"
            >
              Start Listen Session
            </h2>
            <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              Capture audio locally, transcribe live, and organize into structured memory.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isStarting}
            aria-label="Close Listen setup"
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-zinc-600 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
          >
            <X className="h-[18px] w-[18px]" strokeWidth={1.8} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Session Type */}
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Session type
            </legend>
            <div className="grid grid-cols-2 gap-2">
              {LISTEN_SESSION_TYPES.map((typeKey) => {
                const opt = SESSION_TYPE_OPTIONS.find((item) => item.value === typeKey)!;
                const selected = sessionType === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setSessionType(opt.value)}
                    aria-pressed={selected}
                    className={`flex min-h-[56px] flex-col items-start justify-center rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 ${
                      selected
                        ? 'border-zinc-950 bg-zinc-950 text-white dark:border-white dark:bg-white dark:text-zinc-950'
                        : 'border-zinc-950/12 bg-zinc-950/[0.03] text-zinc-900 hover:bg-zinc-950/[0.07] dark:border-white/12 dark:bg-white/[0.03] dark:text-zinc-100 dark:hover:bg-white/[0.07]'
                    }`}
                  >
                    <span className="text-[13px] font-semibold">{opt.label}</span>
                    <span
                      className={`mt-0.5 text-[11px] leading-snug ${
                        selected
                          ? 'text-zinc-200 dark:text-zinc-700'
                          : 'text-zinc-600 dark:text-zinc-400'
                      }`}
                    >
                      {opt.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          {/* Optional Title */}
          <div className="space-y-1.5">
            <label
              htmlFor="listen-session-title-input"
              className="block text-xs font-medium text-zinc-700 dark:text-zinc-300"
            >
              Title <span className="font-normal text-zinc-500">(optional)</span>
            </label>
            <input
              id="listen-session-title-input"
              type="text"
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Leave blank to let Miruo name it from topics"
              className="w-full rounded-xl border border-zinc-950/14 bg-zinc-950/[0.03] px-3.5 py-2.5 text-sm text-zinc-950 placeholder:text-zinc-500 focus:border-zinc-950 focus:outline-none dark:border-white/14 dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/50"
            />
          </div>

          {/* Audio Retention */}
          <div className="space-y-1.5">
            <label
              htmlFor="listen-retention-select"
              className="block text-xs font-medium text-zinc-700 dark:text-zinc-300"
            >
              Audio retention
            </label>
            <select
              id="listen-retention-select"
              value={retentionPolicy}
              onChange={(e) => setRetentionPolicy(e.target.value as ListenAudioRetentionPolicy)}
              className="w-full rounded-xl border border-zinc-950/14 bg-zinc-950/[0.03] px-3.5 py-2.5 text-sm text-zinc-950 focus:border-zinc-950 focus:outline-none dark:border-white/14 dark:bg-[#141417] dark:text-zinc-100 dark:focus:border-white/50"
            >
              {LISTEN_AUDIO_RETENTION_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {RETENTION_LABELS[policy].label}
                </option>
              ))}
            </select>
            <p className="text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
              {RETENTION_LABELS[retentionPolicy].detail}
            </p>
          </div>

          {/* Explicit Consent Notice */}
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-zinc-950/12 bg-zinc-950/[0.03] p-3.5 dark:border-white/12 dark:bg-white/[0.03]">
            <input
              type="checkbox"
              checked={consentConfirmed}
              onChange={(e) => setConsentConfirmed(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-400 accent-zinc-950 dark:accent-white"
            />
            <span className="space-y-1 text-xs leading-relaxed text-zinc-800 dark:text-zinc-200">
              <span className="flex items-center gap-1.5 font-semibold text-zinc-950 dark:text-white">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <span>Participant consent confirmed</span>
              </span>
              <span className="block text-zinc-600 dark:text-zinc-400">
                All participants present know this session is being recorded. Audio is stored locally
                in your browser and speakers are labeled generically (Speaker 1, Speaker 2).
              </span>
            </span>
          </label>

          {errorMessage && (
            <p
              role="alert"
              className="rounded-xl border border-zinc-950/15 bg-zinc-950/[0.06] px-3.5 py-2.5 text-xs text-zinc-800 dark:border-white/15 dark:bg-white/[0.06] dark:text-zinc-200"
            >
              {errorMessage}
            </p>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={isStarting}
              className="inline-flex min-h-[40px] items-center justify-center rounded-full px-4 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:bg-zinc-950/[0.07] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!consentConfirmed || isStarting}
              className="chrome-button-primary inline-flex min-h-[40px] items-center justify-center gap-2 rounded-full px-5 text-xs font-semibold whitespace-nowrap transition-opacity disabled:cursor-not-allowed disabled:opacity-35"
            >
              <Mic className="h-3.5 w-3.5" strokeWidth={2} />
              <span>{isStarting ? 'Starting...' : 'Start Listen'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
