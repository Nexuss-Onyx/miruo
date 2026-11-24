/**
 * MIRUO v3 — Personal Understanding Engine (PUE)
 * Phase 2 (P3.2): Personal Signal Extraction Worker.
 *
 * Reuses v2 `invokeBackgroundStructuredWorker` (`v1beta` + `globalChatRouter` +
 * 500-RPD Gemini Flash Lite priority failover).
 * Separates `explicit` statements from `inferred` candidates, validates untrusted
 * LLM JSON outputs, rejects clinical diagnoses and hallucinated memory references,
 * and persists normalized `UnderstandingProposal` records only (never committing
 * active profile assertions directly).
 */

import {
  PUE_PIPELINE_VERSION,
  createPueDeterministicId,
  createPueIdempotencyKey,
  isValidIsoTimestamp,
  stripPueInternalJargon,
  validateExtractionCandidate,
  type ExtractionCandidate,
  type ExtractionInput,
  type ExtractionResult,
  type UnderstandingProposal,
} from './contracts.js';
import { PUE_PROMPT_VERSIONS, loadPuePrompt } from './prompts.js';
import type { UnderstandingRepository } from './repository.js';
import { globalPueTelemetry } from './telemetry.js';
import type { NormalizedMemoryEvent } from './v2Adapters.js';
import {
  invokeBackgroundStructuredWorker,
  type WorkerRuntimeOptions,
} from '../memory/workers.js';

export interface PersonalSignalExtractionOptions extends WorkerRuntimeOptions {
  repository?: UnderstandingRepository;
  validSourceMemoryIds?: readonly string[];
  modelVersion?: string;
  promptVersion?: string;
  skipTrivialBanterHeuristic?: boolean;
}

export interface PersonalSignalExtractionOutput {
  result: ExtractionResult;
  proposals: UnderstandingProposal[];
  skippedDuplicateProposals: string[];
  rejectedCandidateReasons: string[];
}

const TRIVIAL_BANTER_PATTERN =
  /^(?:hi|hello|hey|yo|morning|evening|good morning|good night|ok|okay|k|kk|thanks|thank you|thx|ty|cool|nice|great|awesome|got it|sounds good|sure|yes|yeah|yep|no|nope|hmm|uh huh|lol|haha)[.!?\s]*$/i;

const PROHIBITED_CLINICAL_PATTERN =
  /\b(?:clinical(?:ly)?\s+depress(?:ed|ion)|major\s+depressive|bipolar|schizophreni[ac]|borderline\s+personality|narcissistic\s+personality|antisocial\s+personality|personality\s+disorder|psychiatric\s+diagnos(?:is|ed)|mental\s+disorder|psychopath(?:ic|y)?|sociopath(?:ic|y)?|obsessive[\s-]compulsive\s+disorder|post[\s-]traumatic\s+stress\s+disorder|attention[\s-]deficit|adhd|autism\s+spectrum)\b/i;

const UNSUPPORTED_SENSITIVE_PATTERN =
  /\b(?:diagnosed\s+with|suffers?\s+from\s+(?:a\s+)?(?:mental|psychiatric)\s+illness|secretly\s+(?:religious|atheist|conservative|liberal)|net\s+worth\s+is\s+likely)\b/i;

function isTrivialBanter(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (TRIVIAL_BANTER_PATTERN.test(trimmed)) return true;
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  return wordCount <= 2 && trimmed.length <= 12 && !/[0-9]/.test(trimmed);
}

function containsProhibitedClaim(candidate: ExtractionCandidate): string | null {
  const combined = `${candidate.statement} ${candidate.reasoningSummary}`;
  if (PROHIBITED_CLINICAL_PATTERN.test(combined)) {
    return 'Omitted prohibited clinical or psychological diagnosis claim.';
  }
  if (UNSUPPORTED_SENSITIVE_PATTERN.test(combined)) {
    return 'Omitted unsupported sensitive trait inference.';
  }
  return null;
}

function normalizeCandidateEpistemicType(
  candidate: ExtractionCandidate,
): ExtractionCandidate {
  if (candidate.goalState === 'inferred_motivation' && candidate.epistemicType === 'explicit') {
    return {
      ...candidate,
      epistemicType: 'inferred',
    };
  }
  if (candidate.dimension === 'self_reflection' && candidate.epistemicType === 'explicit') {
    return {
      ...candidate,
      epistemicType: 'inferred',
    };
  }
  return candidate;
}

function filterSuppliedSourceMemoryIds(
  rawSourceIds: unknown,
  fallbackMemoryId: string,
  validSuppliedIds: ReadonlySet<string>,
): { validIds: string[]; hadOnlyHallucinatedIds: boolean } {
  if (!Array.isArray(rawSourceIds) || rawSourceIds.length === 0) {
    return { validIds: [fallbackMemoryId], hadOnlyHallucinatedIds: false };
  }

  const normalized = rawSourceIds
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.trim())
    .filter(Boolean);

  if (normalized.length === 0) {
    return { validIds: [fallbackMemoryId], hadOnlyHallucinatedIds: false };
  }

  const validIds = Array.from(new Set(normalized.filter((id) => validSuppliedIds.has(id))));
  if (validIds.length === 0) {
    return { validIds: [], hadOnlyHallucinatedIds: true };
  }

  return { validIds, hadOnlyHallucinatedIds: false };
}

export async function runPersonalSignalExtractionWorker(
  input: ExtractionInput,
  options: PersonalSignalExtractionOptions = {},
): Promise<PersonalSignalExtractionOutput> {
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
  if (!userId || !memoryId) {
    throw new Error('PersonalSignalExtractionWorker requires non-empty userId and memoryId.');
  }

  const content = typeof input.conversationContent === 'string' ? input.conversationContent.trim() : '';
  if (!content || (!options.skipTrivialBanterHeuristic && isTrivialBanter(content))) {
    return {
      result: { candidates: [] },
      proposals: [],
      skippedDuplicateProposals: [],
      rejectedCandidateReasons: [],
    };
  }

  const nowIso =
    options.nowIso && isValidIsoTimestamp(options.nowIso)
      ? options.nowIso
      : new Date().toISOString();
  const promptVersion = options.promptVersion ?? PUE_PROMPT_VERSIONS.signal_extractor;
  const modelVersion = options.modelVersion ?? 'gemini-flash-lite-router';
  const taxonomyVersion = input.taxonomyVersion || PUE_PIPELINE_VERSION;

  const validSuppliedIds = new Set<string>([
    memoryId,
    ...(options.validSourceMemoryIds ?? []).map((id) => id.trim()).filter(Boolean),
  ]);

  const userPrompt = JSON.stringify({
    userId,
    memoryId,
    conversationContent: content,
    ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
    taxonomyVersion,
  });

  const startedAt = Date.now();
  const raw = (await invokeBackgroundStructuredWorker(
    {
      worker: 'pue_signal_extractor',
      systemInstruction: loadPuePrompt('signal_extractor'),
      userPrompt,
    },
    options,
  )) as Record<string, unknown>;
  globalPueTelemetry.recordLlmUsage(
    Math.ceil((userPrompt.length + JSON.stringify(raw ?? {}).length) / 4),
    'pue_signal_extractor',
  );

  const rawCandidates = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const validCandidates: ExtractionCandidate[] = [];
  const rejectedCandidateReasons: string[] = [];

  for (const item of rawCandidates) {
    if (!item || typeof item !== 'object') {
      rejectedCandidateReasons.push('Candidate entry was not an object.');
      globalPueTelemetry.recordValidationAttempt(1, 'extractor_non_object');
      continue;
    }

    const obj = { ...(item as Record<string, unknown>) };
    const sourceFilter = filterSuppliedSourceMemoryIds(
      obj.sourceMemoryIds,
      memoryId,
      validSuppliedIds,
    );

    if (sourceFilter.hadOnlyHallucinatedIds) {
      rejectedCandidateReasons.push(
        `Rejected candidate "${String(obj.key ?? 'unknown')}": cited only unknown sourceMemoryIds.`,
      );
      globalPueTelemetry.recordValidationAttempt(1, 'extractor_hallucinated_source_id');
      continue;
    }

    obj.sourceMemoryIds = sourceFilter.validIds;

    // If extractor returned a non-snake key or raw text, validateExtractionCandidate normalizes it.
    // Strip jargon from reasoningSummary early if present.
    if (typeof obj.reasoningSummary === 'string') {
      obj.reasoningSummary = stripPueInternalJargon(obj.reasoningSummary);
    }

    const validation = validateExtractionCandidate(obj);
    if (!validation.valid || !validation.sanitized) {
      rejectedCandidateReasons.push(validation.errors.join('; '));
      globalPueTelemetry.recordValidationAttempt(1, 'extractor_schema_invalid');
      continue;
    }

    const normalized = normalizeCandidateEpistemicType(validation.sanitized);
    const prohibitedReason = containsProhibitedClaim(normalized);
    if (prohibitedReason) {
      rejectedCandidateReasons.push(prohibitedReason);
      globalPueTelemetry.recordValidationAttempt(1, 'extractor_prohibited_claim');
      continue;
    }

    globalPueTelemetry.recordValidationAttempt(0);
    validCandidates.push(normalized);
  }

  const baseIdempotencyKey = createPueIdempotencyKey({
    userId,
    memoryId,
    operationType: 'extract',
    pipelineVersion: taxonomyVersion,
  });

  const proposals: UnderstandingProposal[] = [];
  const skippedDuplicateProposals: string[] = [];

  for (const candidate of validCandidates) {
    const scopePart = candidate.contextScope
      ? `::${candidate.contextScope.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`
      : '';
    const proposalKey = `${baseIdempotencyKey}::${candidate.dimension}::${candidate.key}${scopePart}`;
    const proposalId = createPueDeterministicId('proposal', proposalKey);

    const proposal: UnderstandingProposal = {
      id: proposalId,
      userId,
      idempotencyKey: proposalKey,
      candidate,
      relatedMemoryIds: [...candidate.sourceMemoryIds],
      status: 'pending',
      promptVersion,
      modelVersion,
      retryCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (options.repository) {
      const existing = await options.repository.getProposalByIdempotencyKey(userId, proposalKey);
      if (existing) {
        skippedDuplicateProposals.push(existing.id);
        continue;
      }
      await options.repository.createProposal(proposal);
    }

    proposals.push(proposal);
  }

  globalPueTelemetry.recordLatency('extraction', Date.now() - startedAt, 'pue_signal_extractor');

  return {
    result: { candidates: validCandidates },
    proposals,
    skippedDuplicateProposals,
    rejectedCandidateReasons,
  };
}

/**
 * Convenience wrapper for processing a NormalizedMemoryEvent emitted by MemoryEventAdapter.
 * Enforces job-level idempotency against the repository before calling the LLM worker.
 */
export async function processExtractionEvent(
  event: NormalizedMemoryEvent,
  options: PersonalSignalExtractionOptions & { repository: UnderstandingRepository },
): Promise<PersonalSignalExtractionOutput> {
  const existingProposals = await options.repository.listProposals(event.userId, {
    idempotencyPrefix: `${event.idempotencyKey}::`,
  });
  const exactExisting = await options.repository.getProposalByIdempotencyKey(
    event.userId,
    event.idempotencyKey,
  );

  if (existingProposals.length > 0 || exactExisting) {
    const existingIds = [
      ...(exactExisting ? [exactExisting.id] : []),
      ...existingProposals.map((p) => p.id),
    ];
    return {
      result: { candidates: [] },
      proposals: [],
      skippedDuplicateProposals: Array.from(new Set(existingIds)),
      rejectedCandidateReasons: [],
    };
  }

  const framedContent =
    event.speakerRole === 'assistant'
      ? `[Assistant turn — extract only user-confirmed context if explicitly echoed] ${event.content}`
      : event.content;

  return runPersonalSignalExtractionWorker(
    {
      userId: event.userId,
      memoryId: event.eventId,
      conversationContent: framedContent,
      occurredAt: event.occurredAt,
      taxonomyVersion: PUE_PIPELINE_VERSION,
    },
    options,
  );
}
