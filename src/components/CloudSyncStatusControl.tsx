import { useEffect, useRef } from 'react';
import { Check, Loader2, RefreshCw, Stethoscope, X } from 'lucide-react';
import type { CloudSyncClientStatus } from '../utils/cloudSyncClient';

interface CloudSyncStatusControlProps {
  status: CloudSyncClientStatus;
  hidden?: boolean;
  hasBottomDock?: boolean;
  isOpen: boolean;
  isBusy?: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onRetrySync: () => void;
  onRunDiagnosis: () => void;
}

function formatSyncTimestamp(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return 'Not yet synced';
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      month: 'short',
      day: 'numeric',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleTimeString();
  }
}

export function CloudSyncStatusControl({
  status,
  hidden = false,
  hasBottomDock = false,
  isOpen,
  isBusy = false,
  onToggleOpen,
  onClose,
  onRetrySync,
  onRunDiagnosis,
}: CloudSyncStatusControlProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, onClose]);

  const isError = status.status === 'error';
  const isSyncing = status.status === 'syncing' || isBusy;
  const isUnconfigured = status.status === 'unconfigured';

  const buttonLabel = isError
    ? 'Cloud sync failed — open diagnostics'
    : isSyncing
      ? 'Checking cloud sync status'
      : isUnconfigured
        ? 'Cloud sync unconfigured (local storage active)'
        : 'Synced with Telegram cloud storage';

  const statusHeadline = isError
    ? 'Cloud sync failed'
    : isSyncing
      ? 'Syncing with cloud'
      : isUnconfigured
        ? 'Local storage only'
        : 'Synced to cloud';

  const diagnosis = status.diagnosis;
  const activeErrorCode = status.errorCode ?? diagnosis?.errorCode ?? null;
  const activeRpcCode = status.rpcCode ?? diagnosis?.rpcCode ?? null;
  const activeSummary =
    status.lastError ??
    diagnosis?.summary ??
    (isUnconfigured
      ? 'Telegram storage variables are not configured; data stays in localStorage.'
      : isSyncing
        ? 'Synchronizing conversation and memory snapshots.'
        : 'Conversation stream, memory graph, preferences, and connectors are backed up.');
  const activeRecommendation = status.recommendation ?? diagnosis?.recommendation ?? null;

  return (
    <div
      ref={containerRef}
      className={`fixed left-3.5 z-40 flex items-center sm:left-5 ${
        hasBottomDock ? 'bottom-[78px] min-[820px]:bottom-5' : 'bottom-3.5 sm:bottom-5'
      } ${hidden ? 'pointer-events-none' : ''}`}
    >
      <button
        type="button"
        onClick={onToggleOpen}
        data-testid="cloud-sync-indicator"
        data-sync-status={status.status}
        aria-label={buttonLabel}
        aria-expanded={isOpen}
        aria-hidden={hidden}
        tabIndex={hidden ? -1 : 0}
        title={buttonLabel}
        className={`relative inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border transition-[opacity,transform,background-color,border-color,color] duration-200 after:absolute after:-inset-2 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${
          hidden ? 'pointer-events-none translate-y-2 opacity-0' : 'translate-y-0'
        } ${
          isError
            ? 'border-red-500/35 bg-red-500/12 text-red-600 opacity-95 hover:bg-red-500/20 hover:opacity-100 dark:border-red-400/35 dark:bg-red-500/15 dark:text-red-400 dark:hover:bg-red-500/25'
            : isSyncing
              ? 'border-zinc-950/10 bg-zinc-950/[0.03] text-zinc-500 opacity-75 hover:bg-zinc-950/[0.08] hover:text-zinc-800 hover:opacity-100 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-400 dark:hover:bg-white/[0.1] dark:hover:text-zinc-200'
              : isUnconfigured
                ? 'border-zinc-950/8 bg-transparent text-zinc-400 opacity-45 hover:bg-zinc-950/[0.06] hover:text-zinc-700 hover:opacity-95 dark:border-white/10 dark:text-zinc-500 dark:hover:bg-white/[0.08] dark:hover:text-zinc-300'
                : 'border-zinc-950/10 bg-zinc-950/[0.025] text-zinc-600 opacity-60 hover:bg-zinc-950/[0.08] hover:text-zinc-900 hover:opacity-100 dark:border-white/10 dark:bg-white/[0.03] dark:text-zinc-400 dark:hover:bg-white/[0.1] dark:hover:text-zinc-200'
        }`}
      >
        {isSyncing ? (
          <Loader2 className="h-2.5 w-2.5 animate-spin" strokeWidth={2.2} />
        ) : isError ? (
          <X className="h-2.5 w-2.5" strokeWidth={2.5} />
        ) : (
          <Check className="h-2.5 w-2.5" strokeWidth={2.4} />
        )}
      </button>

      {isOpen && !hidden && (
        <div
          role="dialog"
          aria-label="Cloud sync diagnostics"
          data-testid="cloud-sync-diagnosis-panel"
          className="chrome-frame absolute bottom-[calc(100%+10px)] left-0 z-50 max-h-[calc(100dvh-6rem)] w-[min(372px,calc(100vw-1.75rem))] overflow-y-auto rounded-2xl p-3.5 text-zinc-900 shadow-xl dark:text-zinc-100"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                  isError
                    ? 'bg-red-500/15 text-red-600 dark:bg-red-500/20 dark:text-red-400'
                    : isSyncing
                      ? 'bg-zinc-950/10 text-zinc-700 dark:bg-white/10 dark:text-zinc-200'
                      : 'bg-zinc-950/10 text-zinc-900 dark:bg-white/12 dark:text-white'
                }`}
              >
                {isSyncing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.1} />
                ) : isError ? (
                  <X className="h-3.5 w-3.5" strokeWidth={2.4} />
                ) : (
                  <Check className="h-3.5 w-3.5" strokeWidth={2.35} />
                )}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 className="text-[13px] font-semibold text-zinc-950 dark:text-white">
                    {statusHeadline}
                  </h2>
                  {activeErrorCode && (
                    <span className="font-mono-code rounded bg-zinc-950/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-zinc-700 dark:bg-white/10 dark:text-zinc-300">
                      {activeErrorCode}
                      {activeRpcCode && activeRpcCode !== activeErrorCode
                        ? ` · ${activeRpcCode}`
                        : ''}
                    </span>
                  )}
                </div>
                <p className="font-mono-code text-[11px] text-zinc-500 dark:text-zinc-400">
                  Last synced: {formatSyncTimestamp(status.lastSyncedAt)}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close cloud sync diagnostics"
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-950/[0.08] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
            {activeSummary}
          </p>

          {activeRecommendation && (isError || isUnconfigured) && (
            <div className="mt-2.5 rounded-xl border border-zinc-950/10 bg-zinc-950/[0.04] px-3 py-2 text-[11px] leading-relaxed text-zinc-700 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-300">
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                Recommended fix:{' '}
              </span>
              {activeRecommendation}
            </div>
          )}

          {diagnosis && (
            <div className="mt-3 space-y-2 border-t border-zinc-950/10 pt-3 dark:border-white/10">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                <span className="font-mono-code">Target: {diagnosis.targetPeer}</span>
                {(diagnosis.scannedActiveDialogs !== undefined ||
                  diagnosis.scannedArchivedDialogs !== undefined) && (
                  <span className="font-mono-code">
                    Dialogs: {diagnosis.scannedActiveDialogs ?? 0} active ·{' '}
                    {diagnosis.scannedArchivedDialogs ?? 0} archived
                  </span>
                )}
              </div>

              {diagnosis.missingVars && diagnosis.missingVars.length > 0 && (
                <p className="font-mono-code text-[11px] text-zinc-600 dark:text-zinc-300">
                  Missing/invalid env: {diagnosis.missingVars.join(', ')}
                </p>
              )}

              <ul className="space-y-1.5" aria-label="Deep diagnosis checks">
                {diagnosis.checks.map((check) => (
                  <li
                    key={check.step}
                    className="rounded-lg bg-zinc-950/[0.03] px-2.5 py-1.5 dark:bg-white/[0.03]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {check.ok ? (
                          <Check
                            className="h-3 w-3 shrink-0 text-zinc-800 dark:text-zinc-200"
                            strokeWidth={2.4}
                          />
                        ) : (
                          <X
                            className="h-3 w-3 shrink-0 text-red-600 dark:text-red-400"
                            strokeWidth={2.5}
                          />
                        )}
                        <span className="truncate text-[11px] font-medium text-zinc-800 dark:text-zinc-200">
                          {check.label}
                        </span>
                      </div>
                      <span className="font-mono-code shrink-0 text-[10px] text-zinc-500 dark:text-zinc-400">
                        {check.durationMs}ms
                      </span>
                    </div>
                    <p className="mt-0.5 pl-[18px] text-[11px] leading-snug text-zinc-600 dark:text-zinc-400">
                      {check.detail}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={onRunDiagnosis}
              disabled={status.isDiagnosing || isSyncing}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-zinc-950/15 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-950/[0.06] hover:text-zinc-950 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              {status.isDiagnosing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Stethoscope className="h-3 w-3" />
              )}
              <span>{status.isDiagnosing ? 'Diagnosing...' : 'Run Deep Diagnosis'}</span>
            </button>

            <button
              type="button"
              onClick={onRetrySync}
              disabled={isSyncing || status.isDiagnosing}
              className="chrome-button-primary inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${isSyncing ? 'animate-spin' : ''}`} />
              <span>Retry Sync</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
