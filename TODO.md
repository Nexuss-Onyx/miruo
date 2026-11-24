# MIRUO v3 — Personal Understanding Engine (PUE) Engineering Roadmap

> **Reference Spec:** `SPECS/Personal_Uderstanding_Engine.md`  
> **v2 Baseline (Completed):** `SPECS/hiercherical-memory.md` (`REPORT.md`, Phases 1–6 shipped on `main`)  
> **Build Policy:** Phased implementation strictly under the hood. **Zero UI changes** at every phase (existing visual components, layout, styling, and `MIRUO_PERSONA.md` stay untouched). Every phase must pass `npx --yes tsx --test`, `vite build`, `tsc --noEmit`, Vercel `NodeNext` ESM compilation (`api/*.ts`), and runtime validation before starting the next phase.

---

## Phase 1 (P3.1) — Domain Schema, Contracts & Independent Prompt Assets
**Goal:** Freeze all v3 PUE domain types, 7-dimension taxonomy, temporal/epistemic semantics, deterministic IDs, validation schemas, and versioned prompt assets with zero dependencies on UI or LLM runtime.

- [x] **1.1 Seven-Dimension Taxonomy & Identifiers (`src/pue/contracts.ts`)**
  - Define frozen enums/unions: `UnderstandingDimension` (`identity`, `behavioral_patterns`, `goals_motivations`, `preferences`, `relationships`, `life_context`, `self_reflection`), `EpistemicType` (`explicit`, `inferred`, `user_confirmed`, `user_corrected`), `AssertionStatus` (`candidate`, `active`, `uncertain`, `superseded`, `rejected`, `expired`), ordinal `ConfidenceLevel` (`low`, `medium`, `high`), `SubjectType`, `SensitivityLevel`, and `EvidenceRole` (`supporting`, `contradicting`, `contextual`).
  - Implement deterministic ID helpers (`pue_assert_*`, `pue_ev_*`, `pue_prop_*`, `pue_rev_*`, `pue_corr_*`) and at-least-once idempotency key builder (`userId + memoryId + operationType + pipelineVersion`).
- [x] **1.2 Core Records & Worker Schemas (`src/pue/contracts.ts`)**
  - Define `UnderstandingAssertion`, `UnderstandingEvidence`, `UnderstandingProposal`, `ProfileRevision`, `CorrectionEvent`, `ExtractionInput` / `ExtractionResult`, `EvidenceEvaluationInput` / `EvidenceEvaluationResult`, `UnderstandingRetrievalInput`, and `UnderstandingContext`.
  - Implement strict runtime validators/sanitizers for untrusted LLM proposals (enforcing valid dimension, subject type, ordinal confidence, non-empty statement/key, and stripped internal jargon).
- [x] **1.3 Versioned Prompt Assets & Loader (`prompts/PUE_*.md`, `src/pue/prompts.ts`)**
  - Author versioned system prompts decoupled from conversational `MIRUO_PERSONA.md`:
    - `prompts/PUE_SIGNAL_EXTRACTOR.md`
    - `prompts/PUE_EVIDENCE_EVALUATOR.md`
    - `prompts/PUE_PATTERN_CONSOLIDATOR.md`
    - `prompts/PUE_INFERENCE_CONTEXT_GUIDANCE.md`
  - Include explicit input/output JSON schemas, prohibited clinical/psychological diagnosis rules, missing-evidence handling, contradiction instructions, and prompt-injection data isolation boundaries.
  - Keep `src/pue/contracts.ts` browser-safe (zero `fs`/`path` imports); keep `src/pue/prompts.ts` server-only with `.js` relative imports for Vercel `NodeNext` bundling (`vercel.json` `prompts/*.md`).
- [x] **1.4 Unit Tests (`src/pue/contracts.test.ts`)**
  - Verify 7-dimension constraints, deterministic IDs and idempotency keys, epistemic/confidence normalization, proposal sanitization, and prompt asset loading.

---

## Phase 2 (P3.2) — Persistent Repository, v2 Adapters & Signal Extraction Worker
**Goal:** Establish read-only adapters over the completed v2 Memory Engine, a durable/isolated v3 Understanding Repository, and the structured-JSON Personal Signal Extraction Worker.

- [x] **2.1 Personal Understanding Repository & Portable Snapshot (`src/pue/repository.ts`)**
  - Define `UnderstandingRepository` interface (`createProposal`, `getAssertions`, `commitChanges`, `applyCorrection`, `getProfileRevision`, `getProposalByIdempotencyKey`, `markProposalStatus`, `listDeadLetterProposals`, `deleteUserUnderstanding`).
  - Implement strict `userId`-isolated adapters (`InMemoryUnderstandingRepository` + `BrowserStorageUnderstandingRepository` under dedicated storage key `miruo_v3_pue_v1` + compact portable transport serializer/merger `src/pue/transport.ts`), ensuring v2 transcripts/experiences are **never** duplicated into v3 records.
- [x] **2.2 v2 Event & Historical Evidence Adapters (`src/pue/v2Adapters.ts`)**
  - Build `MemoryEventAdapter` consuming completed v2 `ExperienceRecord` / `MemoryRecord` events (`msg_*`, `ep_*`, `mem_*`) with checkpoint tracking and idempotency keys so retries never duplicate extraction jobs.
  - Build `MemoryEvidenceProvider` (`searchEvidence`, `getEvidenceByIds`) backed strictly by v2 `retrieveFromMemorySnapshot` / L0-L2 snapshot lookup, enforcing `userId`/session isolation and read-only guarantees against v2 stores.
- [x] **2.3 Personal Signal Extraction Worker (`src/pue/extractorWorker.ts`)**
  - Implement LLM-powered extraction reusing v2's `invokeBackgroundStructuredWorker` (`v1beta` + `globalChatRouter` + 500-RPD Gemini Flash Lite failover).
  - Separate `explicit` statements from `inferred` candidates, attach valid v2 `sourceMemoryIds`, omit unsupported/clinical claims, and persist normalized `UnderstandingProposal` entries (never writing active profile records directly).
- [x] **2.4 Unit Tests (`src/pue/extractor.test.ts`)**
  - Verify repository `userId` isolation and idempotency, read-only v2 adapter queries, empty candidate handling on trivial banter, explicit vs inferred classification, and extraction proposal persistence.

---

## Phase 3 (P3.3) — Evidence Evaluation Worker & Deterministic Profile Manager
**Goal:** Validate candidate signals against v2 historical evidence and enforce deterministic single-writer governance before committing active understanding records.

- [x] **3.1 Evidence Evaluation Worker (`src/pue/evaluatorWorker.ts`)**
  - Implement LLM-powered `EvidenceEvaluationInput` → `EvidenceEvaluationResult` evaluator comparing proposals against v2 historical memories (`supporting`, `contradicting`, `contextual`) and existing assertions.
  - Enforce strict rule: evaluator may cite **only** supplied `memoryId` references (rejecting hallucinated evidence IDs) and output valid outcomes (`supported`, `partially_supported`, `contradicted`, `refined`, `duplicate`, `insufficient_evidence`).
- [x] **3.2 Authoritative Profile Manager (`src/pue/profileManager.ts`)**
  - Implement deterministic `UnderstandingProfileManager` as the **single authoritative writer** for v3 assertions and `UnderstandingEvidence` links.
  - Enforce dimension-aware promotion thresholds (e.g., single isolated `behavioral_patterns` observation stays `uncertain`/`candidate` rather than auto-promoting to `active`; explicit statements with direct provenance may become `active`; unsupported inferences remain uncommitted/`uncertain`).
  - Block previously `rejected` assertions from silently reactivating when repeated by extraction workers.
  - Perform deterministic deduplication, transactional `ProfileRevision` increments, and `UnderstandingEvidence` creation without copying v2 content bodies.
- [x] **3.3 Unit Tests (`src/pue/profileManager.test.ts`)**
  - Verify hallucinated-reference rejection, explicit identity provenance, single-observation pattern gating, rejected-assertion persistence guard, deduplication, and atomic revision bumps.

---

## Phase 4 (P3.4) — Temporal Evolution, Contradiction Resolution & Pattern Consolidation
**Goal:** Enable historical continuity, non-destructive contradiction resolution, background consolidation, and resilient queue/retry/dead-letter handling.

- [x] **4.1 Assertion Lifecycle & Dual-Timeline Semantics (`src/pue/lifecycle.ts`)**
  - Implement full state transitions (`candidate` → `uncertain` / `rejected` / `active` → `superseded` / `expired`) with distinct timestamps (`occurredAt`, `recordedAt`, `firstObservedAt`, `lastSupportedAt`, `validFrom`, `validUntil`).
  - Implement stale-context reassessment/expiration for `life_context` and goal transitions (`planned`, `active`, `postponed`, `completed`, `abandoned`/`superseded`) preserving historical versions.
- [x] **4.2 Contradiction Resolution & Contextual Scoping (`src/pue/profileManager.ts`, `src/pue/lifecycle.ts`)**
  - Handle conflicting signals without blind overwrites: preserve general vs context-dependent `preferences` side-by-side when scoped (e.g., general independent preference + project-specific collaboration preference), mark genuine replacements as `superseded`, and hold unresolved conflicts as `uncertain`.
- [x] **4.3 Personal Pattern Consolidation Worker & Resilient Coordinator (`src/pue/consolidatorWorker.ts`, `src/pue/coordinator.ts`)**
  - Implement periodic/triggered `Personal Pattern and Consolidation Worker` detecting repeated multi-episode evidence, evolving preferences, outdated situations, duplicate assertions, and optional `self_reflection` insights — all committed strictly via `UnderstandingProfileManager`.
  - Add `PueBackgroundCoordinator` supporting non-blocking async queuing (Node `server.ts`) and bounded serverless sync (Vercel), with bounded retries, at-least-once idempotency, and dead-letter state recording when v2/LLM/repo operations fail.
- [x] **4.4 Unit Tests (`src/pue/consolidation.test.ts`)**
  - Verify historical superseding, context-dependent preference coexistence, behavioral pattern promotion only after multiple independent observations, stale context expiration, and retry/dead-letter safety.

---

## Phase 5 (P3.5) — Retrieval Service, Context Builder & Conversational Integration (Zero UI Changes)
**Goal:** Retrieve compact, intent-relevant personal understanding during text and voice inference and wire non-blocking PUE background execution into MIRUO's live pipelines with zero UI changes.

- [ ] **5.1 Understanding Retrieval Service (`src/pue/retriever.ts`)**
  - Implement `PersonalUnderstandingService.retrieveRelevantUnderstanding` scoring assertions by query/intent relevance, dimension affinity, evidence quality, epistemic status (`user_confirmed` / `user_corrected` / `explicit` prioritized over `inferred`), recency, temporal validity, contradiction status, and sensitivity policy.
  - Exclude `rejected`, `superseded`, `expired`, and unresolved `uncertain` assertions from established active context.
- [ ] **5.2 Personal Context Builder (`src/pue/contextBuilder.ts`)**
  - Build compact, bounded `WorkingContext` packages distinguishing explicit/confirmed truths from cautious inferences, embedding anti-overstatement instructions and treating stored statements strictly as data (anti-prompt-injection).
  - Integrate cleanly into MIRUO's Layer L4 context packing (`src/memory/contextManager.ts` / `src/memory/serverMemory.ts`) within the existing `185,000` token ceiling while keeping `MIRUO_PERSONA.md` intact as the primary system constitution.
- [ ] **5.3 Foreground Chat & Live Voice Plumbing (`src/server/miruoApi.ts`, `server.ts`, `api/*`, `src/utils/thread.ts`, `src/hooks/useLiveStream.ts`, `src/App.tsx`)**
  - Perform read-only PUE context retrieval during `POST /api/chat`, `POST /api/live-token`, and `/live` WS turn setup (never blocking conversational latency on background extraction).
  - Trigger async/post-turn PUE signal extraction + evaluation + consolidation cleanly via Node background queue (`/live` `turn_complete`, Chat post-stream) and Vercel sync endpoint (`/api/memory-sync` + compact client snapshot transport), ensuring **zero UI/JSX/CSS changes**.
- [ ] **5.4 Unit & Integration Tests (`src/pue/retrieval.test.ts`)**
  - Verify relevant-only retrieval, unrelated record exclusion, `superseded`/`rejected` suppression, prompt-size caps inside 185K inference budget, and non-blocking conversation fallback when PUE storage is unavailable.

---

## Phase 6 (P3.6) — User Correction & Governance, Evaluation Suite & Full End-to-End Verification
**Goal:** Implement user confirmation/correction/deletion governance, internal observability, comprehensive LLM/functional evaluation, and full end-to-end verification across Chat and Live Voice.

- [ ] **6.1 User Correction, Confirmation & Deletion Service (`src/pue/correctionService.ts`, `api/pue-correction.ts` / `/api/memory-sync` integration)**
  - Implement `User Correction Service` supporting: confirm, reject, correct statement, update preference, mark outdated/expired, disable selected understanding categories, and full deletion propagation across assertions, evidence links, and proposals.
  - Wire natural conversational correction handling under the hood (high-priority `user_confirmed` / `user_corrected` / `rejected` signals overriding lower-confidence LLM inferences and persisting `CorrectionEvent` audit entries).
- [ ] **6.2 Privacy Isolation & Server-Side Observability (`src/pue/telemetry.ts`)**
  - Enforce strict user/session authorization boundaries on every repository/retrieval call and restricted sensitivity safeguards.
  - Instrument server-side metrics/ring-buffer logs (queue depth, job latency, retry/dead-letter counts, schema validation failure rate, evidence retrieval latency, context token size, unsupported inference rate, correction/rejection rate) with **zero UI telemetry**.
- [ ] **6.3 Comprehensive Evaluation & E2E Test Suite (`src/pue/evaluation.test.ts`, `src/pue/integration.test.ts`)**
  - Cover all 17 functional test cases (`SPECS/Personal_Uderstanding_Engine.md` Section 14.1) plus versioned evaluation dataset (explicit vs ambiguous claims, repeated patterns, context-dependent contradictions, goal shifts, unsupported psychological labels, prompt-injection resistance, sensitive traits).
  - Verify full lifecycle end-to-end: multi-turn conversation → v2 L0 storage → PUE extraction & evidence evaluation → profile commit → relevant recall → natural user correction → immediate suppression/update in subsequent Chat & Live Voice turns.
- [ ] **6.4 Final Release Verification Gate**
  - Run full `npx --yes tsx --test` across `src/memory/*.test.ts`, `src/pue/*.test.ts`, `src/server/*.test.ts`, `src/utils/*.test.ts`.
  - Pass `vite build`, `tsc --noEmit`, and Vercel `NodeNext` ESM verification (`api/*.ts`).
  - Run headless Chromium (`playwright-cli`) E2E verification across multi-turn Chat reload recall, Live Voice (including simulated Vercel `liveWs: false` ephemeral token path), and conversational correction persistence — confirming **zero UI drift**, zero leaked internal terminology, and zero console errors.
