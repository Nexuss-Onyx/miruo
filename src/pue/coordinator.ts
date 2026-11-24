/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 4 (P3.4): Resilient Background Coordinator.
 *
 * Orchestrates idempotent consumption of completed v2 memory events
 * (`MemoryEventAdapter`), candidate extraction (`processExtractionEvent`),
 * evidence evaluation & single-writer profile commits (`UnderstandingProfileManager`),
 * stale-context expiration, and periodic pattern consolidation (`consolidate`).
 *
 * Supports:
 * - Non-blocking serialized async queueing (`scheduleCycle` + `flush`) for Node `server.ts`.
 * - Bounded synchronous batch execution (`runCycle`) for Vercel serverless `/api/memory-sync`.
 * - Bounded retries, dead-letter isolation, and zero partial revision bumps on failure.
 */

import { isValidIsoTimestamp, type ConsolidationResult } from './contracts.js';
import { processExtractionEvent } from './extractorWorker.js';
import {
  UnderstandingProfileManager,
  type ProfileUpdateResult,
} from './profileManager.js';
import type { UnderstandingRepository } from './repository.js';
import { globalPueTelemetry } from './telemetry.js';
import {
  MemoryEventAdapter,
  type MemoryEvidenceProvider,
  type V2CompletedMemoryEvent,
} from './v2Adapters.js';
import type { BackgroundLlmCaller, WorkerRuntimeOptions } from '../memory/workers.js';
import type { MemoryStoreSnapshot } from '../memory/store.js';

export interface PueCoordinatorCycleInput {
  userId: string;
  events?: readonly V2CompletedMemoryEvent[];
  v2Snapshot?: MemoryStoreSnapshot;
  sessionIds?: ReadonlySet<string>;
  streamKey?: string;
  nowIso?: string;
  maxEventsPerCycle?: number;
  maxProposalsPerCycle?: number;
  forceConsolidation?: boolean;
  skipLlmConsolidation?: boolean;
  llmCaller?: BackgroundLlmCaller;
}

export interface PueCoordinatorCycleReport {
  userId: string;
  dispatchedEventIds: string[];
  skippedDuplicateEventIds: string[];
  createdProposalIds: string[];
  appliedUpdates: ProfileUpdateResult[];
  consolidationResult: ConsolidationResult | null;
  deadLetterProposalIds: string[];
  errors: string[];
  profileRevisionAfter: number;
}

export interface PueBackgroundCoordinatorOptions extends WorkerRuntimeOptions {
  repository: UnderstandingRepository;
  evidenceProvider: MemoryEvidenceProvider;
  profileManager?: UnderstandingProfileManager;
  eventAdapter?: MemoryEventAdapter;
  consolidationIntervalCycles?: number;
  maxEventsPerCycle?: number;
  maxProposalsPerCycle?: number;
  maxRetries?: number;
}

export class PueBackgroundCoordinator {
  public readonly repository: UnderstandingRepository;
  public readonly profileManager: UnderstandingProfileManager;
  public readonly eventAdapter: MemoryEventAdapter;
  private readonly baseWorkerOptions: WorkerRuntimeOptions;
  private readonly consolidationIntervalCycles: number;
  private readonly defaultMaxEventsPerCycle: number;
  private readonly defaultMaxProposalsPerCycle: number;
  private readonly maxRetries: number;
  private cycleQueue: Promise<unknown> = Promise.resolve();
  private cycleCountByUser = new Map<string, number>();

  constructor(options: PueBackgroundCoordinatorOptions) {
    this.repository = options.repository;
    this.baseWorkerOptions = {
      ...(options.llmCaller ? { llmCaller: options.llmCaller } : {}),
      ...(options.router ? { router: options.router } : {}),
      ...(options.tiers ? { tiers: options.tiers } : {}),
      ...(options.nowIso ? { nowIso: options.nowIso } : {}),
    };
    this.maxRetries = Math.max(1, options.maxRetries ?? 2);
    this.consolidationIntervalCycles = Math.max(1, options.consolidationIntervalCycles ?? 4);
    this.defaultMaxEventsPerCycle = Math.max(1, options.maxEventsPerCycle ?? 6);
    this.defaultMaxProposalsPerCycle = Math.max(1, options.maxProposalsPerCycle ?? 12);

    this.profileManager =
      options.profileManager ??
      new UnderstandingProfileManager({
        repository: options.repository,
        evidenceProvider: options.evidenceProvider,
        maxRetries: this.maxRetries,
        ...this.baseWorkerOptions,
      });

    this.eventAdapter =
      options.eventAdapter ??
      new MemoryEventAdapter({
        repository: options.repository,
      });
  }

  private pendingQueueCount = 0;

  /**
   * Non-blocking serialized execution for long-lived Node runtime (`server.ts`).
   */
  public scheduleCycle(input: PueCoordinatorCycleInput): Promise<PueCoordinatorCycleReport> {
    this.pendingQueueCount += 1;
    globalPueTelemetry.setQueueDepth(this.pendingQueueCount);
    const job = this.cycleQueue
      .catch(() => undefined)
      .then(() => this.runCycle(input))
      .finally(() => {
        this.pendingQueueCount = Math.max(0, this.pendingQueueCount - 1);
        globalPueTelemetry.setQueueDepth(this.pendingQueueCount);
      });
    this.cycleQueue = job.catch(() => undefined);
    return job;
  }

  public async flush(): Promise<void> {
    await this.cycleQueue.catch(() => undefined);
  }

  /**
   * Bounded synchronous execution for Vercel serverless (`waitUntil` / `/api/memory-sync`).
   */
  public async runCycle(input: PueCoordinatorCycleInput): Promise<PueCoordinatorCycleReport> {
    const cycleStartedAt = Date.now();
    const cleanUserId = typeof input.userId === 'string' ? input.userId.trim() : '';
    if (!cleanUserId) {
      globalPueTelemetry.recordPrivacyViolation('PueBackgroundCoordinator.runCycle: missing userId');
      throw new Error('PueBackgroundCoordinator.runCycle requires a non-empty userId.');
    }

    const nowIso =
      input.nowIso && isValidIsoTimestamp(input.nowIso)
        ? input.nowIso
        : this.baseWorkerOptions.nowIso ?? new Date().toISOString();
    const streamKey = input.streamKey ?? 'default';
    const maxEvents = Math.max(1, input.maxEventsPerCycle ?? this.defaultMaxEventsPerCycle);
    const maxProposals = Math.max(
      1,
      input.maxProposalsPerCycle ?? this.defaultMaxProposalsPerCycle,
    );
    const runtimeOptions: WorkerRuntimeOptions = {
      ...this.baseWorkerOptions,
      ...(input.llmCaller ? { llmCaller: input.llmCaller } : {}),
      nowIso,
    };

    const report: PueCoordinatorCycleReport = {
      userId: cleanUserId,
      dispatchedEventIds: [],
      skippedDuplicateEventIds: [],
      createdProposalIds: [],
      appliedUpdates: [],
      consolidationResult: null,
      deadLetterProposalIds: [],
      errors: [],
      profileRevisionAfter: await this.repository.getProfileRevision(cleanUserId),
    };

    // 1. Collect explicit events or unread v2 snapshot events up to bounded batch limit
    let eventsToProcess: V2CompletedMemoryEvent[] = [];
    if (input.events && input.events.length > 0) {
      eventsToProcess = [...input.events].slice(0, maxEvents);
    } else if (input.v2Snapshot) {
      const pending = await this.eventAdapter.collectPendingEventsFromSnapshot(
        cleanUserId,
        input.v2Snapshot,
        {
          sessionIds: input.sessionIds,
          streamKey,
        },
      );
      for (const norm of pending.slice(0, maxEvents)) {
        if (norm.recordKind === 'experience' && input.v2Snapshot.experiences[norm.eventId]) {
          eventsToProcess.push({
            type: 'experience_recorded',
            userId: cleanUserId,
            experience: input.v2Snapshot.experiences[norm.eventId],
            occurredAt: norm.occurredAt,
            recordedAt: norm.recordedAt,
          });
        } else if (norm.recordKind === 'memory' && input.v2Snapshot.memories[norm.eventId]) {
          eventsToProcess.push({
            type: 'memory_recorded',
            userId: cleanUserId,
            memory: input.v2Snapshot.memories[norm.eventId],
            occurredAt: norm.occurredAt,
            recordedAt: norm.recordedAt,
          });
        }
      }
    }

    // 2. Dispatch & Extract candidate proposals idempotently
    if (eventsToProcess.length > 0) {
      try {
        const ingestion = await this.eventAdapter.dispatchCompletedEvents(
          cleanUserId,
          eventsToProcess,
          async (normalizedEvent) => {
            try {
              const extraction = await processExtractionEvent(normalizedEvent, {
                ...runtimeOptions,
                repository: this.repository,
              });
              for (const prop of extraction.proposals) {
                report.createdProposalIds.push(prop.id);
              }
            } catch (err) {
              report.errors.push(
                `Extraction failed for ${normalizedEvent.eventId}: ${err instanceof Error ? err.message : String(err)}`,
              );
              throw err;
            }
          },
          { streamKey, nowIso },
        );
        report.dispatchedEventIds.push(...ingestion.dispatched.map((e) => e.eventId));
        report.skippedDuplicateEventIds.push(...ingestion.skippedDuplicates);
      } catch (err) {
        if (report.errors.length === 0) {
          report.errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }

    // 3. Evaluate & Apply pending proposals up to maxProposalsPerCycle
    const pendingProposals = (
      await this.repository.listProposals(cleanUserId, { status: 'pending' })
    ).slice(0, maxProposals);

    for (const proposal of pendingProposals) {
      if (proposal.retryCount >= this.maxRetries) {
        await this.repository.markProposalStatus(cleanUserId, proposal.id, 'dead_letter', {
          failureReason:
            proposal.failureReason ?? 'Exceeded maximum retry budget during background sync.',
          nowIso,
        });
        continue;
      }

      try {
        const updateRes = await this.profileManager.evaluateAndApply(cleanUserId, proposal.id, {
          nowIso,
          ...(input.llmCaller ? { llmCaller: input.llmCaller } : {}),
        });
        report.appliedUpdates.push(updateRes);
      } catch (err) {
        report.errors.push(
          `Evaluation/apply failed for ${proposal.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 4. Periodic or forced Pattern Consolidation + Stale-Context Expiration
    const nextCycleCount = (this.cycleCountByUser.get(cleanUserId) ?? 0) + 1;
    this.cycleCountByUser.set(cleanUserId, nextCycleCount);

    const shouldConsolidate =
      Boolean(input.forceConsolidation) ||
      nextCycleCount % this.consolidationIntervalCycles === 0;

    if (shouldConsolidate) {
      const consStartedAt = Date.now();
      try {
        report.consolidationResult = await this.profileManager.consolidate(cleanUserId, {
          nowIso,
          skipLlmConsolidation: input.skipLlmConsolidation,
          ...(input.llmCaller ? { llmCaller: input.llmCaller } : {}),
        });
        globalPueTelemetry.recordLatency('consolidation', Date.now() - consStartedAt, 'consolidate');
      } catch (err) {
        globalPueTelemetry.recordProfileUpdateFailure('consolidation_failed');
        report.errors.push(
          `Consolidation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      try {
        await this.profileManager.expireStaleContext(cleanUserId, { nowIso });
      } catch (err) {
        globalPueTelemetry.recordProfileUpdateFailure('stale_expiration_failed');
        report.errors.push(
          `Stale-context expiration failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const deadLetters = await this.repository.listDeadLetterProposals(cleanUserId);
    report.deadLetterProposalIds = deadLetters.map((p) => p.id);
    report.profileRevisionAfter = await this.repository.getProfileRevision(cleanUserId);
    globalPueTelemetry.recordLatency('jobTotal', Date.now() - cycleStartedAt, 'pue_runCycle');

    return report;
  }
}
