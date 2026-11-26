# MIRUO v2 Architecture Specification — Hierarchical Memory & Dual-Intelligence System

> **Status:** Draft Specification (Pre-Implementation)  
> **Scope:** Strictly under-the-hood cognitive & memory architecture for MIRUO Chat and Live Voice. Zero changes to the visible user interface.  
> **Core Principle:** **Memory is not context.** Persistent memory grows independently across years of conversations; the foreground conversational model receives only a small, selectively assembled Working Memory Workspace per turn.

---

## 0. Dual-Intelligence Operating Model (Zero UI Impact)

MIRUO v2 separates **human-facing conversational presence** from **internal memory cognition**:

1. **Foreground Conversational Intelligence** (Chat SSE `/api/chat` + Live Voice `/live` & `/api/live-token`)
   - Governed by `system-prompts/MIRUO_PERSONA.md`.
   - Talks fluidly with the user in real time; never mentions memory systems, indexes, background workers, or internal state.
   - Receives only **L4 — Inference Context** built dynamically from the **Working Memory Workspace (WMW)**.
2. **Simultaneous Background Memory Controller & Workforce** (Under-the-hood dedicated AI)
   - Runs quietly alongside and between turns (via lightweight 500-RPD Gemini Flash Lite routing in `CHAT_TIER_MODELS`) without blocking user-visible latency or altering the UI.
   - Produces structured memory proposals (episodes, metadata updates, entity links, temporal consolidations, semantic synthesis, contradiction audits).
   - Commits changes deterministically through a single **Memory Controller** that owns schema validation, versioning (`supersedes`), access controls, and transactional writes.

---

## 1. Frozen Architectural Invariants

Before implementing workers or storage, three system invariants are frozen:

1. **Memory is not context.** Persistent memory (L0–L2) scales across years without ever being dumped raw into model prompts.
2. **Metadata precedes content.** Retrieval first navigates compact metadata pointers (L1) and the navigation manifest (Component B) to locate *where* relevant knowledge exists, and only then loads targeted L2/L0 records.
3. **Summaries are indexes, not replacements.** Higher-level semantic and temporal summaries point back to authoritative episodes and original L0 messages (`source_refs`) for verification and evidence reconstruction.

Additionally, **retrieval must be observable**: every inference produces an internal trace recording which memory records were retrieved, ranked, included, or excluded and why (never surfaced in the user-facing chat UI).

---

## 2. Five Memory Layers (L0 – L4)

```text
Persistent Knowledge (L0/L2) ──▶ Metadata Navigation (L1) ──▶ Selective Retrieval
                                                                      │
Model Context (L4) ◀── Budget Assembly ◀── Working Memory Workspace (L3)
```

| Layer | Name | Persistence | Role & Contents | Loaded Into Prompt? |
| :--- | :--- | :--- | :--- | :--- |
| **L0** | **Experience Archive** | Persistent | Authoritative raw evidence: original messages, voice transcripts, timestamps, attachments metadata, session events. | Never wholesale; only targeted `source_refs` when evidence is required. |
| **L1** | **Memory Index** | Persistent (Indexed) | Lightweight metadata envelopes, controlled categories, entities, dates, topics, relations, importance, confidence, and pointers. | Summarized as a compact Navigation Manifest (Component B). |
| **L2** | **Knowledge Hierarchy** | Persistent | Structured semantic records, episodic summaries, entity profiles, project histories, and multi-scale Temporal Tree nodes (Day → Year). | Selectively retrieved on demand into Component D. |
| **L3** | **Working Memory** | Dynamic / Per-Session + Per-Turn | **Working Memory Workspace (WMW)**: Core Memory (A) + Navigation Manifest (B) + Session State (C) + Retrieved Payload (D). | Source pool for L4 assembly. |
| **L4** | **Inference Context** | Ephemeral / Per-Request | Final provider-budgeted payload: `system-prompts/MIRUO_PERSONA.md`, recent dialogue turns, WMW slices, retrieved evidence, and reserved output tokens. | Sent directly to Gemini per turn. |

> **Architectural Rule:** **L1** tells Miruo *where* knowledge exists. **L2** contains the knowledge. **L3** selects what matters *now*. **L4** contains *only* what the model needs to answer cleanly.

---

## 3. Controlled Semantic Knowledge Taxonomy

Semantic categories are kept **controlled and fixed at 9 top-level buckets** while entities, tags, and relations grow freely underneath. Categories are strictly orthogonal to time periods (e.g., a decision belongs to *Events & Decisions* or *Projects*, while November belongs to the *Temporal Tree*).

1. **`identity`** — *Identity and personal profile*: preferred name, background, stable self-descriptions, enduring personal interests.
2. **`preferences`** — *Preferences and behavioral patterns*: communication style, formatting/voice preferences, working habits, superseded/changed preferences.
3. **`goals`** — *Goals and aspirations*: short-term objectives, long-term ambitions, priorities, non-negotiables.
4. **`projects`** — *Projects and activities*: active and historical initiatives, architecture/business decisions, milestones, failures, lessons learned.
5. **`relationships`** — *People and relationships*: names, roles, social/team dynamics, relationship context, shared experiences.
6. **`knowledge`** — *Knowledge and experiences*: technical concepts learned, opinions, mental models, discoveries.
7. **`events_decisions`** — *Events and decisions*: pivotal conversations, commitments made, decisions and observed outcomes.
8. **`insights`** — *Patterns and personal insights*: evidence-backed cross-episode observations (recurring blockers, energy cycles, evolving priorities).
9. **`open_loops`** — *Open loops and commitments*: unfinished plans, promises, unanswered questions, pending decisions, follow-ups.

---

## 4. Metadata Envelope Schema (Foundational Contract)

Every L2 memory unit (episodic, semantic, insight, open loop, or profile record) carries a compact **Metadata Envelope** in L1.

- **Critical separation:** `importance` and `confidence` are independent axes (`importance = 0.95` can still have `confidence = 0.55` if unverified or inferred).
- **Navigation rule:** `summary` is a compact indexing handle, never a replacement for the full underlying L2 content or L0 `source_refs`.

```json
{
  "id": "mem_000124",
  "type": "episodic",
  "category": "projects",
  "subcategory": "business_decisions",
  "entities": ["project_miruo"],
  "topics": ["business_strategy", "product_direction"],

  "temporal": {
    "occurred_at": "2026-11-24T03:25:00Z",
    "recorded_at": "2026-11-24T03:25:00Z",
    "valid_until": null
  },

  "importance": 0.95,
  "confidence": 0.98,
  "sensitivity": "normal",
  "status": "active",

  "summary": "Decided to prioritize business viability.",
  "parent_id": "project_miruo",
  "source_refs": ["msg_102", "msg_103"],

  "relations": [
    {
      "type": "belongs_to",
      "target": "project_miruo"
    }
  ],

  "access_count": 4,
  "last_accessed_at": "2026-11-24T03:20:00Z",
  "last_verified_at": "2026-11-24T03:20:00Z",
  "supersedes": null,
  "summary_ref": "temp_week_2026_w48",
  "embedding_ref": "vec_000124",
  "retention_policy": "lifelong",
  "provenance_type": "explicit_statement"
}
```

### Field Definitions

- `type`: `'episodic' | 'semantic' | 'profile' | 'preference' | 'insight' | 'open_loop'`
- `status`: `'active' | 'resolved' | 'superseded' | 'archived' | 'contested'`
- `sensitivity`: `'normal' | 'private' | 'restricted'` (enforced by hard pre-ranking filters)
- `provenance_type`: `'explicit_statement' | 'observed_event' | 'ai_inference'`
- `retention_policy`: `'ephemeral' | 'session' | 'standard' | 'lifelong'`
- `relations[].type`: `'belongs_to' | 'relates_to' | 'caused_by' | 'supersedes' | 'contradicts' | 'supports'`

---

## 5. Independent Temporal Memory Tree

The Temporal Tree aggregates time independently of the 9 semantic categories:

```text
Year (Annual overview, major shifts, identity/project arc)
 └── Month (Monthly developments, key decisions, milestone progress)
      └── Week (Patterns, active threads, unresolved matters)
           └── Day (Daily digest and notable experiences)
                └── Episodes & L0 Messages (Specific conversational evidence)
```

### Temporal Node Contract

Each `TemporalNode` stores:
- `id`, `granularity`: `'day' | 'week' | 'month' | 'year'`
- `start_at`, `end_at` (ISO time range)
- `summary` (compact temporal digest)
- `topics[]`, `entities[]`, `key_decisions[]`, `open_loop_refs[]`
- `child_refs[]` (links to child temporal nodes and episode IDs)
- `evidence_refs[]` (direct pointers to pivotal L0/episode records)
- `coverage`: `{ message_count, episode_count, completeness_score }`
- `consolidation_status`: `'pending' | 'draft' | 'reconciled'`, `version`

> **Anti-Drift Rule:** Higher-level consolidation (e.g., Month from Weeks, Year from Months) **must reconcile** child summaries against pivotal underlying episodes and decision records rather than blindly summarizing summaries. This prevents semantic drift over multi-year histories.

---

## 6. Working Memory Workspace (WMW — Layer L3)

The **Working Memory Workspace** is a request-specific assembly (not a database mirror) composed of four strictly bounded components:

### Component A — Core Memory (~1K–3K tokens)
Loaded at session initialization:
- Stable identity & preferred communication profile
- Active behavioral preferences
- Current major goals & active projects
- Key ongoing relationships relevant to daily life
- High-priority unresolved open loops

### Component B — Memory Navigation Manifest (~1K–2K tokens)
Metadata-only map indicating *where* knowledge lives without loading record bodies:
- Bounded counts & descriptors per category (`identity`, `preferences`, `projects`, `relationships`, `events_decisions`, `open_loops`)
- Active entities & project handles with date spans
- Temporal node inventory (`day`, `week`, `month`, `year` coverage)
- **Pagination rule:** For large memory stores, the manifest stays paginated and query-filtered; never emit an unbounded catalog.

### Component C — Session Working Memory (~1K–2K tokens)
Continuously maintained for the active conversation:
- Current `topic` and `user_intent`
- Active `entities` and short-term references (pronouns, recent topics)
- `session_decisions[]` made during this conversation
- `unresolved_questions[]` & immediate conversational momentum

### Component D — Retrieved Memory Payload (~5K–10K tokens normal, expandable)
Dynamically populated per turn by the metadata-first retriever:
- Ranked L2 summaries & full records matching the current query
- Relevant project/entity histories or Temporal Tree digests
- Verbatim L0 evidence snippets *only* when exact wording or verification is required

---

## 7. Context Budget & 185K Ceiling Allocation (Layer L4)

We enforce a clear separation between the **hard application ceiling** and the **normal operating target**:

- **Hard Application Ceiling:** **185,000 tokens** (total input + reserved output)
- **Normal Operating Target:** **25,000 – 40,000 tokens** per standard conversational turn

| Segment | Target Budget (Normal Turn) | Notes |
| :--- | :---: | :--- |
| System Instructions (`system-prompts/MIRUO_PERSONA.md` + channel rules) | `~3,000` | Fixed behavioral constitution |
| Component A — Core Memory | `~3,000` | Compact durable user snapshot |
| Component B — Navigation Manifest | `~2,000` | Metadata-only index & pointers |
| Component C — Session Working Memory | `~2,000` | Live topic, intent, decisions, loops |
| Recent Conversation Turns (verbatim tail) | `~8,000` | Immediate conversational continuity |
| Component D — Retrieved Memories & Evidence | `~10,000` | Dynamically scaled; expands for deep recall |
| Output Token Reservation | `~8,000` | Reserved headroom for generation |
| **Total Normal Operating Footprint** | **`~36,000`** | Leaves **`~149,000` unallocated headroom** (not a target to fill) |

> **Provider Accounting Rule:** Token accounting must normalize via Gemini's provider token-counting / limit checks (`countTokens` or calibrated estimator + provider error boundaries) and adapt cleanly when reasoning tokens or cached tokens are present.

---

## 8. Metadata-First Retrieval & Scoring Pipeline

```text
USER MESSAGE / UTTERANCE
        │
        ▼
1. QUERY UNDERSTANDING (intent, entities, time range, query type, topics)
        │
        ▼
2. HARD FILTERS (permissions, sensitivity, retention, active vs superseded)
        │
        ▼
3. L1 INDEX NAVIGATION (select matching categories, entities, temporal nodes)
        │
        ▼
4. SUMMARY RETRIEVAL (load L2 summaries & metadata envelopes)
        │
        ▼
5. EVIDENCE ESCALATION CHECK ── YES ──▶ Load L2 Episodes + L0 Original Messages
        │ NO
        ▼
6. MULTI-FACTOR RANKING & VERIFICATION
        │
        ▼
7. DEDUPLICATION & BUDGET PACKING (Component D within remaining L4 budget)
        │
        ▼
8. TRACE LOGGING + FOREGROUND INFERENCE (MIRUO Chat / Live Voice)
```

### Multi-Factor Relevance Score

Each candidate memory $m$ for query $q$ is scored as:

$$S(m, q) = w_r R + w_t T + w_i I + w_c C + w_f F$$

Where:
- $R$: Semantic & lexical relevance (topics, entities, text match, optional embedding similarity)
- $T$: Temporal relevance (alignment with explicit or implied date/window in $q$)
- $I$: Importance (`metadata.importance`)
- $C$: Confidence & source reliability (`metadata.confidence` + `provenance_type` weight)
- $F$: Freshness / recency decay (`last_verified_at` / `occurred_at`)

**Query-Adaptive Weight Profiles:**
- *Historical / timeline recall*: elevates $T$ (temporal accuracy) and $C$ (verified provenance).
- *Preference / personal habit query*: elevates $F$ (freshness / non-superseded validity) and $I$.
- *Project / decision continuity*: elevates $R$ (entity/project match), $I$, and active status.
- *Casual banter / emotional moment*: minimizes heavy payload, keeps Core + Session WM lightweight so speed and natural flow win.

---

## 9. Memory Intelligence Workforce & Central Controller

Seven specialized under-the-hood workers generate **structured proposals**; only the **Memory Controller** commits changes atomically:

| Worker | Primary Responsibility | Output Proposal |
| :--- | :--- | :--- |
| **1. Experience Extractor** | Extracts candidate facts, decisions, events, and episodes from raw turns/transcripts | `EpisodeProposal[]`, `CandidateRecord[]` |
| **2. Taxonomy Manager** | Assigns one of the 9 controlled categories, subcategory, entities, and topic tags | `TaxonomyAssignment` |
| **3. Metadata Manager** | Builds/updates metadata envelopes, cross-record `relations`, and `supersedes` chains | `MetadataPatch` |
| **4. Consolidation Manager** | Builds and reconciles Day → Week → Month → Year temporal summaries against source episodes | `TemporalNodeProposal` |
| **5. Knowledge Synthesizer** | Distills cross-episode patterns (`insights`), updates Core Memory & profile truths | `SynthesisProposal` |
| **6. Memory Retriever** | Executes metadata-first navigation, scoring, evidence escalation, and Component D packing | `RetrievalResult + RetrievalTrace` |
| **7. Integrity Auditor** | Detects contradictions, duplicate records, stale open loops, and dangling `source_refs` | `AuditFinding[]` |

### Controller Guarantees
- **Single-writer transactional semantics**: Workers can execute concurrently without overwriting one another; the **Memory Controller** merges, validates schemas, resolves conflicts, updates `version` / `supersedes`, and persists L0/L1/L2 atomically.
- **Model Routing Alignment**: Background workers reuse `TieredRateAwareRouter` (`CHAT_TIER_MODELS` 500-RPD Flash Lite priority) so background cognition never starves foreground responsiveness.
- **Server + Client Persistence Strategy (Vercel-compatible)**: Designed behind a clean `MemoryStoreAdapter` storage interface so L0/L1/L2 state can live cleanly in durable browser/client storage (IndexedDB / signed sync envelope) and/or server-backed persistence without breaking stateless Vercel serverless execution.

---

## 10. Foundational Contracts to Specify Before Coding Workers

Per architectural recommendation, implementation begins by locking the foundational contracts and storage/retrieval core *before* wiring autonomous background LLM workers:

1. Controlled taxonomy enums & deterministic ID formats (`msg_*`, `ep_*`, `mem_*`, `ent_*`, `temp_*`, `trace_*`).
2. `MemoryRecord`, `MetadataEnvelope`, `TemporalNode`, and `ExperienceRecord` TypeScript schemas + validation.
3. `WorkingMemoryWorkspace` (Components A–D) and `ContextBudgetAllocation` (`185K` ceiling / `25K–40K` target).
4. `RetrievalQuery`, `RetrievalTrace`, and adaptive scoring engine $S(m,q)$.
5. `MemoryStoreAdapter` & transactional `MemoryController` mutations (create, supersede, touch access metrics, audit).
6. Background worker interfaces & non-blocking pipeline hooks for Chat (`/api/chat`) and Live Voice (`/live` & `/api/live-token`).
