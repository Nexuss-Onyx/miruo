import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Briefcase,
  Check,
  GraduationCap,
  Layers,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  Search,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { ListenSession, ListenSessionType } from '../listen/contracts';

/* ------------------------------------------------------------------ */
/*  Props                                                              */
/* ------------------------------------------------------------------ */

interface ListenSessionsPanelProps {
  isOpen: boolean;
  sessions: ListenSession[];
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

type TypeFilter = 'all' | ListenSessionType;

const TYPE_FILTERS: { key: TypeFilter; icon: typeof Layers; label: string }[] = [
  { key: 'all', icon: Layers, label: 'All types' },
  { key: 'meeting', icon: Briefcase, label: 'Meeting' },
  { key: 'lecture', icon: GraduationCap, label: 'Lecture' },
  { key: 'conversation', icon: MessageCircle, label: 'Conversation' },
  { key: 'other', icon: MoreHorizontal, label: 'Other' },
];

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function statusIcon(status: ListenSession['status']) {
  switch (status) {
    case 'ready':
      return (
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-400">
          <Check size={12} strokeWidth={2.5} />
        </span>
      );
    case 'partial':
      return (
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400">
          <TriangleAlert size={11} strokeWidth={2.5} />
        </span>
      );
    default:
      // recording / transcribing / structuring / finalizing
      return (
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-zinc-500/10 text-zinc-500 dark:bg-zinc-400/10 dark:text-zinc-400">
          <Loader2 size={12} strokeWidth={2.5} className="animate-spin" />
        </span>
      );
  }
}

function formatRelative(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = Date.now();
  const diffSec = Math.round((now - d.getTime()) / 1000);
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export function ListenSessionsPanel({
  isOpen,
  sessions,
  onClose,
  onSelectSession,
}: ListenSessionsPanelProps) {
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  /* Focus search input on open */
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  /* Close on Escape */
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (searchOpen) {
          setSearchOpen(false);
          setSearchQuery('');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, searchOpen, onClose]);

  /* Filtered sessions */
  const filtered = useMemo(() => {
    let list = [...sessions].sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
    if (typeFilter !== 'all') {
      list = list.filter((s) => s.type === typeFilter);
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          (s.overview && s.overview.toLowerCase().includes(q)) ||
          s.mainTopics.some((t) => t.toLowerCase().includes(q)),
      );
    }
    return list;
  }, [sessions, typeFilter, searchQuery]);

  if (!isOpen) return null;

  return (
    <>
      {/* Invisible backdrop to close on outside click */}
      <div
        className="fixed inset-0 z-40"
        onClick={onClose}
        aria-hidden
      />

      {/* Panel — liquid glass card, anchored top-right */}
      <div
        ref={panelRef}
        className="liquid-glass-panel fixed right-4 top-14 z-50 flex w-72 origin-top-right flex-col overflow-hidden rounded-2xl"
        style={{ maxHeight: 'calc(100vh - 5rem)' }}
      >
        {/* ---- Header ---- */}
        <div className="flex items-center gap-2 px-4 pb-2 pt-3.5">
          {/* Type filter icons */}
          <div className="flex flex-1 items-center gap-0.5">
            {TYPE_FILTERS.map(({ key, icon: Icon, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => setTypeFilter(key)}
                title={label}
                aria-label={label}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-all ${
                  typeFilter === key
                    ? 'bg-zinc-950/[0.08] text-zinc-900 dark:bg-white/[0.12] dark:text-white'
                    : 'text-zinc-400 hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300'
                }`}
              >
                <Icon size={15} strokeWidth={1.8} />
              </button>
            ))}
          </div>

          {/* Search toggle */}
          <button
            type="button"
            onClick={() => {
              setSearchOpen((v) => !v);
              if (searchOpen) setSearchQuery('');
            }}
            aria-label="Search sessions"
            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-all ${
              searchOpen
                ? 'bg-zinc-950/[0.08] text-zinc-900 dark:bg-white/[0.12] dark:text-white'
                : 'text-zinc-400 hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300'
            }`}
          >
            <Search size={14} strokeWidth={2} />
          </button>
        </div>

        {/* ---- Search bar (animated) ---- */}
        <div
          className={`overflow-hidden transition-all duration-200 ease-out ${
            searchOpen ? 'max-h-12 opacity-100' : 'max-h-0 opacity-0'
          }`}
        >
          <div className="px-3.5 pb-2">
            <div className="flex items-center gap-2 rounded-lg bg-zinc-950/[0.04] px-2.5 py-1.5 dark:bg-white/[0.06]">
              <Search size={13} className="shrink-0 text-zinc-400 dark:text-zinc-500" />
              <input
                ref={searchRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search…"
                className="w-full bg-transparent text-xs text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="text-zinc-400 hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Thin separator */}
        <div className="mx-3.5 h-px bg-zinc-950/[0.06] dark:bg-white/[0.06]" />

        {/* ---- Sessions list ---- */}
        <div className="flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 py-10 text-center">
              <span className="text-xs text-zinc-400 dark:text-zinc-500">
                {sessions.length === 0 ? 'No sessions yet' : 'No matches'}
              </span>
            </div>
          ) : (
            filtered.map((s) => (
              <button
                key={s.sessionId}
                type="button"
                onClick={() => onSelectSession(s.sessionId)}
                className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-zinc-950/[0.05] dark:hover:bg-white/[0.06]"
              >
                {/* Title + meta */}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium leading-tight text-zinc-800 dark:text-zinc-200">
                    {s.title}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-zinc-400 dark:text-zinc-500">
                    {formatRelative(s.startedAt)}
                    {s.mainTopics.length > 0 && ` · ${s.mainTopics[0]}`}
                  </p>
                </div>

                {/* Status icon */}
                {statusIcon(s.status)}
              </button>
            ))
          )}
        </div>
      </div>
    </>
  );
}
