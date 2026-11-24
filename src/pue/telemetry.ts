/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 6 (P3.6): Privacy Isolation Guard & Server-Side Observability Collector.
 *
 * Implements Spec Section 15 metrics and ring-buffer structured events with
 * strict zero-UI-telemetry isolation (server/internal diagnostics only).
 * Browser-safe and NodeNext ESM compatible.
 */

export type PueTelemetryEventKind =
  | 'queue_depth'
  | 'job_latency'
  | 'retry'
  | 'dead_letter'
  | 'validation_failure'
  | 'evidence_retrieval'
  | 'context_retrieval'
  | 'context_size'
  | 'unsupported_inference'
  | 'profile_update_failure'
  | 'correction'
  | 'rejection'
  | 'deletion'
  | 'privacy_violation'
  | 'llm_usage';

export interface PueTelemetryEvent {
  kind: PueTelemetryEventKind;
  timestamp: string;
  operation?: string;
  durationMs?: number;
  value?: number;
  detail?: string;
}

export interface PueLatencyStats {
  count: number;
  totalMs: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
}

export interface PueTelemetrySnapshot {
  queueDepth: number;
  latencies: {
    extraction: PueLatencyStats;
    evaluation: PueLatencyStats;
    consolidation: PueLatencyStats;
    evidenceRetrieval: PueLatencyStats;
    contextRetrieval: PueLatencyStats;
    jobTotal: PueLatencyStats;
  };
  counts: {
    jobsCompleted: number;
    retries: number;
    deadLetters: number;
    validationAttempts: number;
    validationFailures: number;
    evaluatedAssertions: number;
    unsupportedInferences: number;
    profileUpdatesCommitted: number;
    profileUpdateFailures: number;
    corrections: number;
    rejections: number;
    deletions: number;
    privacyViolations: number;
    llmCalls: number;
    llmEstimatedTokens: number;
  };
  rates: {
    schemaValidationFailureRate: number;
    unsupportedInferenceRate: number;
    correctionRate: number;
    rejectionRate: number;
  };
  contextSizes: {
    count: number;
    lastTokens: number;
    avgTokens: number;
    maxTokens: number;
  };
  recentEvents: PueTelemetryEvent[];
}

export type PueLatencyBucket =
  | 'extraction'
  | 'evaluation'
  | 'consolidation'
  | 'evidenceRetrieval'
  | 'contextRetrieval'
  | 'jobTotal';

const DEFAULT_MAX_EVENTS = 200;
const DEFAULT_MAX_LATENCY_SAMPLES = 250;

function computeLatencyStats(samples: readonly number[]): PueLatencyStats {
  if (samples.length === 0) {
    return { count: 0, totalMs: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = sorted.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    count: sorted.length,
    totalMs: Math.round(totalMs * 100) / 100,
    avgMs: Math.round((totalMs / sorted.length) * 100) / 100,
    p95Ms: Math.round(sorted[p95Idx] * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

export class PueTelemetryCollector {
  private readonly maxEvents: number;
  private readonly maxLatencySamples: number;
  private queueDepth = 0;
  private events: PueTelemetryEvent[] = [];

  private latencyBuckets: Record<PueLatencyBucket, number[]> = {
    extraction: [],
    evaluation: [],
    consolidation: [],
    evidenceRetrieval: [],
    contextRetrieval: [],
    jobTotal: [],
  };

  private contextTokens: number[] = [];

  private counts = {
    jobsCompleted: 0,
    retries: 0,
    deadLetters: 0,
    validationAttempts: 0,
    validationFailures: 0,
    evaluatedAssertions: 0,
    unsupportedInferences: 0,
    profileUpdatesCommitted: 0,
    profileUpdateFailures: 0,
    corrections: 0,
    rejections: 0,
    deletions: 0,
    privacyViolations: 0,
    llmCalls: 0,
    llmEstimatedTokens: 0,
  };

  constructor(options: { maxEvents?: number; maxLatencySamples?: number } = {}) {
    this.maxEvents = Math.max(10, options.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.maxLatencySamples = Math.max(10, options.maxLatencySamples ?? DEFAULT_MAX_LATENCY_SAMPLES);
  }

  private pushEvent(event: PueTelemetryEvent): void {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  private pushSample(arr: number[], value: number): void {
    const clean = Number.isFinite(value) ? Math.max(0, value) : 0;
    arr.push(clean);
    if (arr.length > this.maxLatencySamples) {
      arr.splice(0, arr.length - this.maxLatencySamples);
    }
  }

  public setQueueDepth(depth: number): void {
    this.queueDepth = Math.max(0, Math.trunc(depth));
    this.pushEvent({
      kind: 'queue_depth',
      timestamp: new Date().toISOString(),
      value: this.queueDepth,
    });
  }

  public incrementQueueDepth(delta = 1): void {
    this.setQueueDepth(this.queueDepth + delta);
  }

  public recordLatency(bucket: PueLatencyBucket, durationMs: number, operation?: string): void {
    const cleanMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
    this.pushSample(this.latencyBuckets[bucket], cleanMs);
    if (bucket === 'jobTotal') {
      this.counts.jobsCompleted += 1;
    }
    this.pushEvent({
      kind:
        bucket === 'evidenceRetrieval'
          ? 'evidence_retrieval'
          : bucket === 'contextRetrieval'
            ? 'context_retrieval'
            : 'job_latency',
      timestamp: new Date().toISOString(),
      operation: operation ?? bucket,
      durationMs: Math.round(cleanMs * 100) / 100,
    });
  }

  public recordValidationAttempt(failures = 0, detail?: string): void {
    this.counts.validationAttempts += 1;
    if (failures > 0) {
      this.counts.validationFailures += failures;
      this.pushEvent({
        kind: 'validation_failure',
        timestamp: new Date().toISOString(),
        value: failures,
        ...(detail ? { detail } : {}),
      });
    }
  }

  public recordEvaluationOutcome(options: {
    outcome: string;
    unsupported?: boolean;
    operation?: string;
  }): void {
    this.counts.evaluatedAssertions += 1;
    if (options.unsupported) {
      this.counts.unsupportedInferences += 1;
      this.pushEvent({
        kind: 'unsupported_inference',
        timestamp: new Date().toISOString(),
        operation: options.operation ?? options.outcome,
      });
    }
  }

  public recordRetry(detail?: string): void {
    this.counts.retries += 1;
    this.pushEvent({
      kind: 'retry',
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    });
  }

  public recordDeadLetter(count = 1, detail?: string): void {
    const clean = Math.max(0, Math.trunc(count));
    if (clean === 0) return;
    this.counts.deadLetters += clean;
    this.pushEvent({
      kind: 'dead_letter',
      timestamp: new Date().toISOString(),
      value: clean,
      ...(detail ? { detail } : {}),
    });
  }

  public recordProfileCommit(committedCount = 1): void {
    this.counts.profileUpdatesCommitted += Math.max(0, Math.trunc(committedCount));
  }

  public recordProfileUpdateFailure(detail?: string): void {
    this.counts.profileUpdateFailures += 1;
    this.pushEvent({
      kind: 'profile_update_failure',
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    });
  }

  public recordContextSize(tokens: number): void {
    const clean = Math.max(0, Math.trunc(tokens));
    this.pushSample(this.contextTokens, clean);
    this.pushEvent({
      kind: 'context_size',
      timestamp: new Date().toISOString(),
      value: clean,
    });
  }

  public recordCorrection(correctionType: string): void {
    this.counts.corrections += 1;
    if (correctionType === 'reject') {
      this.counts.rejections += 1;
      this.pushEvent({
        kind: 'rejection',
        timestamp: new Date().toISOString(),
        operation: correctionType,
      });
    } else if (correctionType === 'delete' || correctionType === 'delete_profile') {
      this.counts.deletions += 1;
      this.pushEvent({
        kind: 'deletion',
        timestamp: new Date().toISOString(),
        operation: correctionType,
      });
    } else {
      this.pushEvent({
        kind: 'correction',
        timestamp: new Date().toISOString(),
        operation: correctionType,
      });
    }
  }

  public recordPrivacyViolation(detail: string): void {
    this.counts.privacyViolations += 1;
    this.pushEvent({
      kind: 'privacy_violation',
      timestamp: new Date().toISOString(),
      detail,
    });
  }

  public recordLlmUsage(estimatedTokens: number, operation?: string): void {
    this.counts.llmCalls += 1;
    const clean = Math.max(0, Math.trunc(estimatedTokens));
    this.counts.llmEstimatedTokens += clean;
    this.pushEvent({
      kind: 'llm_usage',
      timestamp: new Date().toISOString(),
      value: clean,
      ...(operation ? { operation } : {}),
    });
  }

  public getMetricsSnapshot(): PueTelemetrySnapshot {
    const tokenCount = this.contextTokens.length;
    const totalTokens = this.contextTokens.reduce((a, b) => a + b, 0);
    const maxTokens = tokenCount > 0 ? Math.max(...this.contextTokens) : 0;
    const lastTokens = tokenCount > 0 ? this.contextTokens[tokenCount - 1] : 0;

    return {
      queueDepth: this.queueDepth,
      latencies: {
        extraction: computeLatencyStats(this.latencyBuckets.extraction),
        evaluation: computeLatencyStats(this.latencyBuckets.evaluation),
        consolidation: computeLatencyStats(this.latencyBuckets.consolidation),
        evidenceRetrieval: computeLatencyStats(this.latencyBuckets.evidenceRetrieval),
        contextRetrieval: computeLatencyStats(this.latencyBuckets.contextRetrieval),
        jobTotal: computeLatencyStats(this.latencyBuckets.jobTotal),
      },
      counts: { ...this.counts },
      rates: {
        schemaValidationFailureRate: safeRate(
          this.counts.validationFailures,
          this.counts.validationAttempts + this.counts.validationFailures,
        ),
        unsupportedInferenceRate: safeRate(
          this.counts.unsupportedInferences,
          this.counts.evaluatedAssertions,
        ),
        correctionRate: safeRate(
          this.counts.corrections,
          Math.max(1, this.counts.profileUpdatesCommitted + this.counts.corrections),
        ),
        rejectionRate: safeRate(
          this.counts.rejections,
          Math.max(1, this.counts.profileUpdatesCommitted + this.counts.corrections),
        ),
      },
      contextSizes: {
        count: tokenCount,
        lastTokens,
        avgTokens: tokenCount > 0 ? Math.round((totalTokens / tokenCount) * 100) / 100 : 0,
        maxTokens,
      },
      recentEvents: [...this.events],
    };
  }

  public getRecentEvents(limit = 50): PueTelemetryEvent[] {
    const safeLimit = Math.max(1, Math.min(this.maxEvents, Math.trunc(limit)));
    return this.events.slice(-safeLimit);
  }

  public reset(): void {
    this.queueDepth = 0;
    this.events = [];
    this.contextTokens = [];
    this.latencyBuckets = {
      extraction: [],
      evaluation: [],
      consolidation: [],
      evidenceRetrieval: [],
      contextRetrieval: [],
      jobTotal: [],
    };
    this.counts = {
      jobsCompleted: 0,
      retries: 0,
      deadLetters: 0,
      validationAttempts: 0,
      validationFailures: 0,
      evaluatedAssertions: 0,
      unsupportedInferences: 0,
      profileUpdatesCommitted: 0,
      profileUpdateFailures: 0,
      corrections: 0,
      rejections: 0,
      deletions: 0,
      privacyViolations: 0,
      llmCalls: 0,
      llmEstimatedTokens: 0,
    };
  }
}

export const globalPueTelemetry = new PueTelemetryCollector();
