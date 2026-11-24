import {
  MEMORY_CATEGORIES,
  type ManifestCategorySummary,
  type ManifestTemporalInventory,
  type NavigationManifestComponent,
} from './contracts.js';
import type { MemoryStoreSnapshot } from './store.js';

export interface ManifestBuildOptions {
  page?: number;
  pageSize?: number;
  recentWindowMs?: number;
  nowMs?: number;
}

const DEFAULT_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Builds Component B — Memory Navigation Manifest strictly from L1 metadata envelopes
 * and temporal node descriptors (never loading L2 content bodies or raw L0 transcripts).
 */
export function buildNavigationManifest(
  snapshot: MemoryStoreSnapshot,
  options: ManifestBuildOptions = {},
): NavigationManifestComponent {
  const page = Math.max(0, Math.trunc(options.page ?? 0));
  const pageSize = Math.max(1, Math.min(MEMORY_CATEGORIES.length, Math.trunc(options.pageSize ?? MEMORY_CATEGORIES.length)));
  const recentWindowMs = options.recentWindowMs ?? DEFAULT_RECENT_WINDOW_MS;
  const nowMs = options.nowMs ?? Date.now();
  const recentCutoff = nowMs - recentWindowMs;

  const allEnvelopes = Object.values(snapshot.memories).map((record) => record.metadata);
  const allActiveEntities = new Set<string>();
  let unresolvedOpenLoops = 0;

  const categorySummaries: ManifestCategorySummary[] = MEMORY_CATEGORIES.map((category) => {
    const matching = allEnvelopes.filter((env) => env.category === category);
    const active = matching.filter((env) => env.status === 'active');

    let recentlyChangedCount = 0;
    const entityScore = new Map<string, number>();

    for (const env of matching) {
      const recordedMs = Date.parse(env.temporal.recorded_at);
      if (!Number.isNaN(recordedMs) && recordedMs >= recentCutoff) {
        recentlyChangedCount += 1;
      }

      if (env.status === 'active') {
        for (const entity of env.entities) {
          allActiveEntities.add(entity);
          entityScore.set(entity, (entityScore.get(entity) ?? 0) + 1 + env.importance);
        }
      }
    }

    if (category === 'open_loops') {
      unresolvedOpenLoops = active.length;
    }

    const topEntities = Array.from(entityScore.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([entity]) => entity);

    return {
      category,
      totalCount: matching.length,
      activeCount: active.length,
      recentlyChangedCount,
      topEntities,
    };
  });

  const nonEmptyCategories = categorySummaries.filter((c) => c.totalCount > 0);
  const pool = nonEmptyCategories.length > 0 ? nonEmptyCategories : categorySummaries;
  const start = page * pageSize;
  const pagedCategories = pool.slice(start, start + pageSize);
  const hasMore = start + pageSize < pool.length;

  const temporalInventory: ManifestTemporalInventory = {
    day: 0,
    week: 0,
    month: 0,
    year: 0,
    latestDayAt: null,
  };

  for (const node of Object.values(snapshot.temporalNodes)) {
    temporalInventory[node.granularity] += 1;
    if (
      node.granularity === 'day' &&
      (!temporalInventory.latestDayAt || node.end_at > temporalInventory.latestDayAt)
    ) {
      temporalInventory.latestDayAt = node.end_at;
    }
  }

  const base: NavigationManifestComponent = {
    categories: pagedCategories,
    temporalInventory,
    activeEntityCount: allActiveEntities.size,
    unresolvedOpenLoops,
    page,
    pageSize,
    hasMore,
    tokenEstimate: 0,
  };

  return {
    ...base,
    tokenEstimate: Math.max(1, Math.ceil(JSON.stringify(base).length / 4)),
  };
}
