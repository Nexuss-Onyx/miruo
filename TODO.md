# MIRUO Listen — Personal Audio Memory & Retrieval System Engineering Roadmap

> **Reference Spec:** `SPECS/Listen.md` (v1.0)  
> **Live Audio Rate-Limit Baseline:** `public/assets/aistudio/Gemini_Live_API_voice_model_rate_limits_c0bccbf3.md`  
> **Text-Out Summarization Rate-Limit Baseline:** `public/assets/aistudio/Gemini_rate_limits_by_model_ac388bd8.md`  
> **v2/v3 Baseline (Completed):** `SPECS/hiercherical-memory.md`, `SPECS/Personal_Uderstanding_Engine.md` (`src/memory/*`, `src/pue/*`)  
> **Architecture & Build Policy:** Incremental, zero-audio-loss engineering across 7 phases. Preserve MIRUO's monochrome chromium design language, keep `MIRUO_PERSONA.md` intact as the conversational constitution, and keep Vercel `api/*.ts` within the 12-function limit (`NodeNext` ESM). Every phase must pass `npx --yes tsx --test`, `vite build`, and `tsc --noEmit` before starting the next phase.

---

## Model Routing Policy

### 1. Audio Transcription (Live API — `gemini-3.5-transcribe-live` ONLY)

| Model | Endpoint | RPM | TPM | RPD | Role in Miruo Listen |
|---|---|---:|---:|---:|---|
| `gemini-3.5-transcribe-live` | `WSS BidiGenerateContent` | Unlimited | 20K | Unlimited | **Exclusive** model for all continuous live streaming transcription and persisted segment backfill (`never` use `gemini-3.5-transcribe`) |

- **20K TPM Pacing & Session Rollover:** Listen paces audio chunk streaming/backfill within a sliding `<= 20K TPM` window and rotates Live WebSocket sessions seamlessly before session limits without switching to `gemini-3.5-transcribe` or conversational dialog models.

### 2. Transcript Segmentation, Chunk Summarization & Session Synthesis (`generateContent`)

All post-transcription understanding—contextual chunk boundary detection, structured chunk summarization, session-level synthesis, and conversational Q&A over retrieved sessions—routes through `globalChatRouter` (`CHAT_TIER_MODELS` in `src/server/miruoApi.ts`):

| Tier | Model | Endpoint | RPM | TPM | RPD | Role in Miruo Listen |
|---|---|---|---:|---:|---:|---|
| 1 | `gemini-3.5-flash-lite` | `POST /v1beta/models/gemini-3.5-flash-lite:generateContent` | 15 | 250K | **500** | Primary worker for contextual segmentation, chunk summarization/structuring, and session synthesis |
| 2 | `gemini-3.1-flash-lite` | `POST /v1beta/models/gemini-3.1-flash-lite:generateContent` | 15 | 250K | **500** | Secondary high-RPD worker failover (1,000 combined RPD across Tiers 1–2) |
| 3 | `gemini-2.5-flash-lite` | `POST /v1beta/models/gemini-2.5-flash-lite:generateContent` | 10 | 250K | 20 | Tertiary lite failover |
| 4 | `gemini-3.8-flash` | `POST /v1beta/models/gemini-3.8-flash:generateContent` | 5 | 250K | 20 | Mid-tier Flash failover (`thinkingConfig` supported) |
| 5 | `gemini-3.6-flash` | `POST /v1beta/models/gemini-3.6-flash:generateContent` | 5 | 250K | 20 | Flash failover |
| 6 | `gemini-3-flash-preview` | `POST /v1beta/models/gemini-3-flash-preview:generateContent` | 5 | 250K | 20 | Flash failover |
| 7 | `gemini-2.5-flash` | `POST /v1beta/models/gemini-2.5-flash:generateContent` | 5 | 250K | 20 | Flash failover |
| 8 | `gemini-4-hydrogen` | `POST /v1beta/models/gemini-4-hydrogen:generateContent` | 5 | 250K | 20 | Final reasoning fallback |

---

## Phase 1 (L1) — Domain Contracts, Hierarchical Schema & Prompt Assets
**Goal:** Freeze all Listen domain types across the 5-level hierarchy (Original Audio → Transcript → Contextual Chunks → Structured Chunk Memory → Session Memory), deterministic IDs, state machines, validators, and decoupled prompt assets (`LSN-01`, `LSN-02`, `LSN-06`, `LSN-09`, `LSN-10`).

- [ ] **1.1 Core Domain Types & Identifiers (`src/listen/contracts.ts`)**
  - Define frozen enums/unions:
    - `ListenSessionType`: `'meeting' | 'lecture' | 'conversation' | 'other'`
    - `ListenProcessingStatus`: `'recording' | 'transcribing' | 'structuring' | 'finalizing' | 'ready' | 'partial'`
    - `ListenTaskStatus`: `'pending' | 'running' | 'completed' | 'failed'`
    - `ListenConfidenceLevel`: `'high' | 'medium' | 'low' | 'uncertain'`
  - Define hierarchical records:
    - **Level 1:** `AudioSegmentRecord` (`segId`, `sessionId`, `index`, `startMs`, `endMs`, `mimeType`, `byteLength`, `checksum`, `storageKey`, `transcriptionStatus`, `retryCount`)
    - **Level 2:** `TranscriptPassage` (`passageId`, `sessionId`, `segmentId`, `startMs`, `endMs`, `speakerLabel` e.g. `Speaker 1` without identity inference, `text`, `rawText`, `userEdited`, `confidence`, `createdAt`)
    - **Level 3:** `ContextualChunk` (`chunkId`, `sessionId`, `index`, `title`, `startMs`, `endMs`, `passageIds`, `segmentIds`, `transcript`, `status`, `retryCount`)
    - **Level 4:** `StructuredChunkMemory` (`chunkId`, `title`, `summary`, `keyPoints`, `topics`, `entities`, `facts`, `decisions`, `actionItems`, `questions`, `highlights`, `explicitVsInferred` attribution tags, `references` with `passageId` + `[startMs, endMs]`)
    - **Level 5:** `ListenSession` (`sessionId`, `userId`, `title`, `type`, `status`, `startedAt`, `endedAt`, `activeDurationMs`, `audioRetentionPolicy`, `consentConfirmedAt`, `chunkIds`, `overview`, `summary`, `mainTopics`, `importantDiscussions`, `findings`, `decisions`, `actionItems`, `questions`, `bookmarks`, `annotations`, `pendingTasksCount`, `failedTasksCount`, `updatedAt`)
  - Implement deterministic ID helpers (`lsn_sess_*`, `lsn_seg_*`, `lsn_pas_*`, `lsn_chk_*`, `lsn_bm_*`, `lsn_ann_*`) and runtime sanitizers/validators for untrusted LLM JSON outputs.
- [ ] **1.2 Versioned Listen Prompt Assets (`prompts/LISTEN_*.md`, `src/listen/prompts.ts`)**
  - Author decoupled markdown prompts (included in `vercel.json` `prompts/*.md` bundle):
    - `prompts/LISTEN_CONTEXT_SEGMENTER.md`: semantic boundary detection using topic shifts, speaker turns, conversational pauses, and context overlap (never fixed word/token counts alone).
    - `prompts/LISTEN_CHUNK_STRUCTURER.md`: structured extraction of Title, Summary, Key points, Topics, Entities, Facts, Decisions, Action items, Questions, Highlights, and explicit vs inferred/uncertain markers.
    - `prompts/LISTEN_SESSION_SYNTHESIZER.md`: overall session synthesis derived strictly from completed chunks and linked transcript references.
  - Keep `src/listen/contracts.ts` browser-safe (zero `fs`/`path` imports); keep `src/listen/prompts.ts` server-only with `.js` relative imports.
- [ ] **1.3 Unit Tests (`src/listen/contracts.test.ts`)**
  - Verify deterministic IDs, state transition guards, explicit vs uncertain attribution preservation, and runtime sanitizer rejection of malformed LLM payloads.

---

## Phase 2 (L2) — Durable Audio Capture, IndexedDB Segmented Storage & Crash Recovery
**Goal:** Build a streaming, memory-bounded audio acquisition and persistence layer supporting 2+ hour sessions, pause/resume, zero audio loss on transcription/LLM failure, and browser crash recovery (`LSN-03`, `LSN-04`, `LSN-07`, `LSN-18`, `LSN-19`).

- [ ] **2.1 IndexedDB Segmented Media & Session Store (`src/listen/audioStore.ts`, `src/listen/sessionStore.ts`)**
  - Implement an IndexedDB storage engine (`miruo_listen_db_v1`) with separate object stores:
    - `audio_segments` (binary `Blob` / `Uint8Array` technical segments keyed by `segId`, indexed by `sessionId` + `index`) — never stored in `localStorage` or held whole in React state/RAM.
    - `sessions`, `passages`, `chunks`, `pending_jobs` (structured metadata & recovery checkpoints, strictly scoped by `userId`).
  - Support cascading deletion (`deleteSessionAndAudio`), retention policy enforcement, and streaming range/segment playback URLs (`URL.createObjectURL` per active segment, revoked on cleanup).
- [ ] **2.2 Continuous Audio Acquisition Engine (`src/listen/audioCapture.ts`, `src/hooks/useListenRecorder.ts`)**
  - Capture microphone input via `MediaRecorder` / `AudioWorklet` producing rolling technical audio segments (e.g., 15–30s self-contained chunks + live 16kHz PCM stream frames for real-time transcription).
  - Support explicit activation, consent confirmation gate, Pause / Resume (tracking `activeDurationMs` accurately without clock drift), and Stop.
  - Flush each completed technical segment to IndexedDB immediately before queuing transcription, ensuring transcription/network errors never drop original audio.
  - Handle `visibilitychange` / `beforeunload` emergency segment flush and interrupted-session recovery on app reopen (`recording` → `partial` / resumable state).
- [ ] **2.3 Unit Tests (`src/listen/storage.test.ts`)**
  - Verify segmented persistence contract, active-duration pause/resume math, independent audio-vs-derived-data deletion, and recovery of incomplete sessions without duplicating segments.

---

## Phase 3 (L3) — `gemini-3.5-transcribe-live` Streaming & Incremental Segment Pipeline
**Goal:** Continuously transcribe incoming audio in real time and backfill/retry failed technical segments exclusively via `gemini-3.5-transcribe-live` over Gemini Live API (`LSN-05`, `LSN-06`, `LSN-07`, `LSN-18`).

- [ ] **3.1 Listen Transcription TPM Pacer & Session Manager (`src/listen/transcriptionRouter.ts`)**
  - Enforce **exclusive** use of `gemini-3.5-transcribe-live` (`WSS BidiGenerateContent`, Unlimited RPM, Unlimited RPD, `20K TPM`) across both live streaming and segment recovery — strictly prohibiting `gemini-3.5-transcribe`.
  - Track sliding 60-second audio/text token throughput against the `20K TPM` cap, throttling backfill segments when live capture approaches the ceiling and rotating Live WebSocket sessions cleanly with stitched `sessionOffsetMs` timestamps so zero speech is dropped.
- [ ] **3.2 Dual-Path Transcription Endpoints (`server.ts`, `src/server/listenApi.ts`, `api/listen.ts`)**
  - **Node Runtime (`server.ts`):** Add WebSocket endpoint `/listen-transcribe` streaming 16kHz PCM frames to `gemini-3.5-transcribe-live` (`BidiGenerateContent` with `inputAudioTranscription`), returning timestamped `TranscriptPassage` deltas, confidence/uncertainty flags, and non-identifying speaker turn markers (`Speaker 1`, `Speaker 2`).
  - **Stateless / Segment Retry Path (`POST /api/listen` action router in `api/listen.ts` to preserve Vercel's 12-function budget):** Support `action: 'live_token'` (ephemeral token locked to `gemini-3.5-transcribe-live` for client-direct Live API streaming on Vercel) and `action: 'transcribe_segment'` (retry/backfill individual persisted `AudioSegmentRecord` blobs via `gemini-3.5-transcribe-live` Live session).
  - Ensure uncertain/noisy audio regions are explicitly tagged `confidence: 'uncertain'` and never promoted as verified facts.
- [ ] **3.3 Incremental Segment Retry & Reconciliation Queue (`src/listen/pipelineQueue.ts`)**
  - Maintain an idempotent job queue tracking each segment (`segId`) and chunk (`chunkId`) so failed transcriptions retry cleanly within the `20K TPM` budget without duplicating passages or shifting timestamps.
- [ ] **3.4 Unit Tests (`src/listen/transcription.test.ts`)**
  - Verify exclusive `gemini-3.5-transcribe-live` model selection (asserting `gemini-3.5-transcribe` is never invoked), `20K TPM` sliding-window pacing/throttling, timestamp continuity across WebSocket rollovers, and segment retry idempotency.

---

## Phase 4 (L4) — Contextual Segmentation, Chunk Structuring & Session Synthesis
**Goal:** Incrementally organize the chronological transcript into semantically coherent chunks while recording continues, extract structured chunk memories, and synthesize overall session memory (`LSN-08`, `LSN-09`, `LSN-10`, `LSN-18`).

- [ ] **4.1 Incremental Contextual Segmenter (`src/listen/chunker.ts`, `src/listen/listenWorkers.ts`)**
  - Buffer rolling transcript passages (with trailing context overlap) and evaluate semantic boundaries using pause gaps, speaker transitions, and `LISTEN_CONTEXT_SEGMENTER.md` via `globalChatRouter`.
  - Enforce hard upper token/duration safety caps while preventing naive fixed-word splitting that breaks mid-topic.
  - Lock completed `ContextualChunk` boundaries deterministically (`lsn_chk_*`) and link `passageIds` + `segmentIds` + `[startMs, endMs]`.
- [ ] **4.2 Chunk Summarization & Structuring Worker (`src/listen/listenWorkers.ts`, `api/listen.ts`)**
  - Route chunk structuring through `globalChatRouter` (`CHAT_TIER_MODELS`: `gemini-3.5-flash-lite` 500 RPD → `gemini-3.1-flash-lite` 500 RPD → `gemini-2.5-flash-lite` → `gemini-3.8-flash` → `gemini-3.6-flash` → `gemini-3-flash-preview` → `gemini-2.5-flash` → `gemini-4-hydrogen`).
  - Process completed chunks asynchronously (while recording continues on newer segments) into `StructuredChunkMemory` (Title, Summary, Key points, Topics, Entities, Facts, Decisions, Action items, Questions, Highlights, and exact `passageId`/timestamp references).
  - Preserve explicit-vs-inferred separation and retry failed chunk jobs idempotently without duplicating existing chunks.
- [ ] **4.3 Session-Level Finalizer & Status State Machine (`src/listen/finalizer.ts`)**
  - Compute live processing status (`recording` → `transcribing` → `structuring` → `finalizing` → `ready` or `partial`).
  - Allow immediate session finalization on Stop even if background chunk jobs are pending; mark session `partial` until pending tasks finish or let users trigger "Retry incomplete tasks" on `partial` sessions.
  - Synthesize Level 5 `ListenSession` representation (`overview`, `summary`, `mainTopics`, `decisions`, `actionItems`, `questions`, chunk references) and initial smart title (`type + topic + date`) via `globalChatRouter` (`CHAT_TIER_MODELS`).
- [ ] **4.4 Unit Tests (`src/listen/chunking.test.ts`)**
  - Verify semantic boundary detection, overlap preservation, idempotent chunk deduplication on retry, `partial` vs `ready` state transitions, and graceful degradation when LLM structuring fails.

---

## Phase 5 (L5) — Search, Retrieval & Conversational Memory Integration
**Goal:** Make all recorded sessions searchable across global, session-specific, and automatic conversational retrieval levels with verifiable source attribution (`LSN-14`, `LSN-15`, `LSN-16`, `LSN-17`).

- [ ] **5.1 Hybrid Listen Search & Indexing Engine (`src/listen/search.ts`)**
  - Index session titles, overviews, summaries, chunk summaries, key points, topics, entities, facts, decisions, action items, questions, and full transcripts.
  - Implement hybrid scoring combining BM25/keyword/phrase matching, temporal recency/date-range parsing (e.g., "yesterday's meeting", "last week"), and semantic/concept matching.
  - Support three explicit retrieval scopes:
    1. **Global retrieval** across all user sessions.
    2. **Session-specific retrieval** constrained to one active/selected `sessionId`.
    3. **Contextual retrieval** triggered automatically during normal Miruo turns.
- [ ] **5.2 Progressive Context Loading & Source Attribution (`src/listen/contextAdapter.ts`, `src/memory/contextManager.ts`, `src/memory/serverMemory.ts`)**
  - Integrate Listen retrieval into MIRUO's `185,000`-token Layer L4 context packing pipeline using progressive disclosure:
    - Stage 1: Inject compact matching session summaries & top chunk summaries first.
    - Stage 2: Expand exact matching `TranscriptPassage` excerpts + `[startMs, endMs]` timestamps only for top-ranked chunks (never dumping full multi-hour transcripts into context).
  - When the user selects/opens a session to discuss, pin that `sessionId` as the prioritized knowledge source in Chat & Live requests.
  - Attach structured attribution metadata (`sessionId`, `sessionTitle`, `chunkId`, `chunkTitle`, `passageId`, `startMs`, `endMs`, `excerpt`) so assistant replies provide clickable source citations jumping directly to the chunk and audio timestamp.
- [ ] **5.3 Unit & Integration Tests (`src/listen/retrieval.test.ts`)**
  - Verify global vs session-scoped search, date-aware queries ("yesterday", "last week"), progressive token budgeting under 185K ceiling, and traceable source-citation payloads.

---

## Phase 6 (L6) — Listen UI, Session Cards, Detail Inspector & Management Controls
**Goal:** Deliver a calm, monochrome chromium Listen experience integrated into Miruo's conversation stream, dedicated Sessions library, document-like session cards, audio playback, and user management/privacy controls (`LSN-01`, `LSN-11`, `LSN-12`, `LSN-13`, `LSN-19`).

- [ ] **6.1 Listen Entry & Live Recording Bar (`src/components/ListenActivationModal.tsx`, `src/components/ListenRecordingBanner.tsx`, `src/components/StreamComposer.tsx`)**
  - Add **Listen** entry point from the empty-state composer actions menu (`+` menu) and header/library entry without cluttering existing Chat/Live Voice views.
  - Build explicit activation sheet: select session type (`Meeting`, `Lecture`, `Conversation`, `Other`), optional title, consent reminder/acknowledgment, and retention setting.
  - Display clear, persistent recording status indicator (elapsed active duration, live waveform/level, Pause / Resume / Stop controls, and live incremental transcript preview toggle).
- [ ] **6.2 Inline Session Cards & Sessions Library (`src/components/ListenSessionCard.tsx`, `src/components/ListenLibraryDrawer.tsx`)**
  - Render completed/active sessions as document-like inline cards attached to the Miruo thread (displaying title, date, duration, type badge, chunk count, processing status badge, and short summary — never styled as a separate chatbot).
  - Add a dedicated **Sessions** collection view with global search bar, type/status filters, and quick "Discuss with Miruo" action.
- [ ] **6.3 Session Detail Inspector & Timestamped Audio Player (`src/components/ListenSessionModal.tsx`, `src/components/ListenAudioPlayer.tsx`)**
  - Display: Session overview, overall summary, extracted decisions/action items/questions, chronologically ordered expandable contextual chunks (summary, key points, entities/facts, and full transcript toggle), in-session search, and original audio playback bar.
  - Wire timestamp-jumping playback: clicking any chunk, highlight, transcript passage, or chat citation seeks the audio player directly to `startMs`.
- [ ] **6.4 User Editing, Annotations, Privacy & Retention Controls (`src/listen/management.ts`)**
  - Support session renaming, bookmarking moments, personal annotations, inline transcript error correction (preserving `rawText` auditability while updating derived search index without touching original audio), retention configuration, and complete session + IndexedDB audio deletion.
- [ ] **6.5 Answer Source Citation Links (`src/components/MessageContent.tsx`, `src/App.tsx`)**
  - Render subtle clickable source references on Miruo replies grounded in Listen sessions that open the Session Inspector straight to the cited chunk and timestamp.

---

## Phase 7 (L7) — Hardening, Long-Session Verification & Release Gate
**Goal:** Verify reliability under long-session simulation, failure/recovery edge cases, privacy boundaries, Vercel/Node parity, and full browser E2E checks.

- [ ] **7.1 Long-Session & Failure-Recovery Stress Tests (`src/listen/integration.test.ts`)**
  - Simulate a >2-hour session (240+ 30-second technical audio segments, multiple topic shifts, `20K TPM` window pacing and WebSocket rollover exclusively on `gemini-3.5-transcribe-live`, mid-session interruption, failed chunk retry without duplication, and `partial` → `ready` recovery).
  - Verify full pipeline: Audio segment persistence → incremental transcription → semantic chunking → structured extraction → session synthesis → search & conversational retrieval → source-attributed answer → transcript edit → full deletion.
- [ ] **7.2 Build, Typecheck & Serverless Parity Gate**
  - Confirm `npx --yes tsx --test` passes across `src/listen/*.test.ts`, `src/memory/*.test.ts`, `src/pue/*.test.ts`, `src/server/*.test.ts`, and `src/utils/*.test.ts`.
  - Confirm `npm run build` (`vite build`), `npm run lint` (`tsc --noEmit`), and Vercel `NodeNext` ESM check (`api/*.ts`) pass with ≤12 serverless functions.
- [ ] **7.3 End-to-End Browser Verification (`playwright-cli`)**
  - Verify desktop (`1440x900`) and mobile (`390x844`) layouts in both dark and light chromium themes:
    - Activate Listen (with type & consent) → Pause/Resume/Stop → inline Session Card rendered in conversation.
    - Open Session Inspector → expand chunk transcript → jump audio playback to timestamp → search within session → rename, bookmark, annotate, correct transcript.
    - Global search in Sessions library → "Discuss this session" → ask follow-up in Chat & verify clickable source citation opens exact chunk/timestamp.
    - Delete session → confirm complete removal from UI, search index, and IndexedDB storage with zero console errors.
