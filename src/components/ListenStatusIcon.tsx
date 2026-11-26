import { Check, Loader2 } from 'lucide-react';
import type { ListenProcessingStatus, ListenSessionType } from '../listen/contracts';

export type ListenStatusFilter = 'all' | 'ready' | 'partial' | 'processing';

export const LISTEN_TYPE_LABELS: Record<ListenSessionType, string> = {
  meeting: 'Meeting',
  lecture: 'Lecture',
  conversation: 'Conversation',
  other: 'Other',
};

export const LISTEN_STATUS_LABELS: Record<ListenProcessingStatus, string> = {
  recording: 'Recording',
  transcribing: 'Transcribing',
  structuring: 'Organizing',
  finalizing: 'Summarizing',
  ready: 'Ready',
  partial: 'Partial',
};

export function matchesListenStatusFilter(
  status: ListenProcessingStatus,
  filter: ListenStatusFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'ready') return status === 'ready';
  if (filter === 'partial') return status === 'partial';
  return (
    status === 'recording' ||
    status === 'transcribing' ||
    status === 'structuring' ||
    status === 'finalizing'
  );
}

/** Builds a compact URL-style slug from a session title or fallback timestamp/id. */
export function buildSessionSlug(title: string, sessionId: string, startedAt: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  if (normalized) return normalized;
  const parsed = new Date(startedAt);
  const stamp = Number.isNaN(parsed.getTime())
    ? sessionId.replace(/^lsn_sess_/, '').slice(0, 8)
    : `${String(parsed.getMonth() + 1).padStart(2, '0')}${String(parsed.getDate()).padStart(2, '0')}-${String(parsed.getHours()).padStart(2, '0')}${String(parsed.getMinutes()).padStart(2, '0')}`;
  return `session-${stamp}`;
}

/** Minimal half-filled progress ring SVG representing Partial completion state. */
export function PartialProgressGlyph({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <circle
        cx="8"
        cy="8"
        r="5.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeDasharray="2.4 2.2"
        opacity="0.7"
      />
      <path d="M8 2.5A5.5 5.5 0 0 1 8 13.5V2.5Z" fill="currentColor" />
    </svg>
  );
}

export function ListenStatusIcon({
  status,
  size = 'sm',
}: {
  status: ListenProcessingStatus;
  size?: 'sm' | 'md';
}) {
  const boxClass = size === 'md' ? 'h-6 w-6' : 'h-5 w-5';
  const label = LISTEN_STATUS_LABELS[status] ?? status;

  if (status === 'ready') {
    return (
      <span
        title={label}
        aria-label={label}
        className={`inline-flex ${boxClass} shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-400`}
      >
        <Check size={size === 'md' ? 13 : 11} strokeWidth={2.5} />
      </span>
    );
  }

  if (status === 'partial') {
    return (
      <span
        title={label}
        aria-label={label}
        className={`inline-flex ${boxClass} shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400`}
      >
        <PartialProgressGlyph className={size === 'md' ? 'h-3.5 w-3.5' : 'h-3 w-3'} />
      </span>
    );
  }

  return (
    <span
      title={label}
      aria-label={label}
      className={`inline-flex ${boxClass} shrink-0 items-center justify-center rounded-full bg-zinc-500/12 text-zinc-600 dark:bg-zinc-400/12 dark:text-zinc-300`}
    >
      <Loader2 size={size === 'md' ? 13 : 11} strokeWidth={2.4} className="animate-spin" />
    </span>
  );
}
