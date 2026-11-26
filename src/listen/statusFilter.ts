import type { ListenProcessingStatus } from './contracts';

export type ListenStatusFilterKey = 'ready' | 'processing' | 'partial';

export const LISTEN_STATUS_FILTER_KEYS: readonly ListenStatusFilterKey[] = [
  'ready',
  'processing',
  'partial',
] as const;

export const LISTEN_STATUS_FILTER_LABELS: Record<ListenStatusFilterKey, string> = {
  ready: 'Ready',
  processing: 'Processing',
  partial: 'Partial',
};

export function matchesListenStatusBucket(
  status: ListenProcessingStatus,
  bucket: ListenStatusFilterKey,
): boolean {
  if (bucket === 'ready') return status === 'ready';
  if (bucket === 'partial') return status === 'partial';
  return (
    status === 'recording' ||
    status === 'transcribing' ||
    status === 'structuring' ||
    status === 'finalizing'
  );
}

export function matchesListenStatusSelections(
  status: ListenProcessingStatus,
  selected: readonly ListenStatusFilterKey[],
): boolean {
  if (selected.length === 0) return true;
  return selected.some((bucket) => matchesListenStatusBucket(status, bucket));
}

export function toggleListenStatusSelection(
  selected: readonly ListenStatusFilterKey[],
  target: ListenStatusFilterKey,
): ListenStatusFilterKey[] {
  const nextSet = new Set(selected);
  if (nextSet.has(target)) {
    nextSet.delete(target);
  } else {
    nextSet.add(target);
  }
  return LISTEN_STATUS_FILTER_KEYS.filter((key) => nextSet.has(key));
}

export function summarizeListenStatusCounts(
  sessions: ReadonlyArray<{ status: ListenProcessingStatus }>,
): Record<ListenStatusFilterKey, number> & { total: number } {
  let ready = 0;
  let processing = 0;
  let partial = 0;

  for (const session of sessions) {
    if (matchesListenStatusBucket(session.status, 'ready')) {
      ready += 1;
    } else if (matchesListenStatusBucket(session.status, 'partial')) {
      partial += 1;
    } else if (matchesListenStatusBucket(session.status, 'processing')) {
      processing += 1;
    }
  }

  return {
    ready,
    processing,
    partial,
    total: sessions.length,
  };
}

export function formatListenStatusTriggerLabel(
  selected: readonly ListenStatusFilterKey[],
): string {
  if (selected.length === 0) return 'Status';
  if (selected.length === 1) return LISTEN_STATUS_FILTER_LABELS[selected[0]];
  if (selected.length === LISTEN_STATUS_FILTER_KEYS.length) return 'All';
  return `${selected.length} selected`;
}
