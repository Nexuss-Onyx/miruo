/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 3 (P3.3): Evidence Evaluation Worker.
 *
 * Compares candidate proposals against read-only Phase 2 (v2) historical evidence
 * and existing v3 assertions using `system-prompts/pue/PUE_EVIDENCE_EVALUATOR.md`.
 * Strictly rejects any hallucinated memoryId or unknown targetAssertionId outside
 * the supplied inputs, and never commits profile records directly.
 */

import {
  validateEvidenceEvaluationResult,
  validateExtractionCandidate,
  type EvidenceEvaluationInput,
  type EvidenceEvaluationResult,
} from './contracts.js';
import { loadPuePrompt } from './prompts.js';
import { globalPueTelemetry } from './telemetry.js';
import {
  invokeBackgroundStructuredWorker,
  type WorkerRuntimeOptions,
} from '../memory/workers.js';

export class EvidenceEvaluationWorkerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceEvaluationWorkerError';
  }
}

export type EvidenceEvaluationWorkerOptions = WorkerRuntimeOptions;

/**
 * Evaluates a candidate understanding signal against supplied historical v2 evidence
 * and existing v3 assertions. Rejects hallucinated memory IDs or invented target IDs.
 */
export async function runEvidenceEvaluationWorker(
  input: EvidenceEvaluationInput,
  options: EvidenceEvaluationWorkerOptions = {},
): Promise<EvidenceEvaluationResult> {
  const candidateCheck = validateExtractionCandidate(input?.candidate);
  if (!candidateCheck.valid || !candidateCheck.sanitized) {
    throw new EvidenceEvaluationWorkerError(
      `Invalid candidate passed to EvidenceEvaluationWorker: ${candidateCheck.errors.join('; ')}`,
    );
  }
  const candidate = candidateCheck.sanitized;

  const historicalEvidence = Array.isArray(input.historicalEvidence)
    ? input.historicalEvidence
    : [];
  const existingAssertions = Array.isArray(input.existingAssertions)
    ? input.existingAssertions
    : [];

  const historicalIdSet = new Set(
    historicalEvidence
      .map((item) => (typeof item.memoryId === 'string' ? item.memoryId.trim() : ''))
      .filter(Boolean),
  );
  const allowedMemoryIds = new Set<string>([
    ...historicalIdSet,
    ...candidate.sourceMemoryIds,
  ]);

  const userPrompt = JSON.stringify({
    candidate,
    historicalEvidence: historicalEvidence.map((item) => ({
      memoryId: item.memoryId,
      content: item.content,
      ...(item.occurredAt ? { occurredAt: item.occurredAt } : {}),
    })),
    existingAssertions: existingAssertions.map((assertion) => ({
      id: assertion.id,
      dimension: assertion.dimension,
      subjectType: assertion.subjectType,
      ...(assertion.subjectId ? { subjectId: assertion.subjectId } : {}),
      key: assertion.key,
      statement: assertion.statement,
      ...(assertion.contextScope ? { contextScope: assertion.contextScope } : {}),
      epistemicType: assertion.epistemicType,
      status: assertion.status,
      confidence: assertion.confidence,
      evidenceIds: assertion.evidenceIds,
    })),
  });

  const startedAt = Date.now();
  const raw = await invokeBackgroundStructuredWorker(
    {
      worker: 'pue_evidence_evaluator',
      systemInstruction: loadPuePrompt('evidence_evaluator'),
      userPrompt,
    },
    options,
  );
  globalPueTelemetry.recordLlmUsage(
    Math.ceil((userPrompt.length + JSON.stringify(raw ?? {}).length) / 4),
    'pue_evidence_evaluator',
  );

  const validation = validateEvidenceEvaluationResult(raw, allowedMemoryIds);
  if (!validation.valid || !validation.sanitized) {
    globalPueTelemetry.recordValidationAttempt(1, 'evaluator_schema_invalid');
    throw new EvidenceEvaluationWorkerError(
      `Invalid evidence evaluation output: ${validation.errors.join('; ')}`,
    );
  }

  const result = validation.sanitized;

  // Contradicting memory IDs should reference supplied historical evidence (or supplied memory IDs)
  // rather than inventing nonexistent records (already enforced by allowedMemoryIds above).
  // Also enforce that targetAssertionId, if supplied, references a real supplied assertion.
  if (result.targetAssertionId) {
    const existingIds = new Set(existingAssertions.map((a) => a.id));
    if (!existingIds.has(result.targetAssertionId)) {
      globalPueTelemetry.recordValidationAttempt(1, 'evaluator_hallucinated_target_assertion');
      throw new EvidenceEvaluationWorkerError(
        `Hallucinated targetAssertionId "${result.targetAssertionId}" not present in existingAssertions.`,
      );
    }
  }

  globalPueTelemetry.recordValidationAttempt(0);
  globalPueTelemetry.recordLatency('evaluation', Date.now() - startedAt, 'pue_evidence_evaluator');

  // Enforce anti-false-certainty: insufficient_evidence cannot request blind active creation/update
  if (
    result.outcome === 'insufficient_evidence' &&
    (result.recommendedAction === 'create' ||
      result.recommendedAction === 'update' ||
      result.recommendedAction === 'supersede')
  ) {
    globalPueTelemetry.recordEvaluationOutcome({
      outcome: result.outcome,
      unsupported: true,
      operation: 'evaluator_clamped_insufficient',
    });
    return {
      ...result,
      recommendedAction: 'retain_uncertain',
      confidence: result.confidence === 'high' ? 'medium' : result.confidence,
    };
  }

  globalPueTelemetry.recordEvaluationOutcome({
    outcome: result.outcome,
    unsupported: result.outcome === 'insufficient_evidence',
    operation: 'pue_evidence_evaluator',
  });

  return result;
}
