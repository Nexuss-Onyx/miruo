<p align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="MIRUO" />
</p>

<h1 align="center">MIRUO</h1>

<p align="center">
  <em>"Memory is not context."</em>
</p>

## Why

Conventional software treats conversation as either disposable or flat. Sessions reset when a window closes, or raw transcripts accumulate until active reasoning drowns in its own history.

MIRUO is shaped around a single continuous conversation across text, voice, and ambient audio. For continuity to hold over time without eroding coherence, long-term memory cannot occupy the same plane as active inference. History must organize itself quietly underneath while each turn receives only what the moment requires.

## How It Differs

- **Dual-Intelligence Separation** — Conversational presence and memory cognition run as independent loops. The foreground voice responds naturally without referencing internal state; background workers inspect completed turns out of band.
- **Metadata Before Content** — Retrieval navigates compact structural envelopes first to identify *where* relevant history resides, escalating to full records or verbatim source turns only when verification is required.
- **Single-Writer Provenance** — Background cognition never mutates durable memory directly. All writes pass through a transactional controller that validates schemas, binds `source_refs`, and preserves change history through explicit supersession rather than silent overwrites.
- **Understanding Separate From Recall** — Recording what happened is distinct from modeling what it means. Evolving preferences, patterns, and goals are evaluated against historical evidence separately from raw episodic logs.

## Architecture

### Dual-Intelligence Loop

Foreground inference receives a strictly bounded per-turn workspace. In parallel, completed interactions pass through an asynchronous background pipeline that extracts experiences, updates metadata, reconciles timelines, and refines personal understanding.

```text
Turn Input (Text / Voice / Listen)
  │
  ├─────────────────────────────────────────────┐
  ▼                                             ▼
Working Memory Workspace (L3)           Background Workforce
  │  Core · Manifest · Session · Recall         │  Memory Workers · PUE Evaluators
  ▼                                             ▼
Inference Context (L4)                  Single-Writer Controller
  │  Token-budgeted turn payload                │  Validate · Supersede · Commit
  ▼                                             ▼
Foreground Presence                     Persistent Store (L0 / L1 / L2)
```

### Five-Layer Memory Hierarchy

Durable memory grows across `L0–L2` independently of conversation length. On every turn, `L3` assembles a working slice from persistent state and packs `L4` within strict token discipline.

| Layer | Name | Persistence | Role |
| :--- | :--- | :--- | :--- |
| **L0** | Experience Archive | Persistent | Immutable log of original messages, voice transcripts, timestamps, and attachment metadata. Never loaded wholesale; accessed only via targeted `source_refs`. |
| **L1** | Memory Index | Persistent | Metadata envelopes carrying taxonomy, entities, topics, temporal bounds, sensitivity, relations, provenance, and independent `importance` and `confidence` scores. |
| **L2** | Knowledge Hierarchy | Persistent | Structured episodic and semantic records alongside a multi-scale Temporal Tree (`day → week → month → year`). |
| **L3** | Working Memory Workspace | Per-Turn | Dynamic four-part workspace: Core Memory, Navigation Manifest, Session State, and Retrieved Payload. |
| **L4** | Inference Context | Ephemeral | Bounded turn payload combining persona instructions, recent verbatim turns, workspace slices, and generation headroom. |

### Orthogonal Semantic & Temporal Axes

Subject matter and chronology are indexed independently so recurring themes and time-bounded recall reinforce one another without hierarchy lock-in:

- **Controlled Semantic Taxonomy** — Nine fixed categories (`identity`, `preferences`, `goals`, `projects`, `relationships`, `knowledge`, `events_decisions`, `insights`, `open_loops`), while normalized entities, topics, and typed graph relations (`belongs_to`, `relates_to`, `caused_by`, `supersedes`, `contradicts`, `supports`) expand underneath.
- **Anti-Drift Temporal Tree** — Aggregates digests across `day`, `week`, `month`, and `year` nodes. Higher-level consolidation reconciles child summaries directly against pivotal underlying episodes (`evidence_refs`) rather than compressing summaries alone.

### Working Memory & Token Discipline

A large context window is treated as an upper limit, not space to fill. Standard turns target `25,000–40,000` tokens (`~36,000` nominal allocation) inside a `185,000`-token ceiling:

| Segment | Target Budget | Purpose |
| :--- | :---: | :--- |
| Persona & Channel Rules | `~3,000` | Conversational baseline and modality bounds |
| **A.** Core Memory | `~3,000` | Stable profile summary, active goals, projects, relationships, priority loops |
| **B.** Navigation Manifest | `~2,000` | Metadata-only map of category counts, active entities, and temporal coverage |
| **C.** Session State | `~2,000` | Active topic, user intent, in-session decisions, and short-term references |
| Recent Verbatim Tail | `~8,000` | Immediate conversational continuity |
| **D.** Retrieved Payload | `~10,000` | Ranked `L2` records and escalated `L0` evidence (expands up to `48,000` for deep recall) |
| Output Reservation | `~8,000` | Headroom reserved for response generation |

### Metadata-First Retrieval

Memory lookup follows a staged pipeline rather than flat similarity matching:

1. **Query Understanding** — Classifies intent, entities, topics, and implied time windows across six query profiles (`historical`, `preference`, `project_decision`, `open_loop_check`, `casual_banter`, `general`).
2. **Hard Filtering** — Enforces sensitivity bounds, active lifecycle status, retention rules, and temporal windows before scoring begins.
3. **Index Navigation & Evidence Escalation** — Scans `L1` envelopes first, fetches targeted `L2` digests, and escalates to verbatim `L0` records only when exact wording or verification is required.
4. **Adaptive Multi-Factor Scoring** — Ranks candidates across relevance, temporal alignment, importance, confidence, and freshness with weights shifted by query profile, recording every selection decision in an internal retrieval trace.

### Background Cognitive Workforce

Seven specialized workers generate typed proposals that only the central **Memory Controller** may validate and commit:

| Worker | Responsibility |
| :--- | :--- |
| **Experience Extractor** | Identifies candidate facts, decisions, events, and episodes from completed turns |
| **Taxonomy Manager** | Assigns controlled categories, subcategories, entities, and topic tags |
| **Metadata Manager** | Updates envelopes, typed cross-record relations, and `supersedes` chains |
| **Consolidation Manager** | Builds and reconciles `day → week → month → year` nodes against source episodes |
| **Knowledge Synthesizer** | Distills cross-episode insights and refreshes durable Core Memory |
| **Retriever Planner** | Plans structured queries, categories, and evidence escalation cues |
| **Integrity Auditor** | Detects contradictions, duplicates, stale open loops, and broken references |

### Personal Understanding Engine

Layered alongside episodic memory, the Personal Understanding Engine maintains a structured model of the individual across seven dimensions (`identity`, `behavioral_patterns`, `goals_motivations`, `preferences`, `relationships`, `life_context`, `self_reflection`) without duplicating raw `L0` archives.

Each assertion separates epistemic origin (`explicit`, `inferred`, `user_confirmed`, `user_corrected`) from lifecycle status (`candidate`, `active`, `uncertain`, `superseded`, `rejected`, `expired`). Candidate interpretations are weighed against supporting and contradicting historical evidence (`supported`, `partially_supported`, `contradicted`, `refined`, `duplicate`, `insufficient_evidence`) before a single-writer profile manager commits revisions.

### Spoken Audio Memory

Ambient and long-form listening (`meeting`, `lecture`, `conversation`, `other`) separates recording preservation from incremental processing across five levels:

```text
Audio Segments ─▶ Transcript Passages ─▶ Contextual Chunks ─▶ Structured Chunk Memory ─▶ Session Memory
```

Captured audio remains isolated from transcription or structuring failures, allowing completed sessions to re-enter the same metadata-first retrieval loop as written conversation.
