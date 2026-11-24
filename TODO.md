# MIRUO v2 — Hierarchical Memory & Background Intelligence Roadmap

> **Reference Spec:** `SPECS/hiercherical-memory.md`  
> **Build Policy:** Phased implementation under the hood. **Zero UI changes** at every phase. Each phase ends with passing unit tests (`npx --yes tsx --test`), clean `vite build` + `tsc --noEmit`, Vercel `NodeNext` ESM verification, and runtime validation before starting the next phase.

---

## Phase 1 — Foundational Contracts & Schema Layer (No Workers Yet)
**Goal:** Freeze all v2 types, invariants, identifiers, and validation rules in pure TypeScript modules with full unit test coverage.

- [x] **1.1 Taxonomy & Identifiers (`src/memory/contracts.ts`)**
  - Define the 9 controlled semantic categories (`identity`, `preferences`, `goals`, `projects`, `relationships`, `knowledge`, `events_decisions`, `insights`, `open_loops`), allowed record types, sensitivity/retention/provenance enums, and relation types.
  - Define deterministic ID helpers (`msg_*`, `ep_*`, `mem_*`, `ent_*`, `temp_*`, `trace_*`).
- [x] **1.2 Metadata Envelope & L0–L2 Record Schemas (`src/memory/contracts.ts`)**
  - Define `ExperienceRecord` (L0), `MetadataEnvelope` (L1), `MemoryRecord` (L2), and `TemporalNode` (Day / Week / Month / Year) with independent `importance` and `confidence` fields, `supersedes`, `source_refs`, and access tracking.
  - Add runtime schema validators/sanitizers for untrusted or LLM-proposed records.
- [x] **1.3 Working Memory Workspace & Budget Contracts (`src/memory/contracts.ts`)**
  - Define `WorkingMemoryWorkspace` (Component A Core, Component B Manifest, Component C Session State, Component D Retrieved Payload).
  - Define `ContextBudgetPolicy` (`185,000` token hard ceiling, `25,000–40,000` normal target, per-slot default budgets, `RetrievalTrace`).
- [x] **1.4 Independent Background Agent System Prompts & Unit Tests (`prompts/*.md`, `src/memory/prompts.ts`, `src/memory/contracts.test.ts`)**
  - Independent markdown system prompts (`prompts/BACKGROUND_MEMORY_CORE.md`, `prompts/WORKER_EXTRACTOR_TAXONOMY.md`, `prompts/WORKER_SYNTHESIS_CONSOLIDATION.md`) loaded via `src/memory/prompts.ts`.
  - Validate category constraints, envelope normalization, independent importance/confidence checks, budget defaults, and prompt loading.

---

## Phase 2 — Persistent Storage Engine (L0 / L1 / L2 & Temporal Tree) + Memory Controller
**Goal:** Implement the deterministic storage engine and transactional single-writer `MemoryController` before adding autonomous LLM workers.

- [x] **2.1 Storage Adapter Interface & Local/Portable Engine (`src/memory/store.ts`)**
  - Implement `MemoryStoreAdapter` with atomic read/write snapshots for L0 Experience Archive, L1 Metadata Index, L2 Knowledge Records, and Temporal Tree nodes (`day` → `week` → `month` → `year`).
  - Provide an in-memory + persistent JSON/IndexedDB-friendly store for browser/client continuity and stateless-safe Vercel transport serialization, plus migration from existing `miruo.lifelong.thread.v1` messages into L0 episodes.
- [x] **2.2 Transactional Memory Controller (`src/memory/controller.ts`)**
  - Implement single-writer mutations: `appendExperience`, `commitMemoryProposal`, `supersedeMemory`, `upsertTemporalNode`, `recordMemoryAccess`, `resolveOpenLoop`, and `removeOrExpireByRetention`.
  - Enforce invariant checks: valid `source_refs` back to L0, non-empty metadata fields, and clean `supersedes` chains (never silent overwrites).
- [x] **2.3 Navigation Manifest Builder (`src/memory/manifest.ts`)**
  - Generate bounded, paginated **Component B — Navigation Manifest** directly from L1 metadata (counts, entity descriptors, temporal inventory, active open loop counts) without loading L2 record bodies.
- [x] **2.4 Unit Tests (`src/memory/controller.test.ts`)**
  - Test migration of legacy messages, transactional superseding, L0 reference integrity, access counter updates, and bounded manifest pagination.

---

## Phase 3 — Metadata-First Retriever, Multi-Factor Ranker & Retrieval Trace
**Goal:** Build the metadata-first query planner, weighted scoring engine, evidence escalation, and observability trace.

- [x] **3.1 Query Understanding & Hard Filters (`src/memory/retriever.ts`)**
  - Extract query type (`historical`, `preference`, `project_decision`, `casual_banter`, `open_loop_check`), candidate entities, topics, and temporal window hints.
  - Apply hard filters before scoring (`sensitivity`, `retention_policy`, active vs `superseded`/`archived`).
- [x] **3.2 Weighted Scoring Formula & Ranking (`src/memory/retriever.ts`)**
  - Implement $S(m, q) = w_r R + w_t T + w_i I + w_c C + w_f F$ with query-adaptive weight profiles.
  - Rank L1 metadata candidates first; retrieve L2 bodies only for top candidates; escalate to L0 `source_refs` only when `needsEvidence` is triggered.
- [x] **3.3 Observability Trace (`src/memory/retriever.ts`)**
  - Emit structured `RetrievalTrace` capturing considered IDs, filter exclusions, per-factor scores ($R, T, I, C, F$), selected records, and evidence escalations.
- [x] **3.4 Unit Tests (`src/memory/retriever.test.ts`)**
  - Verify metadata-first selection, query-profile weight shifts (historical vs preference vs casual), superseded exclusion, evidence escalation, and trace completeness.

---

## Phase 4 — Working Memory Workspace (WMW) & 185K Dynamic Context Manager
**Goal:** Assemble L3 Working Memory Workspace and pack L4 Inference Context accurately within the `25K–40K` operating target and `185K` hard ceiling.

- [x] **4.1 Workspace Assembler (`src/memory/workspace.ts`)**
  - Assemble Component A (Core Memory ≤ 3K), Component B (Manifest ≤ 2K), Component C (Session State ≤ 2K), and Component D (Retrieved Payload ≤ 10K normal, expandable for deep historical recall).
  - Format crisp, natural internal context blocks compatible with `MIRUO_PERSONA.md` (zero internal jargon leaked into replies).
- [x] **4.2 Token-Budget & Provider Context Manager (`src/memory/contextManager.ts`)**
  - Implement provider-calibrated token counting (plus optional Gemini `countTokens` hook), recent-turn packing (`~8K`), output reservation (`8K`), deduplication across recent turns vs retrieved memories, and strict `185,000` ceiling enforcement.
- [x] **4.3 Unit Tests (`src/memory/contextManager.test.ts`)**
  - Verify normal `25K–40K` target packing, deep-recall expansion, deduplication, and strict hard-ceiling enforcement under huge simulated multi-year archives.

---

## Phase 5 — Simultaneous Background Memory Workforce (Under-the-Hood AI)
**Goal:** Introduce the dedicated background cognitive model and 7 coordinated workers running silently via 500-RPD Gemini Flash Lite routing.

- [ ] **5.1 Worker Interfaces & Proposal Schemas (`src/memory/workers.ts`)**
  - Implement structured-JSON Gemini workers routed via `globalChatRouter` (`CHAT_TIER_MODELS` preferring `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` 500-RPD tiers):
    1. **Experience Extractor** (post-turn episode + candidate memory extraction)
    2. **Taxonomy Manager** (controlled 9-category + entity/topic classification)
    3. **Metadata Manager** (envelope fields, `relations`, `supersedes` detection)
    4. **Consolidation Manager** (Day → Week → Month → Year summary reconciliation against episodes)
    5. **Knowledge Synthesizer** (cross-episode `insights` + Component A Core Memory refresh)
    6. **Memory Retriever Planner** (optional LLM query-understanding assist when heuristics are ambiguous)
    7. **Integrity Auditor** (contradiction, duplicate, and dangling-reference checks)
- [ ] **5.2 Non-Blocking Background Execution Pipeline (`src/memory/backgroundCoordinator.ts`)**
  - Run background cognitive cycles asynchronously after/between turns (plus lightweight pre-turn session state updates) so foreground Chat and Live Voice latency stays fast.
  - Ensure all worker outputs flow strictly as proposals through Phase 2 `MemoryController` (serverless-friendly batch/per-turn sync for Vercel + async worker queue for Node `server.ts`).
- [ ] **5.3 Unit Tests (`src/memory/workers.test.ts`)**
  - Test mocked/deterministic worker proposal parsing, conflict resolution, temporal reconciliation anti-drift checks, and audit repairs.

---

## Phase 6 — Foreground Integration (Chat SSE + Live Voice) & End-to-End Verification
**Goal:** Wire the hierarchical memory L3/L4 pipeline seamlessly into both Chat and Live Voice with zero UI changes and full verification.

- [ ] **6.1 Request & Transport Plumbing (Zero UI Changes)**
  - Update client payload assembly (`src/utils/thread.ts` / `App.tsx` hook internals) + `/api/chat` + `/live` + `/api/live-token` to pass compact WMW/session state silently while persisting updated L0/L1/L2 memory envelopes under the hood.
  - Keep `MIRUO_PERSONA.md` intact as the System Instructions layer inside L4.
- [ ] **6.2 Full Verification Gate**
  - Run complete `node:test` suite (`tsx --test`), `vite build`, `tsc --noEmit`, and Vercel `NodeNext` ESM verification (`api/*.ts`).
  - Verify multi-turn recall in headless Chromium (`playwright-cli`) across both Text Chat and Live Voice (including simulated Vercel `liveWs: false` token mode), confirming zero UI drift, zero leaked memory-system terminology, and zero console errors.
  - Inspect internal `RetrievalTrace` logs during test runs to confirm metadata-first navigation accuracy.
