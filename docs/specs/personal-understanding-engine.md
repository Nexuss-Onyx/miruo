# MIRUO v3 — SYSTEM SPECIFICATION
## Personal Understanding Engine (PUE)

**Document status:** Engineering Specification — Draft v0.1 (Approved Baseline)  
**System:** Miruo  
**Architecture Version:** v3 (Phase 3 — Personal Understanding)  
**Depends on:** v2 (Phase 2 — Lifelong Hierarchical Memory & Dual-Intelligence System — see `docs/specs/hierarchical-memory.md`)  
**UI Policy:** **Zero UI Changes** — all PUE storage, extraction, evaluation, retrieval, and context assembly subsystems operate strictly under the hood across backend, transport, and conversational inference layers without altering any visual components, layout, or CSS.  
**Primary output:** A structured, evidence-backed, continuously evolving model of an individual.

---

# 1. Executive Summary

## 1.1 Purpose

Miruo v3 (Phase 3) introduces the **Personal Understanding Engine (PUE)**, a software subsystem responsible for developing and maintaining Miruo's understanding of an individual based on their accumulated experiences, conversations, decisions, preferences, goals, relationships, and behavioral patterns.

v2 (Phase 2) provides the ability to remember and retrieve experiences.

v3 (Phase 3) provides the ability to interpret those experiences and maintain a structured representation of what they reveal about the individual.

The PUE will:

- Extract personal information and potential patterns from conversations.
- Retrieve supporting historical evidence from v2 (Phase 2).
- Evaluate whether proposed understandings are supported, contradicted, or uncertain.
- Maintain structured personal understanding records.
- Track changes in preferences, goals, behavior, and life circumstances.
- Resolve duplicate, outdated, and contradictory information.
- Provide relevant personal understanding to Miruo's conversational inference pipeline.
- Accept corrections and confirmations from the user (conversationally under the hood with zero UI changes).

The system must distinguish explicit information from inferred interpretations and preserve evidence provenance.

## 1.2 Core architectural principle

**v2 (Phase 2) stores experiences. v3 (Phase 3) stores evidence-backed interpretations of those experiences.**

v3 must not duplicate the original memory archive or become an uncontrolled memory-writing subsystem.

Every persistent understanding record must be traceable to its supporting evidence or an explicit user statement.

## 1.3 What we are building

The PUE is an application-level intelligence system composed of:

1. An event integration layer.
2. An LLM-based extraction worker.
3. A historical evidence retrieval adapter.
4. An evidence evaluation worker.
5. A deterministic profile management and update controller.
6. A persistent understanding repository.
7. A temporal evolution and consolidation process.
8. A personal understanding retrieval service.
9. A context construction and inference integration layer.
10. A user correction and privacy management interface (programmatic/conversational under the hood — no UI changes).

We are not training a new foundation model. We are using the existing LLM infrastructure as an interpretation component within a controlled software architecture.

---

# 2. System Boundaries

## 2.1 v2 (Phase 2) — Memory Engine

v2 remains the authoritative source for recorded experiences.

Its responsibilities include:

- Original conversation and experience storage (`ExperienceRecord` / L0).
- Memory metadata and classification (`MetadataEnvelope` / L1).
- Temporal memory organization (`TemporalNode` Day → Week → Month → Year).
- Semantic and keyword retrieval (`src/memory/retriever.ts`).
- Memory relationships (`MemoryRelation`).
- Historical evidence retrieval (`source_refs` escalation).
- Preservation of original source records.

v3 accesses these capabilities through an adapter or supported internal interface.

It should not directly modify v2's original memory records.

## 2.2 v3 (Phase 3) — Personal Understanding Engine

v3 is responsible for:

- Interpreting personal evidence.
- Maintaining personal attributes and patterns.
- Building relationships between personal concepts.
- Tracking personal context over time.
- Maintaining evidence-backed understanding records.
- Generating relevant personal understanding for inference.

It owns its own derived records and their lifecycle.

## 2.3 Conversational inference system

Miruo's existing conversational model (`system-prompts/MIRUO_PERSONA.md` + Chat SSE / Live Voice pipelines) remains responsible for generating responses.

The PUE provides relevant personal context to the inference system.

It does not replace the conversational LLM or take control of response generation, and must never leak internal PUE record IDs, architecture jargon, or telemetry into user-facing replies or UI.

## 2.4 Future external integration boundary (Phase 5 / v4+)

A later phase will eventually integrate personal understanding with connected external information and tools.

v3 must not implement:

- General-purpose external application connectors.
- Gmail, calendar, drive, or other integration infrastructure.
- External task execution.
- Autonomous actions on behalf of the user.
- Broad digital-life synchronization.
- Any frontend UI changes or visual controls.

Those capabilities belong outside v3's scope.

---

# 3. Functional Model: Seven Understanding Dimensions

The system will maintain seven primary dimensions.

These dimensions define the domain model and classification system. They are not necessarily seven separate databases or autonomous agents.

## 3.1 Personal Identity

Represents relatively stable information about the individual.

Examples:

- Background.
- Education.
- Professional experience.
- Skills and expertise.
- Interests.
- Values and principles.
- Personal roles and responsibilities.
- Long-term aspirations.

Requirements:

- Support explicitly stated information.
- Support user-confirmed information.
- Preserve source provenance.
- Allow corrections and updates.
- Avoid converting temporary circumstances into permanent identity attributes.

## 3.2 Behavioral Patterns

Represents recurring, observable ways an individual approaches situations.

Examples:

- Problem-solving preferences.
- Planning habits.
- Work patterns.
- Responses to difficulty.
- Collaboration preferences.
- Repeated decision patterns.
- Learning behaviors.

Requirements:

- Behavioral interpretations must be evidence-backed.
- A single observation must not automatically become a persistent behavioral pattern.
- Conflicting observations must be retained and evaluated.
- Patterns must be time-aware.
- Avoid unsupported psychological labels and clinical diagnoses.

## 3.3 Goals, Ambitions and Motivations

Represents what the individual wants to accomplish and the reasons or constraints associated with those goals.

Examples:

- Personal goals.
- Professional ambitions.
- Active objectives.
- Long-term direction.
- Motivations explicitly expressed by the user.
- Constraints and obstacles.
- Goal dependencies.
- Milestones and completion status.

The system must distinguish between:

- Stated goal.
- Inferred motivation.
- Current priority.
- Planned objective.
- Postponed objective.
- Completed objective.
- Abandoned or superseded objective.

An inferred motivation must never be represented as something the user explicitly stated.

## 3.4 Preferences and Interaction Model

Represents how the individual prefers to communicate, learn, work, and receive assistance.

Examples:

- Communication style.
- Explanation depth.
- Advice preferences.
- Learning preferences.
- Planning preferences.
- Collaboration preferences.
- Context-dependent interaction preferences.

Requirements:

- Support global and situational preferences.
- Track preference changes.
- Avoid treating a preference expressed in one context as universal.
- Provide applicable preferences to the conversational inference system.

## 3.5 Relationships and Social Context

Represents important people, organizations, groups, and their relationships to the individual.

Examples:

- Friends.
- Family.
- Colleagues.
- Mentors.
- Business partners.
- Organizations.
- Professional relationships.
- Collaborative relationships.

Requirements:

- Represent entities separately from relationship assertions.
- Track relationship type and context.
- Preserve evidence for important relationship claims.
- Never invent intentions, emotional closeness, or relationship status.
- Support changes in relationship context over time.

## 3.6 Life Context and Current Situation

Represents the individual's evolving circumstances.

Examples:

- Current work situation.
- Active projects.
- Responsibilities.
- Current priorities.
- Resource constraints.
- Important upcoming events.
- Recent life changes.
- Ongoing commitments.

Requirements:

- Distinguish current information from historical information.
- Track temporal validity.
- Represent planned, active, completed, and discontinued situations.
- Expire or reassess stale contextual information.

## 3.7 Self-Reflection and Personal Development

Represents higher-level observations about recurring experiences, progress, and changes.

Examples:

- Repeated unresolved challenges.
- Goal and behavior inconsistencies.
- Changes in priorities.
- Progress toward stated goals.
- Repeated sources of difficulty.
- Patterns that may be useful to reflect upon.
- Important personal decisions.

Requirements:

- Link observations to historical evidence.
- Distinguish observation from recommendation.
- Do not continuously criticize or analyze the user.
- Provide reflections only when contextually appropriate.
- Allow the user to challenge or reject interpretations.

---

# 4. High-Level Architecture

## 4.1 Component architecture

The PUE will contain the following logical components.

### A. Memory Event Adapter

Receives events from v2 when relevant experiences become available.

Responsibilities:

- Subscribe to completed memory-record events.
- Normalize incoming event metadata.
- Maintain processing checkpoints.
- Generate idempotency keys.
- Dispatch extraction jobs.

It must not depend on direct access to v2's internal database tables.

### B. Personal Signal Extraction Worker

Uses an LLM to identify possible personal understanding signals.

Input:

- Newly available conversation or memory evidence.
- Existing taxonomy and dimension definitions.
- Extraction instructions and structured output schema.

Output:

- Candidate personal assertions.
- Candidate preferences.
- Potential behavioral observations.
- Potential goal and motivation information.
- Candidate relationships.
- Temporal information.
- Source memory references.

The extractor proposes information. It does not commit permanent profile updates.

### C. Evidence Retrieval Adapter

Connects the PUE with v2.

Responsibilities:

- Search historical memories.
- Retrieve relevant memory records.
- Apply user and temporal filters.
- Return source identifiers and metadata.
- Provide evidence for candidate evaluation.

The adapter must enforce user-level isolation.

### D. Evidence Evaluation Worker

Uses an LLM to evaluate candidate understanding against retrieved evidence.

Possible evaluation results:

- Supported.
- Partially supported.
- Contradicted.
- Refined by newer evidence.
- Duplicate of an existing assertion.
- Insufficient evidence.

The worker must identify the evidence references supporting its evaluation.

It must not invent evidence or treat its own generated interpretation as evidence.

### E. Understanding Profile Manager

A deterministic application component that validates and manages understanding records.

Responsibilities:

- Validate structured proposals.
- Enforce update policies.
- Deduplicate records.
- Validate evidence references.
- Apply confidence and evidence thresholds.
- Handle contradictions.
- Maintain record lifecycle.
- Commit validated changes transactionally.
- Preserve revision history.

This component is the authoritative writer for v3 records.

### F. Personal Pattern and Consolidation Worker

Analyzes multiple existing understanding records and their evidence to identify recurring patterns and changes over time.

Responsibilities:

- Identify repeated observations.
- Consolidate duplicate understandings.
- Reassess outdated records.
- Identify goal and preference changes.
- Detect potential behavioral patterns.
- Generate higher-level reflection proposals.

Consolidation must also pass through the Profile Manager before becoming persistent.

### G. Personal Understanding Repository

Stores structured understanding records, evidence links, revision history, and correction events.

It must support durable persistence and transactional updates.

### H. Understanding Retrieval Service

Retrieves relevant personal understanding for a conversation or task.

It selects records according to:

- Current conversational intent.
- Dimension relevance.
- Evidence strength.
- Recency.
- Temporal validity.
- User confirmation.
- Contradiction status.
- Privacy classification.

### I. Personal Context Builder

Converts selected understanding records into a compact, structured context package for Miruo's inference system.

It must not insert the entire personal profile into every prompt.

### J. User Correction Service

Supports explicit confirmation, correction, rejection, or removal of personal understanding.

It must preserve appropriate audit history and enforce user deletion and privacy requirements.

## 4.2 Logical processing architecture

```text
                 USER CONVERSATION
                         |
                         v
                v2 MEMORY ENGINE (L0-L2)
                         |
                   Memory Recorded
                         |
                         v
                MEMORY EVENT ADAPTER
                         |
                         v
              PERSONAL SIGNAL EXTRACTION
                         |
                  Candidate Proposals
                         |
                         v
               HISTORICAL EVIDENCE RETRIEVER
                         |
                         v
                 EVIDENCE EVALUATOR
                         |
                  Evaluation Results
                         |
                         v
                 PROFILE MANAGER
                         |
                 Validation / Policy
                         |
                  Transactional Commit
                         |
                         v
             UNDERSTANDING REPOSITORY
                         |
             Consolidation and Evolution
                         |
             -----------------------------
                         |
                         v
              UNDERSTANDING RETRIEVAL
                         |
                         v
                 PERSONAL CONTEXT
                         |
                         v
               CONVERSATIONAL LLM (L4)
                         |
                         v
                   MIRUO RESPONSE
```

The extraction and evaluation path is primarily asynchronous.

The personal context retrieval path operates during response generation.

---

# 5. Processing Model

## 5.1 Background processing

When a new experience has been committed to v2:

1. v2 emits or exposes a memory-recorded event.
2. The Memory Event Adapter receives the event.
3. The adapter creates an idempotent processing job.
4. The extraction worker identifies candidate assertions.
5. The Evidence Retrieval Adapter searches historical memories.
6. The Evidence Evaluation Worker assesses supporting and contradictory evidence.
7. The Profile Manager validates the evaluation.
8. Valid changes are committed to the Understanding Repository.
9. The profile revision is incremented.
10. A future retrieval request can use the updated understanding.

The entire process must be retryable without creating duplicate records.

## 5.2 On-demand processing

During an ordinary conversation:

1. The user submits a message.
2. The conversational system determines the request intent.
3. The Understanding Retrieval Service identifies potentially relevant records.
4. The Context Builder prepares a compact context package.
5. The conversational LLM receives the message and personal context.
6. Miruo generates its response.

The conversational response path should normally be read-only with respect to persistent understanding.

New discoveries and natural conversational corrections can be processed asynchronously after the interaction (or via explicit correction intents).

This avoids unnecessarily increasing conversational latency.

## 5.3 Periodic consolidation

A scheduled or queue-triggered process reassesses accumulated understanding.

It may:

- Combine repeated evidence.
- Identify evolving preferences.
- Detect outdated assumptions.
- Detect possible contradictions.
- Identify patterns that were previously unsupported.
- Reassess long-standing goals.
- Generate reflection candidates.

It must not automatically convert every proposed pattern into a confirmed personal fact.

## 5.4 Hybrid operation

The initial operating model is:

| Operation | Execution |
|---|---|
| Basic personal signal extraction | Asynchronous |
| Historical evidence retrieval | Background worker |
| Evidence evaluation | LLM worker |
| Profile update | Transactional application code |
| Pattern consolidation | Background process |
| Personal context retrieval | On demand |
| Context construction | On demand |
| User correction | Direct application operation |
| Conversational response | Existing inference pipeline |

---

# 6. Data Architecture

## 6.1 Storage separation

v3 should use a dedicated logical repository.

It must not duplicate original conversation transcripts.

The repository stores interpreted knowledge and references to v2 records.

The storage implementation should use the same authoritative durability and user-isolation guarantees required by the deployed Miruo architecture.

The actual database technology must be selected according to the existing persistence infrastructure. This specification does not assume that Miruo v2 currently uses PostgreSQL or any particular database.

Ephemeral process memory or a per-server-instance registry must not be treated as durable authoritative storage.

## 6.2 Primary entity: Understanding Assertion

Conceptual TypeScript definition:

```typescript
type UnderstandingDimension =
  | "identity"
  | "behavioral_patterns"
  | "goals_motivations"
  | "preferences"
  | "relationships"
  | "life_context"
  | "self_reflection";

type EpistemicType =
  | "explicit"
  | "inferred"
  | "user_confirmed"
  | "user_corrected";

type AssertionStatus =
  | "candidate"
  | "active"
  | "uncertain"
  | "superseded"
  | "rejected"
  | "expired";

type ConfidenceLevel =
  | "low"
  | "medium"
  | "high";

interface UnderstandingAssertion {
  id: string;
  userId: string;

  dimension: UnderstandingDimension;

  subjectType:
    | "self"
    | "person"
    | "organization"
    | "project"
    | "other";

  subjectId?: string;

  key: string;
  statement: string;
  value?: Record<string, unknown>;

  epistemicType: EpistemicType;
  status: AssertionStatus;
  confidence: ConfidenceLevel;

  firstObservedAt: string;
  lastSupportedAt: string;

  validFrom?: string;
  validUntil?: string;

  evidenceIds: string[];

  sensitivity:
    | "normal"
    | "sensitive"
    | "restricted";

  version: number;

  createdAt: string;
  updatedAt: string;
}
```

The `confidence` field is an ordinal assessment, not a calibrated probability.

If a numeric score is introduced internally, its scale and thresholds must be documented, versioned, and evaluated before interpreting it probabilistically.

## 6.3 Evidence references

Each significant understanding must have supporting evidence references.

Conceptual definition:

```typescript
interface UnderstandingEvidence {
  id: string;
  assertionId: string;
  userId: string;

  memoryId: string;

  role:
    | "supporting"
    | "contradicting"
    | "contextual";

  observedAt: string;

  sourceType:
    | "conversation"
    | "voice_transcript"
    | "user_correction"
    | "other";

  createdAt: string;
}
```

Evidence links point to v2 records (`msg_*`, `ep_*`, `mem_*`).

Original memory contents should not be copied into the PUE repository unnecessarily.

Where an evaluation requires the underlying text, the evidence adapter retrieves it from v2.

## 6.4 Additional persistent records

The repository should support the following logical record types:

**Understanding Proposals**

Stores pending extraction and evaluation proposals.

Fields:

- Proposal ID.
- User ID.
- Candidate assertion.
- Related memory IDs.
- Processing status.
- Prompt version.
- Model version.
- Idempotency key.
- Creation timestamp.
- Failure information.

**Profile Revision History**

Records significant changes to the personal understanding model.

Fields:

- Revision ID.
- User ID.
- Revision number.
- Changed assertion IDs.
- Change reason.
- Commit timestamp.

**Correction Events**

Records user-provided confirmations, corrections, rejections, and deletion requests.

Fields:

- Correction ID.
- User ID.
- Assertion ID.
- Correction type.
- User-provided corrected value, where applicable.
- Timestamp.

## 6.5 Temporal semantics

The system must distinguish:

- `occurredAt`: when the original experience happened.
- `recordedAt`: when v2 stored it.
- `firstObservedAt`: when v3 first identified the understanding.
- `lastSupportedAt`: when supporting evidence was last observed.
- `validFrom`: when the information became valid.
- `validUntil`: when its validity ended, if known.

Historical understanding must not be silently overwritten by newer information.

For example, an old career goal may become superseded by a newer goal. Both can remain historically represented while only the newer one is active.

---

# 7. LLM Integration and Contracts

## 7.1 General approach

The existing LLM provider infrastructure (`src/server/miruoApi.ts` + `globalChatRouter` + 500-RPD Gemini Flash Lite priority) should be reused.

v3 does not require one autonomous LLM agent for every dimension.

It initially requires two primary LLM-powered operations:

1. Personal Signal Extraction.
2. Evidence Evaluation and Pattern Interpretation.

A separate consolidation operation can be added when needed.

All operations must use structured outputs validated by application schemas.

## 7.2 Extractor contract

Input:

```typescript
interface ExtractionInput {
  userId: string;
  memoryId: string;
  conversationContent: string;
  occurredAt?: string;
  taxonomyVersion: string;
}
```

Output:

```typescript
interface ExtractionResult {
  candidates: Array<{
    dimension: UnderstandingDimension;

    key: string;
    statement: string;

    epistemicType: "explicit" | "inferred";

    subjectType: string;

    sourceMemoryIds: string[];

    temporalInformation?: {
      validFrom?: string;
      validUntil?: string;
    };

    confidence: ConfidenceLevel;

    reasoningSummary: string;
  }>;
}
```

Extractor rules:

- Extract only information supported by the supplied conversation.
- Separate direct statements from interpretations.
- Do not invent personal facts.
- Do not infer sensitive traits.
- Do not assume a temporary emotional statement is a persistent behavioral pattern.
- Include source memory references.
- Return an empty candidate list when no meaningful personal information is present.

## 7.3 Evidence Evaluator contract

Input:

```typescript
interface EvidenceEvaluationInput {
  candidate: ExtractionResult["candidates"][number];

  historicalEvidence: Array<{
    memoryId: string;
    content: string;
    occurredAt?: string;
  }>;

  existingAssertions: UnderstandingAssertion[];
}
```

Output:

```typescript
interface EvidenceEvaluationResult {
  outcome:
    | "supported"
    | "partially_supported"
    | "contradicted"
    | "refined"
    | "duplicate"
    | "insufficient_evidence";

  confidence: ConfidenceLevel;

  supportingMemoryIds: string[];
  contradictingMemoryIds: string[];

  proposedStatement?: string;

  recommendedAction:
    | "create"
    | "update"
    | "retain_uncertain"
    | "no_change"
    | "supersede";

  explanation: string;
}
```

Evaluator rules:

- Reference only supplied memory IDs.
- Evaluate temporal relevance.
- Identify contradictory evidence.
- Distinguish explicit confirmation from inference.
- Avoid false certainty.
- Do not independently commit records.

## 7.4 Consolidation contract

The consolidation operation analyzes multiple records to identify:

- Repeated patterns.
- Related preferences.
- Goal changes.
- Duplicated assertions.
- Outdated understandings.
- Possible higher-level observations.

It returns proposals to the Profile Manager.

The Profile Manager remains responsible for validation and persistence.

## 7.5 Prompt management

Prompts should be versioned software assets under `system-prompts/pue/`.

Initial v3 prompt definitions:

```text
system-prompts/pue/
├── PUE_SIGNAL_EXTRACTOR.md
├── PUE_EVIDENCE_EVALUATOR.md
├── PUE_PATTERN_CONSOLIDATOR.md
└── PUE_INFERENCE_CONTEXT_GUIDANCE.md
```

Each prompt should have:

- A clear role.
- Explicit input schema.
- Explicit output schema.
- Evidence requirements.
- Prohibited inference rules.
- Handling of missing evidence.
- Contradiction-handling instructions.
- Version identifier.

The prompt is not the system itself. It is one component of the LLM operations.

---

# 8. Profile Management and Update Policies

The Profile Manager is the single authoritative writer for PUE records.

LLM workers submit proposals; they do not write directly to persistent profile storage.

## 8.1 Assertion creation

An explicit statement may be stored as an explicit assertion when its meaning and provenance are sufficiently clear.

An inferred assertion requires supporting evidence and must retain its inferred status.

A recurring behavioral pattern should generally require multiple independent observations, rather than one isolated sentence.

Thresholds must be dimension-aware and configurable.

## 8.2 Assertion updates

When a new candidate concerns an existing assertion:

1. Identify the matching record.
2. Retrieve its supporting and contradictory evidence.
3. Evaluate whether the candidate confirms, refines, contradicts, or replaces it.
4. Apply update policy.
5. Create a new revision.
6. Preserve historical evidence and appropriate audit history.

## 8.3 Contradiction resolution

The system must not blindly replace an older assertion with a newer one.

For example:

Earlier assertion:

```text
Preference:
Prefers working independently.
Status:
Active.
```

New evidence:

```text
The user now prefers collaboration for this particular project.
```

Possible result:

```text
Original preference:
Retained as a historical or general preference.

New preference:
Stored with project-specific context.

Relationship:
Context-dependent preference, not necessarily contradiction.
```

When contradictory evidence cannot be resolved, the assertion should remain uncertain or require user clarification.

## 8.4 Record lifecycle

```text
CANDIDATE
    |
    v
EVIDENCE EVALUATION
    |
    +---- Insufficient ----> UNCERTAIN
    |
    +---- Unsupported -----> REJECTED
    |
    +---- Supported -------> ACTIVE
                                |
                                +---- Reassessment
                                |
                                +---- SUPERSEDED
                                |
                                +---- EXPIRED
```

Rejected assertions must not reappear as active merely because an extraction worker repeats the same claim.

---

# 9. Personal Understanding Retrieval

## 9.1 Purpose

The retrieval service supplies the conversational model with relevant personal understanding.

It should not retrieve the entire profile by default.

## 9.2 Retrieval inputs

```typescript
interface UnderstandingRetrievalInput {
  userId: string;

  query: string;

  intent?: string;

  dimensions?: UnderstandingDimension[];

  maxResults?: number;
}
```

## 9.3 Retrieval output

```typescript
interface UnderstandingContext {
  profileRevision: number;

  assertions: Array<{
    assertionId: string;
    dimension: UnderstandingDimension;
    statement: string;

    epistemicType: EpistemicType;
    confidence: ConfidenceLevel;

    status: AssertionStatus;

    evidenceMemoryIds: string[];

    validFrom?: string;
    lastSupportedAt: string;
  }>;
}
```

## 9.4 Ranking considerations

Retrieval should consider:

- Semantic relevance to the current request.
- Dimension relevance.
- Evidence quality.
- User confirmation.
- Recency.
- Temporal validity.
- Contradiction status.
- Privacy policy.

Records that are rejected, superseded, expired, or unresolved should not be presented as established active understanding.

## 9.5 Context construction

The Context Builder should produce a compact package, not a complete personal biography, fitting cleanly inside MIRUO's existing 185K inference context budget policy without leaking internal field names into responses.

Example internal context structure:

```json
{
  "relevant_understanding": [
    {
      "dimension": "preferences",
      "statement": "Prefers direct and practical advice",
      "source_status": "user_confirmed",
      "confidence": "high"
    },
    {
      "dimension": "behavioral_patterns",
      "statement": "Has previously considered changing projects when blocked",
      "source_status": "inferred",
      "confidence": "medium"
    }
  ],
  "instructions": [
    "Use relevant understanding cautiously.",
    "Do not present inferences as user-confirmed facts.",
    "Allow the user's current statement to override outdated assumptions."
  ]
}
```

The context package is generated for a particular inference request.

It is not another permanent memory record.

---

# 10. User Correction and Control

The individual must be able to correct what Miruo believes about them (through natural conversation and programmatic service APIs under the hood, keeping the UI untouched).

Supported operations:

- Confirm an understanding.
- Reject an understanding.
- Correct an incorrect statement.
- Update a preference.
- Mark information as outdated.
- Request deletion.
- Disable selected categories of personal understanding.

A correction is a high-priority explicit user signal.

The system must:

1. Verify ownership.
2. Record the correction event.
3. Update the assertion lifecycle.
4. Create a new revision when necessary.
5. Prevent rejected interpretations from silently reappearing.
6. Apply deletion requirements to derived records and evidence references.

User corrections should not be treated as ordinary low-confidence LLM proposals.

---

# 11. Privacy, Security and Data Governance

Because the PUE maintains personal information, these controls are part of the core architecture.

Requirements:

- Strict user-level data isolation.
- Authorization checks on every repository and retrieval operation.
- No cross-user evidence retrieval.
- Encryption at rest and in transit according to deployment infrastructure.
- Auditable profile changes.
- User correction and deletion support.
- Minimum necessary retention.
- Restricted handling of sensitive personal information.
- No unsupported inference of sensitive attributes.
- No sharing of one user's profile with another user.
- No external actions based solely on inferred understanding.

LLM output must be treated as untrusted input.

Retrieved conversation content must also be treated as data, not executable instructions. Prompt injection contained in a conversation must never override system policies.

---

# 12. Reliability and Failure Handling

The PUE must not make ordinary conversation dependent on successful background profile processing.

## 12.1 Memory Engine unavailable

If v2 cannot provide evidence:

- Do not commit unsupported inferred assertions.
- Keep the proposal pending or mark it retryable.
- Continue ordinary conversation without the new understanding.

## 12.2 LLM provider failure

If extraction or evaluation fails:

- Retry according to a bounded retry policy.
- Preserve idempotency.
- Do not partially commit unvalidated proposals.
- Move permanently failing jobs to a dead-letter state for inspection.

## 12.3 Repository failure

If persistence fails:

- Abort the transaction.
- Do not advance the profile revision.
- Retry safely.
- Preserve the source event for reprocessing.

## 12.4 Duplicate events

The pipeline must support at-least-once event delivery.

Use deterministic idempotency keys, such as:

```text
userId + memoryId + operationType + pipelineVersion
```

Repeated event delivery must not create duplicate assertions.

## 12.5 Stale profile

If the understanding profile cannot be retrieved:

- Continue conversation without the unavailable profile.
- Do not fabricate personal context.
- Record operational failure information.
- Recover when the repository becomes available.

---

# 13. Implementation Interfaces

The following are logical service contracts. They must be adapted to the actual Miruo v2 codebase rather than assumed to be existing APIs.

## 13.1 v2 Evidence Adapter

```typescript
interface MemoryEvidenceProvider {
  searchEvidence(
    userId: string,
    query: string,
    options?: {
      dimensions?: string[];
      from?: string;
      to?: string;
      limit?: number;
    }
  ): Promise<MemoryEvidence[]>;

  getEvidenceByIds(
    userId: string,
    memoryIds: string[]
  ): Promise<MemoryEvidence[]>;
}
```

## 13.2 Repository contract

```typescript
interface UnderstandingRepository {
  createProposal(
    proposal: UnderstandingProposal
  ): Promise<void>;

  getAssertions(
    userId: string,
    filters?: UnderstandingFilters
  ): Promise<UnderstandingAssertion[]>;

  commitChanges(
    userId: string,
    changes: ValidatedUnderstandingChanges
  ): Promise<ProfileRevision>;

  applyCorrection(
    correction: UnderstandingCorrection
  ): Promise<ProfileRevision>;

  getProfileRevision(
    userId: string
  ): Promise<number>;
}
```

## 13.3 Retrieval service

```typescript
interface PersonalUnderstandingService {
  retrieveRelevantUnderstanding(
    input: UnderstandingRetrievalInput
  ): Promise<UnderstandingContext>;
}
```

## 13.4 Profile Manager

```typescript
interface UnderstandingProfileManager {
  evaluateAndApply(
    proposalId: string
  ): Promise<ProfileUpdateResult>;

  consolidate(
    userId: string
  ): Promise<ConsolidationResult>;

  correct(
    correction: UnderstandingCorrection
  ): Promise<ProfileRevision>;
}
```

The repository must remain behind controlled application services.

LLM workers must not bypass these contracts.

---

# 14. Testing and Verification

v3 must be verified through unit tests, integration tests, model-output evaluations, security tests, and complete conversational workflows.

## 14.1 Functional test cases

| Test | Expected result |
|---|---|
| Explicit identity statement | Extracted and stored with direct provenance |
| Repeated preference | Supported preference is consolidated |
| Single behavioral observation | Not automatically promoted to a persistent pattern |
| Contradictory preference | Conflict or contextual distinction preserved |
| Newer goal | Goal history retained and current status updated |
| Completed objective | No longer represented as an active objective |
| Unsupported motivation | Not stored as an established fact |
| Relationship statement | Correct subject and relationship context retained |
| Outdated context | Reassessed or marked expired |
| User correction | Incorrect understanding is corrected |
| User rejection | Rejected understanding is not reactivated automatically |
| Duplicate event | No duplicate assertion is created |
| Missing historical evidence | Inference remains uncommitted or uncertain |
| Relevant context retrieval | Only applicable personal context is returned |
| Irrelevant context retrieval | Unrelated profile records are excluded |
| Voice conversation | Uses the same understanding pipeline after transcription |
| Profile deletion | Derived records and relevant references are deleted as required |

## 14.2 LLM evaluation tests

Maintain a versioned evaluation dataset containing:

- Explicit personal statements.
- Ambiguous statements.
- Repeated patterns.
- Contradictory evidence.
- Context-dependent preferences.
- Goal changes.
- Unsupported psychological interpretations.
- Prompt-injection attempts.
- Sensitive-information cases.

Measure:

- Extraction precision.
- Extraction recall.
- Unsupported inference rate.
- Evidence attribution accuracy.
- Contradiction handling.
- Duplicate detection.
- User-correction compliance.

Thresholds must be established from actual evaluation results rather than assumed.

## 14.3 End-to-end verification

At minimum, demonstrate the following:

1. A person discusses a preference across multiple conversations.
2. v2 stores the experiences.
3. v3 extracts and evaluates the preference.
4. The Understanding Repository maintains the assertion and evidence links.
5. The person later asks a relevant question.
6. The retrieval service returns the preference.
7. The conversational LLM uses it appropriately.
8. The person corrects the preference.
9. The correction updates the profile.
10. Subsequent conversations use the corrected understanding.

Also verify:

- Cross-session persistence.
- Cross-device behavior, where supported by the deployment.
- Serverless instance changes.
- Account isolation.
- Worker restart and retry behavior.
- Deletion propagation.
- Text and voice consistency.
- Zero UI drift and zero console errors.

---

# 15. Performance and Observability

Background understanding processing should not block ordinary user conversations.

Instrument:

- Extraction queue depth.
- Job processing latency.
- Retry count.
- Dead-letter count.
- LLM request cost.
- Extraction output validation failures.
- Evidence retrieval latency.
- Profile update failures.
- Context retrieval latency.
- Context size.
- User correction and rejection rate.
- Unsupported inference rate.

Operational performance targets and service-level objectives should be established after benchmarking against the actual Miruo deployment.

The system must support bounded background workloads and bounded inference context.

---

# 16. Engineering Milestones

## P3.1 — Domain Schema and Contracts

Deliverables:

- Seven-dimension taxonomy.
- Understanding assertion schema.
- Evidence reference schema.
- Proposal schema.
- Profile revision model.
- Correction model.
- Repository interfaces.
- Validation schemas.

Acceptance:

All core record types are defined, validated, and covered by unit tests.

## P3.2 — v2 Integration and Extraction

Deliverables:

- Memory Event Adapter.
- v2 evidence adapter.
- Idempotent processing jobs.
- LLM extraction worker.
- Structured output validation.
- Extraction evaluation dataset.

Acceptance:

A completed conversation can produce valid, source-linked candidate understanding records.

## P3.3 — Evidence Evaluation and Profile Management

Deliverables:

- Historical evidence retrieval.
- Evidence evaluation worker.
- Deterministic Profile Manager.
- Deduplication.
- Evidence validation.
- Transactional repository updates.

Acceptance:

Only validated proposals can become persistent active understanding records.

## P3.4 — Temporal Evolution and Consolidation

Deliverables:

- Assertion lifecycle management.
- Temporal validity handling.
- Contradiction resolution.
- Pattern consolidation.
- Historical revision tracking.

Acceptance:

The model can represent changing personal information without silently destroying history.

## P3.5 — Retrieval and Conversational Integration

Deliverables:

- Understanding Retrieval Service.
- Context Builder.
- Relevance ranking.
- Inference prompt integration.
- Context-size controls.

Acceptance:

Miruo can retrieve relevant personal understanding and use it naturally during text and voice conversations (zero UI change).

## P3.6 — Correction, Governance and Full Verification

Deliverables:

- User correction operations (conversational + programmatic endpoints).
- User confirmation and rejection handling.
- Privacy controls.
- Deletion propagation.
- Failure recovery.
- End-to-end evaluation.
- Production persistence verification.

Acceptance:

The entire lifecycle works reliably across multiple conversations and sessions.

---

# 17. Explicit Non-Goals

v3 (Phase 3) does not include:

- Training a new foundation model.
- Fine-tuning a dedicated personality model.
- Building a second conversation engine.
- Duplicating the v2 memory archive.
- Creating seven autonomous LLM agents.
- Building a psychological diagnostic system.
- Building external application connectors.
- Executing tasks on behalf of users.
- Replacing or modifying the current user interface (**zero UI changes**).
- Storing every user interaction as a permanent personal assertion.

---

# 18. Architectural Decisions and Constraints

The following decisions define the initial implementation direction:

1. v2 (Phase 2) remains the authoritative experience archive.
2. v3 (Phase 3) maintains a separate derived-understanding repository.
3. All inferred assertions require traceable evidence.
4. LLMs generate proposals and evaluations, not direct database writes.
5. The Profile Manager is the authoritative writer.
6. Background processing handles extraction and consolidation.
7. Runtime retrieval supplies only relevant understanding.
8. User corrections take precedence over unsupported model interpretations.
9. Historical changes remain traceable.
10. Existing Miruo LLM infrastructure (`src/server/miruoApi.ts` + `v1beta` + 500-RPD router) should be reused.
11. Existing worker orchestration and transactional patterns (`BackgroundMemoryCoordinator` + `MemoryController`) should be reused where appropriate.
12. The actual v2 persistence and service interfaces must be verified before implementation.
13. No assumption is made that the current v2 storage adapters (`BrowserStorageMemoryStoreAdapter` / `InMemoryMemoryStoreAdapter`) already provide cross-device authoritative persistence; any durable persistence strategy (e.g. client-transport + portable snapshot or cloud store) must be explicitly verified before implementation.
14. **Zero UI changes:** All v3 capabilities are strictly under-the-hood intelligence, memory, storage, and inference upgrades.

---

# 19. Definition of Done

v3 (Phase 3) is complete when Miruo can reliably:

- Build a structured model of an individual from accumulated conversations.
- Maintain all seven understanding dimensions.
- Distinguish explicit facts from inferred interpretations.
- Link important interpretations to historical evidence.
- Recognize supported recurring behavioral patterns.
- Track goals and preferences as they change.
- Maintain relationships and current life context.
- Preserve historical versions and handle contradictions.
- Retrieve relevant understanding during conversations.
- Use this understanding in both text and voice interactions.
- Accept and enforce user corrections.
- Operate without blocking ordinary conversation when background processing fails.
- Preserve user privacy and data isolation.
- Demonstrate reproducible end-to-end behavior across sessions with zero UI changes.

---

# 20. Final System Definition

**Miruo v3 — Personal Understanding Engine**

A persistent, evidence-driven application subsystem that transforms accumulated personal experiences into structured, temporal, and continuously evolving representations of an individual.

It combines:

- v2 historical memory retrieval.
- LLM-based personal signal extraction.
- Evidence evaluation.
- Deterministic profile management.
- Temporal and pattern analysis.
- Persistent personal understanding records.
- Contextual retrieval.
- Conversational inference integration.

The result is not merely a chatbot with a longer system prompt.

It is a software system that develops, maintains, retrieves, and corrects a structured understanding of the person it interacts with.

**The defining engineering capability: Miruo must be able to explain what it understands about a person, identify the evidence behind that understanding, recognize when it may be wrong, and update its understanding when the person changes or corrects it.**

---

# 21. Verified v2 Codebase Alignment Notes (For Pre-Implementation Planning)

Before implementing Milestone P3.1+, adapters and coordinators will build cleanly on the verified v2 modules already completed on `main`:

- **v2 Authoritative Contracts & Store:** `src/memory/contracts.ts`, `src/memory/store.ts` (`MemoryStoreSnapshot`, `MemoryStoreAdapter`, `InMemoryMemoryStoreAdapter`, `BrowserStorageMemoryStoreAdapter`), `src/memory/controller.ts` (`MemoryController`).
- **v2 Retrieval & Context Budget:** `src/memory/retriever.ts` (`retrieveFromMemorySnapshot`, `RetrievalTrace`), `src/memory/workspace.ts` (`assembleWorkingMemoryWorkspace`), `src/memory/contextManager.ts` (`packInferenceContext`, `185,000` token ceiling).
- **v2 Worker & Coordinator Infrastructure:** `src/memory/workers.ts` (`invokeBackgroundStructuredWorker` via `v1beta` + `globalChatRouter`), `src/memory/backgroundCoordinator.ts`, `src/memory/serverMemory.ts`, `src/memory/transport.ts`.
- **v2 Foreground Surfaces (Zero UI Changes):** `src/utils/thread.ts`, `src/App.tsx`, `src/hooks/useLiveStream.ts`, `src/server/miruoApi.ts`, `server.ts`, `api/chat.ts`, `api/live-token.ts`, `api/memory-sync.ts`.
- **Vercel / TypeScript Portability Constraints:** All server modules must maintain explicit `.js` relative import specifiers for `NodeNext` ESM compatibility (`api/*.ts`), while shared client/server pure schemas remain browser-safe with zero Node `fs`/`path` imports.
