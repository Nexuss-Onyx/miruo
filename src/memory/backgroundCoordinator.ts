import {
  createDeterministicId,
  type AuditFinding,
  type ExperienceChannel,
  type ExperienceRecord,
  type MemoryRecord,
  type TemporalGranularity,
  type TemporalNode,
} from './contracts.js';
import {
  packInferenceContext,
  type ConversationTurnInput,
  type PackedInferenceContext,
} from './contextManager.js';
import { MemoryController } from './controller.js';
import { understandRetrievalQuery } from './retriever.js';
import {
  buildDeterministicTemporalKey,
  runConsolidationManagerWorker,
  runExperienceExtractorWorker,
  runIntegrityAuditorWorker,
  runKnowledgeSynthesizerWorker,
  runMemoryRetrieverPlannerWorker,
  runMetadataManagerWorker,
  runTaxonomyManagerWorker,
  type BackgroundLlmCaller,
  type WorkerRuntimeOptions,
} from './workers.js';
import type { TierModelConfig, TieredRateAwareRouter } from '../lib/rateRouter.js';

import type { UnderstandingContext } from '../pue/contracts.js';
import type { ListenMemoryTransportSnapshot } from '../listen/contextAdapter.js';

export interface CoordinatorTurnInput {
  id?: string;
  role: 'user' | 'assistant' | 'event';
  content: string;
  occurredAt?: string;
  channel?: ExperienceChannel;
  attachmentMeta?: {
    name: string;
    mimeType: string;
  };
}

export interface PrepareTurnContextInput {
  sessionId: string;
  channelMode: 'chat' | 'live';
  baseSystemInstruction: string;
  recentTurns: readonly ConversationTurnInput[];
  queryText?: string;
  deepRecall?: boolean;
  personalUnderstandingContext?: UnderstandingContext;
  personalUnderstandingGuidance?: string;
  maxPersonalUnderstandingTokens?: number;
  listenSnapshot?: ListenMemoryTransportSnapshot | null;
  pinnedListenSessionId?: string | null;
  maxListenTokens?: number;
  clientTimeZone?: string;
  nowIso?: string;
}

export interface PostTurnCycleInput {
  sessionId: string;
  turns: readonly CoordinatorTurnInput[];
  nowIso?: string;
  forceConsolidation?: boolean;
  forceSynthesis?: boolean;
  forceAudit?: boolean;
  skipLlmExtraction?: boolean;
}

export interface BackgroundCycleReport {
  sessionId: string;
  appendedExperienceIds: string[];
  committedMemoryIds: string[];
  supersededMemoryIds: string[];
  resolvedLoopIds: string[];
  upsertedTemporalNodeIds: string[];
  coreMemoryUpdated: boolean;
  auditFindings: AuditFinding[];
  repairedMemoryIds: string[];
  expiredMemoryIds: string[];
  errors: string[];
}

export interface BackgroundCoordinatorOptions {
  llmCaller?: BackgroundLlmCaller;
  router?: TieredRateAwareRouter;
  tiers?: readonly TierModelConfig[];
  consolidationIntervalTurns?: number;
  synthesisIntervalTurns?: number;
  auditIntervalTurns?: number;
  enableQueryPlannerOnAmbiguity?: boolean;
  useLlmSemanticAudit?: boolean;
}

/**
 * Coordinates the 7 background memory workers asynchronously (Node server) or
 * per-turn synchronously (Vercel serverless), ensuring every state mutation flows
 * strictly through the transactional single-writer MemoryController.
 */
export class BackgroundMemoryCoordinator {
  public readonly controller: MemoryController;
  private readonly options: BackgroundCoordinatorOptions;
  private cycleQueue: Promise<unknown> = Promise.resolve();
  private processedTurnCount = 0;

  constructor(
    controller: MemoryController,
    options: BackgroundCoordinatorOptions = {},
  ) {
    this.controller = controller;
    this.options = options;
  }

  public getProcessedTurnCount(): number {
    return this.processedTurnCount;
  }

  private getWorkerRuntime(nowIso: string): WorkerRuntimeOptions {
    return {
      ...(this.options.llmCaller ? { llmCaller: this.options.llmCaller } : {}),
      ...(this.options.router ? { router: this.options.router } : {}),
      ...(this.options.tiers ? { tiers: this.options.tiers } : {}),
      nowIso,
    };
  }

  /**
   * Lightweight pre-turn context preparation:
   * - Updates Component C Session Working Memory immediately
   * - Optionally runs Worker 6 (Memory Retriever Planner) on ambiguous queries
   * - Packs L3/L4 context cleanly via Phase 4 ContextManager and touches access metrics
   */
  public async prepareTurnContext(
    input: PrepareTurnContextInput,
  ): Promise<PackedInferenceContext> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const snapshotBefore = this.controller.getSnapshot();
    const queryText =
      input.queryText ??
      [...input.recentTurns].reverse().find((t) => t.role === 'user')?.content ??
      '';

    const knownEntities = Array.from(
      new Set(Object.values(snapshotBefore.memories).flatMap((m) => m.metadata.entities)),
    );

    const heuristicQuery = understandRetrievalQuery(queryText, {
      sessionId: input.sessionId,
      knownEntities,
      now: nowIso,
    });

    const isAmbiguous =
      heuristicQuery.profile === 'general' &&
      (!heuristicQuery.targetEntities || heuristicQuery.targetEntities.length === 0) &&
      queryText.trim().length >= 16;

    const retrievalQuery =
      this.options.enableQueryPlannerOnAmbiguity && isAmbiguous
        ? await runMemoryRetrieverPlannerWorker(
            {
              rawText: queryText,
              sessionId: input.sessionId,
              knownEntities,
              sessionMemory: snapshotBefore.sessions[input.sessionId] ?? null,
              nowIso,
            },
            this.getWorkerRuntime(nowIso),
          )
        : heuristicQuery;

    // Fast pre-turn Component C update (non-LLM, deterministic)
    const existingSession = snapshotBefore.sessions[input.sessionId];
    this.controller.updateSessionMemory(
      input.sessionId,
      {
        ...(retrievalQuery.targetTopics?.length
          ? { topic: retrievalQuery.targetTopics.slice(0, 3).join(', ') }
          : {}),
        ...(retrievalQuery.targetEntities?.length
          ? {
              activeEntities: Array.from(
                new Set([
                  ...(existingSession?.activeEntities ?? []),
                  ...retrievalQuery.targetEntities,
                ]),
              ),
            }
          : {}),
        currentState: input.channelMode === 'live' ? 'live_voice' : 'chat',
      },
      nowIso,
    );

    const packed = packInferenceContext(this.controller.getSnapshot(), {
      sessionId: input.sessionId,
      channelMode: input.channelMode,
      baseSystemInstruction: input.baseSystemInstruction,
      recentTurns: input.recentTurns,
      queryText,
      retrievalQuery,
      deepRecall: input.deepRecall,
      ...(input.personalUnderstandingContext
        ? { personalUnderstandingContext: input.personalUnderstandingContext }
        : {}),
      ...(input.personalUnderstandingGuidance
        ? { personalUnderstandingGuidance: input.personalUnderstandingGuidance }
        : {}),
      ...(typeof input.maxPersonalUnderstandingTokens === 'number'
        ? { maxPersonalUnderstandingTokens: input.maxPersonalUnderstandingTokens }
        : {}),
      ...(input.listenSnapshot ? { listenSnapshot: input.listenSnapshot } : {}),
      ...(input.pinnedListenSessionId !== undefined
        ? { pinnedListenSessionId: input.pinnedListenSessionId }
        : {}),
      ...(typeof input.maxListenTokens === 'number'
        ? { maxListenTokens: input.maxListenTokens }
        : {}),
      ...(input.clientTimeZone ? { clientTimeZone: input.clientTimeZone } : {}),
      nowIso,
    });

    if (packed.retrievalTrace.selectedIds.length > 0) {
      this.controller.recordMemoryAccess(packed.retrievalTrace.selectedIds, nowIso);
    }

    return packed;
  }

  /**
   * Non-blocking background scheduling for Node `server.ts`.
   * Serializes writes onto an internal queue so concurrent turns never conflict,
   * while returning immediately to keep foreground Chat/Live latency unaffected.
   */
  public schedulePostTurnCycle(input: PostTurnCycleInput): Promise<BackgroundCycleReport> {
    const job = this.cycleQueue
      .catch(() => undefined)
      .then(() => this.runPostTurnCycle(input));
    this.cycleQueue = job.catch(() => undefined);
    return job;
  }

  public async flush(): Promise<void> {
    await this.cycleQueue.catch(() => undefined);
  }

  /**
   * Runs a full post-turn background cognitive cycle (suitable for Vercel
   * serverless `waitUntil` / batch sync or queued Node execution).
   */
  public async runPostTurnCycle(
    input: PostTurnCycleInput,
  ): Promise<BackgroundCycleReport> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const runtime = this.getWorkerRuntime(nowIso);
    const report: BackgroundCycleReport = {
      sessionId: input.sessionId,
      appendedExperienceIds: [],
      committedMemoryIds: [],
      supersededMemoryIds: [],
      resolvedLoopIds: [],
      upsertedTemporalNodeIds: [],
      coreMemoryUpdated: false,
      auditFindings: [],
      repairedMemoryIds: [],
      expiredMemoryIds: [],
      errors: [],
    };

    // Step 1: Persist authoritative L0 ExperienceRecords idempotently
    const newExperiences: ExperienceRecord[] = [];
    for (const turn of input.turns) {
      const text = typeof turn.content === 'string' ? turn.content.trim() : '';
      if (!text && !turn.attachmentMeta) continue;
      if (turn.role !== 'user' && turn.role !== 'assistant' && turn.role !== 'event') continue;
      const occurredAt = turn.occurredAt ?? nowIso;
      const deterministicId = turn.id
        ? createDeterministicId('message', `${input.sessionId}:${turn.id}:${turn.role}`)
        : undefined;

      try {
        const exp = this.controller.appendExperience({
          ...(deterministicId ? { id: deterministicId } : {}),
          sessionId: input.sessionId,
          channel: turn.channel ?? 'chat',
          role: turn.role,
          content: text || `[Attachment: ${turn.attachmentMeta?.name ?? 'file'}]`,
          occurredAt,
          ...(turn.attachmentMeta ? { attachmentMeta: turn.attachmentMeta } : {}),
        });
        newExperiences.push(exp);
        report.appendedExperienceIds.push(exp.id);
      } catch (err) {
        report.errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (newExperiences.length === 0) {
      return report;
    }

    this.processedTurnCount += 1;

    // Step 2: Workers 1 -> 2 -> 3 (Extract -> Taxonomy -> Metadata -> Controller Commit)
    if (!input.skipLlmExtraction) {
      try {
        const snap = this.controller.getSnapshot();
        const existingMemories = Object.values(snap.memories);
        const knownEntities = Array.from(
          new Set(existingMemories.flatMap((m) => m.metadata.entities)),
        );

        const extracted = await runExperienceExtractorWorker(
          {
            sessionId: input.sessionId,
            experiences: newExperiences,
            existingMemories,
            sessionMemory: snap.sessions[input.sessionId] ?? null,
            knownEntities,
          },
          runtime,
        );

        if (extracted.sessionUpdate) {
          this.controller.updateSessionMemory(
            input.sessionId,
            {
              ...extracted.sessionUpdate,
              shortTermRefs: newExperiences.map((e) => e.id),
            },
            nowIso,
          );
        }

        for (const loopId of extracted.resolvedLoopIds) {
          try {
            this.controller.resolveOpenLoop(loopId, 'resolved', nowIso);
            report.resolvedLoopIds.push(loopId);
          } catch (err) {
            report.errors.push(err instanceof Error ? err.message : String(err));
          }
        }

        if (extracted.candidates.length > 0) {
          const assignments = await runTaxonomyManagerWorker(
            { candidates: extracted.candidates, knownEntities },
            runtime,
          );
          const proposals = await runMetadataManagerWorker(
            {
              candidates: extracted.candidates,
              assignments,
              existingMemories: Object.values(this.controller.getSnapshot().memories),
            },
            runtime,
          );

          for (const proposal of proposals) {
            try {
              const committed = this.controller.commitMemoryProposal(proposal, nowIso);
              report.committedMemoryIds.push(committed.record.metadata.id);
              if (committed.supersededId) {
                report.supersededMemoryIds.push(committed.supersededId);
              }
            } catch (err) {
              report.errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        }
      } catch (err) {
        report.errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const snapBeforeMaintenance = this.controller.getSnapshot();
    const totalExperiences = Object.keys(snapBeforeMaintenance.experiences).length;
    const totalMemories = Object.keys(snapBeforeMaintenance.memories).length;

    // Step 3: Worker 4 — Consolidation Manager (Day -> Week -> Month -> Year)
    const consolidationEvery = this.options.consolidationIntervalTurns ?? 4;
    const hitPersistentConsolidationWindow =
      totalExperiences >= consolidationEvery &&
      totalExperiences % consolidationEvery < newExperiences.length;
    if (
      input.forceConsolidation ||
      this.processedTurnCount % consolidationEvery === 0 ||
      hitPersistentConsolidationWindow
    ) {
      try {
        const upserted = await this.reconcileTemporalHierarchy(
          newExperiences[newExperiences.length - 1].occurredAt,
          nowIso,
          runtime,
        );
        report.upsertedTemporalNodeIds.push(...upserted);
      } catch (err) {
        report.errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Step 4: Worker 5 — Knowledge Synthesizer (Insights + Core Memory refresh)
    const synthesisEvery = this.options.synthesisIntervalTurns ?? 6;
    const hitPersistentSynthesisWindow =
      totalMemories >= 2 &&
      (!snapBeforeMaintenance.coreMemory ||
        (totalExperiences >= synthesisEvery &&
          totalExperiences % synthesisEvery < newExperiences.length));
    if (
      input.forceSynthesis ||
      (totalMemories >= 2 &&
        (this.processedTurnCount % synthesisEvery === 0 || hitPersistentSynthesisWindow))
    ) {
      try {
        const synthesis = await runKnowledgeSynthesizerWorker(
          this.controller.getSnapshot(),
          runtime,
        );
        for (const insight of synthesis.insightProposals) {
          try {
            const committed = this.controller.commitMemoryProposal(insight, nowIso);
            report.committedMemoryIds.push(committed.record.metadata.id);
          } catch (err) {
            report.errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        const core = synthesis.coreMemoryProposal;
        if (
          core.profileSummary ||
          core.communicationPreferences.length > 0 ||
          core.activeProjects.length > 0 ||
          core.activeGoals.length > 0
        ) {
          this.controller.setCoreMemory(core, nowIso);
          report.coreMemoryUpdated = true;
        }
      } catch (err) {
        report.errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Step 5: Worker 7 — Integrity Auditor + Retention Cleanup
    const auditEvery = this.options.auditIntervalTurns ?? 8;
    const hitPersistentAuditWindow =
      totalExperiences >= auditEvery &&
      totalExperiences % auditEvery < newExperiences.length;
    if (
      input.forceAudit ||
      this.processedTurnCount % auditEvery === 0 ||
      hitPersistentAuditWindow
    ) {
      try {
        const retentionResult = this.controller.removeOrExpireByRetention(nowIso);
        report.expiredMemoryIds.push(...retentionResult.removedMemoryIds);

        const findings = await runIntegrityAuditorWorker(this.controller.getSnapshot(), {
          ...runtime,
          useLlmSemanticAudit: this.options.useLlmSemanticAudit,
        });
        report.auditFindings = findings;
        const repaired = this.applyAuditRepairs(findings, nowIso);
        report.repairedMemoryIds.push(...repaired);
      } catch (err) {
        report.errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    return report;
  }

  private async reconcileTemporalHierarchy(
    anchorIso: string,
    nowIso: string,
    runtime: WorkerRuntimeOptions,
  ): Promise<string[]> {
    const upsertedIds: string[] = [];
    const granularities: TemporalGranularity[] = ['day', 'week', 'month'];

    for (const granularity of granularities) {
      const snap = this.controller.getSnapshot();
      const window = buildDeterministicTemporalKey(granularity, anchorIso);

      const matchingExperiences = Object.values(snap.experiences).filter(
        (e) => e.occurredAt >= window.start_at && e.occurredAt <= window.end_at,
      );
      const matchingEpisodes = Object.values(snap.memories).filter(
        (m) =>
          m.metadata.status !== 'superseded' &&
          m.metadata.temporal.occurred_at >= window.start_at &&
          m.metadata.temporal.occurred_at <= window.end_at,
      );

      if (matchingExperiences.length === 0 && matchingEpisodes.length === 0) {
        continue;
      }

      const childGranularity: TemporalGranularity | null =
        granularity === 'week' ? 'day' : granularity === 'month' ? 'week' : null;
      const childNodes: TemporalNode[] = childGranularity
        ? Object.values(snap.temporalNodes).filter(
            (n) =>
              n.granularity === childGranularity &&
              n.end_at >= window.start_at &&
              n.start_at <= window.end_at,
          )
        : [];

      // Higher-level nodes only consolidate once child nodes exist (or if forceConsolidation)
      if (childGranularity && childNodes.length === 0) {
        continue;
      }

      const proposal = await runConsolidationManagerWorker(
        {
          granularity,
          start_at: window.start_at,
          end_at: window.end_at,
          childNodes,
          episodes: matchingEpisodes,
          experiences: matchingExperiences,
        },
        runtime,
      );

      const node = this.controller.upsertTemporalNode(proposal, nowIso);
      upsertedIds.push(node.id);
    }

    return upsertedIds;
  }

  private applyAuditRepairs(findings: readonly AuditFinding[], nowIso: string): string[] {
    const repaired: string[] = [];
    const snap = this.controller.getSnapshot();

    for (const finding of findings) {
      const targetId = finding.affectedIds[0];
      if (!targetId || !snap.memories[targetId]) continue;

      try {
        if (finding.suggestedAction === 'archive') {
          this.controller.resolveOpenLoop(targetId, 'archived', nowIso);
          repaired.push(targetId);
          continue;
        }

        if (finding.suggestedAction === 'resolve') {
          this.controller.resolveOpenLoop(targetId, 'resolved', nowIso);
          repaired.push(targetId);
          continue;
        }

        if (finding.suggestedAction === 'mark_contested') {
          const rec = this.controller.getSnapshot().memories[targetId];
          if (rec && rec.metadata.status === 'active') {
            this.controller.commitMemoryProposal(
              {
                id: rec.metadata.id,
                type: rec.metadata.type,
                category: rec.metadata.category,
                subcategory: rec.metadata.subcategory,
                entities: rec.metadata.entities,
                topics: rec.metadata.topics,
                occurredAt: rec.metadata.temporal.occurred_at,
                importance: rec.metadata.importance,
                confidence: Math.min(rec.metadata.confidence, 0.5),
                sensitivity: rec.metadata.sensitivity,
                status: 'contested',
                summary: rec.metadata.summary,
                content: rec.content,
                parentId: rec.metadata.parent_id,
                sourceRefs: rec.metadata.source_refs,
                relations: rec.metadata.relations,
                supersedes: rec.metadata.supersedes,
                retentionPolicy: rec.metadata.retention_policy,
                provenanceType: rec.metadata.provenance_type,
              },
              nowIso,
            );
            repaired.push(targetId);
          }
          continue;
        }

        if (
          finding.suggestedAction === 'supersede' &&
          finding.replacementId &&
          finding.replacementId !== targetId
        ) {
          const currentSnap = this.controller.getSnapshot();
          const replacement = currentSnap.memories[finding.replacementId];
          const oldRec = currentSnap.memories[targetId];
          if (replacement && oldRec && oldRec.metadata.status === 'active') {
            this.controller.commitMemoryProposal(
              {
                id: replacement.metadata.id,
                type: replacement.metadata.type,
                category: replacement.metadata.category,
                subcategory: replacement.metadata.subcategory,
                entities: replacement.metadata.entities,
                topics: replacement.metadata.topics,
                occurredAt: replacement.metadata.temporal.occurred_at,
                importance: replacement.metadata.importance,
                confidence: replacement.metadata.confidence,
                sensitivity: replacement.metadata.sensitivity,
                status: replacement.metadata.status,
                summary: replacement.metadata.summary,
                content: replacement.content,
                parentId: replacement.metadata.parent_id,
                sourceRefs: replacement.metadata.source_refs,
                relations: replacement.metadata.relations,
                supersedes: oldRec.metadata.id,
                retentionPolicy: replacement.metadata.retention_policy,
                provenanceType: replacement.metadata.provenance_type,
              },
              nowIso,
            );
            repaired.push(targetId);
          }
          continue;
        }

        if (finding.suggestedAction === 'repair_ref') {
          const currentSnap = this.controller.getSnapshot();
          const rec = currentSnap.memories[targetId];
          if (rec) {
            const validRefs = rec.metadata.source_refs.filter((r) => Boolean(currentSnap.experiences[r]));
            if (validRefs.length === 0) {
              this.controller.resolveOpenLoop(targetId, 'archived', nowIso);
              repaired.push(targetId);
            }
          }
        }
      } catch {
        // Non-fatal: continue repairing remaining audit findings
      }
    }

    return repaired;
  }
}

export type { MemoryRecord };
