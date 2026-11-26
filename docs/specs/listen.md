# Miruo Listen
## Personal Audio Memory and Retrieval System

**Product:** Miruo AI  
**Feature:** Listen  
**Specification:** 1.0  
**Status:** Proposed engineering milestone

---

## 1. Overview

Miruo Listen is a user-activated personal audio documentation and memory system that captures spoken experiences, converts them into structured and searchable information, preserves original recordings and transcripts, and makes the resulting knowledge available to Miruo's conversational intelligence.

The feature is designed for situations such as:

- Meetings and professional discussions.
- Lectures, classes and educational sessions.
- Conversations with other people.
- Interviews, presentations and other spoken experiences.

The user activates Listen when they want Miruo to document an experience. Once activated, the system continuously captures audio and processes it while the session remains active.

The resulting recording becomes a persistent **Session** containing the original audio, full transcript, contextual chunks, summaries, key points and associated metadata.

Miruo can subsequently search these sessions, retrieve relevant information and discuss their contents with the user.

### Core principle

Listen does not simply convert audio into text. It transforms spoken experiences into structured, retrievable personal knowledge while preserving the original source.

---

## 2. Product Experience

### 2.1 Listen activation

Miruo introduces a dedicated feature called **Listen**.

The user opens Listen and explicitly activates it. The user can indicate the nature of the recording:

- Meeting
- Lecture
- Conversation
- Other

The selected type provides contextual information for subsequent organization and summarization. It must not impose unnecessary restrictions on what the system can capture.

After activation:

1. The microphone starts capturing audio.
2. Audio is continuously processed.
3. Speech is converted into text.
4. The transcript is organized into contextual units.
5. Completed contextual units are summarized and structured.
6. The active session is maintained until the user ends it.

The interface must make the recording state clearly visible.

The user must be able to pause, resume and stop recording. Recording must be explicit and subject to appropriate consent from people being recorded.

### 2.2 Long-running sessions

Listen must support extended recording sessions, including sessions exceeding two hours.

The processing system must not depend on loading an entire recording into memory or waiting for recording to finish before processing begins.

Audio acquisition, transcription, segmentation and summarization must operate incrementally.

The user should be able to continue recording while previously captured material is being processed.

---

## 3. Session Architecture

A **Session** is the primary organizational unit of Listen.

One activation produces one session. The session contains all associated recording artifacts and derived information.

A session must maintain:

- Original audio recording.
- Complete chronological transcript.
- Audio timestamps.
- Contextual chunks.
- Chunk summaries.
- Extracted key points.
- Searchable topics and metadata.
- Important highlights.
- Overall session summary.
- Processing status and session metadata.

A session should have a meaningful title. The system can initially generate a title using the session type, date and available content. Users must be able to rename it.

The original recording and transcript must remain accessible independently of generated summaries.

---

## 4. Continuous Audio Processing Pipeline

Listen uses a continuously operating processing pipeline.

### 4.1 Audio acquisition

The audio acquisition component is responsible for capturing and reliably preserving the incoming audio.

Requirements:

- Continuous microphone capture while Listen is active.
- Efficient buffering and segmented persistence.
- Support for extended recording sessions.
- Pause and resume functionality.
- Recovery from temporary application interruptions.
- Independent audio storage and processing.
- No requirement to keep the entire recording in application memory.

The recording pipeline must prioritize preserving captured audio. A transcription or summarization failure must not cause the original recording to be lost.

### 4.2 Transcription

Captured audio is converted into text continuously rather than only after the recording ends.

Transcription must preserve:

- Original spoken content.
- Chronological order.
- Timestamps.
- Sentence and paragraph boundaries where possible.
- Speaker distinctions when reliable diarization is available.

Transcription output must remain associated with the corresponding audio positions.

The system should record transcription confidence or uncertainty where supported. Uncertain transcription must not silently become a confidently asserted fact.

### 4.3 Technical audio segmentation

Long recordings must be stored and processed in manageable audio segments.

This segmentation serves technical purposes:

- Reliable storage.
- Incremental uploading or processing.
- Recovery after interruptions.
- Efficient transcription.
- Controlled memory consumption.

Technical audio segments are not necessarily meaningful conversational sections.

Their boundaries must not determine the semantic organization of the final session.

### 4.4 Contextual segmentation

The complete transcript is organized into semantically meaningful chunks.

A contextual chunk represents a coherent section of the spoken experience.

Segmentation should consider:

- Topic changes.
- Discussion transitions.
- Contextual continuity.
- Speaker changes where useful.
- Available token and model context limits.
- Meaningful pauses and conversational boundaries.

Chunking must not be based exclusively on a fixed number of words or tokens.

The system should preserve enough surrounding context to prevent sections from losing their meaning.

Each chunk must have:

- Unique identifier.
- Session identifier.
- Title.
- Start and end timestamps.
- Associated transcript.
- Associated audio references.
- Summary.
- Extracted metadata.
- Processing status.

### 4.5 Chunk summarization and structuring

Once a contextual chunk is sufficiently complete, it is passed to the understanding and summarization component.

Each chunk should be processed into a structured representation.

The representation includes:

| Component | Description |
|---|---|
| Title | Meaningful description of the section |
| Summary | Condensed explanation of the discussion |
| Key points | Important information communicated |
| Topics | Main subjects covered |
| Entities | Relevant people, organizations and concepts |
| Facts | Important factual information, numbers and dates |
| Decisions | Decisions reached during the discussion |
| Action items | Tasks, commitments and responsibilities |
| Questions | Unresolved questions or issues |
| Highlights | Important moments worth revisiting |
| References | Links to original transcript and audio timestamps |

Not every component must be populated for every chunk.

The system must distinguish between explicitly stated information, inferred interpretations and unresolved information.

Generated summaries are derived representations, not replacements for the original source.

### 4.6 Session-level summarization

When a session finishes, the system generates an overall session representation.

It should contain:

- Session overview.
- Main topics.
- Important discussions.
- Significant findings.
- Decisions.
- Action items.
- Important questions.
- References to relevant chunks.

The session-level summary should be derived from its contextual chunks while retaining references to the underlying transcript.

The system must support finalizing a session even when some processing tasks are pending. Its processing state should accurately indicate what remains incomplete.

---

## 5. Storage and Memory Organization

The system maintains a hierarchical relationship between source material and derived knowledge.

**Level 1 — Original Audio**

The original recording is preserved as the primary source.

**Level 2 — Complete Transcript**

A chronological text representation linked to audio timestamps.

**Level 3 — Contextual Chunks**

Meaningful sections of the session, each linked to its corresponding transcript and audio.

**Level 4 — Structured Chunk Memory**

Summaries, key points, topics, facts, decisions, questions and highlights.

**Level 5 — Session Memory**

An overall representation of the entire recording.

All levels must remain linked.

Deleting or correcting derived information must not silently corrupt the original recording.

The original audio should be retained for later reference by default, subject to user-controlled retention and deletion settings.

---

## 6. User Interface

### 6.1 Session cards

Completed sessions should appear as document-like inline cards within Miruo's conversational interface.

Sessions should also be accessible from a dedicated Sessions collection or library.

Each card should display:

- Session title.
- Recording date.
- Duration.
- Session type.
- Number of contextual chunks.
- Processing status.
- Short session summary.

The cards should feel like documents attached to a conversation, not independent chatbot conversations.

### 6.2 Session details

Opening a session card displays its complete organized content.

The session view should include:

1. Session overview.
2. Overall summary.
3. Chronologically organized contextual chunks.
4. Summary for each chunk.
5. Key points and extracted information.
6. Full transcript for each chunk.
7. Original audio playback.

The user must be able to expand a chunk to inspect its transcript.

Audio playback should support jumping to the corresponding timestamp.

The user should also be able to search within the open session.

### 6.3 Session management

Users should be able to:

- Rename sessions.
- Search sessions.
- Open and inspect sessions.
- Bookmark important moments.
- Add personal annotations.
- Correct transcription errors.
- Delete sessions and their associated stored data.

---

## 7. Search and Retrieval

Search is a fundamental capability, not an optional addition.

The entire session repository must be searchable.

Search must cover:

- Session titles.
- Session summaries.
- Chunk summaries.
- Full transcripts.
- Topics.
- Extracted key points.
- Relevant metadata.

The retrieval system should combine keyword-based and semantic search where appropriate.

### 7.1 Retrieval levels

**Global retrieval**

Search across all recorded sessions.

**Session-specific retrieval**

Search and retrieve information from one selected session.

**Contextual retrieval**

Miruo automatically searches relevant audio memories when responding to ordinary conversations.

### 7.2 Conversational integration

Listen must be integrated into Miruo's existing intelligence and memory architecture.

A user should be able to ask:

- What did the lecturer explain about this topic?
- What did we discuss in yesterday's meeting?
- What was the important point someone mentioned last week?
- Did I make any commitments during that discussion?
- Can we continue discussing the information in the session I recorded yesterday?

Miruo should retrieve the relevant session and contextual chunks.

When the user explicitly asks to discuss a particular audio session, Miruo should treat that session as the selected knowledge source.

The system should load relevant information progressively rather than blindly loading every transcript into the model context.

### 7.3 Evidence-backed responses

Answers based on recorded sessions should be traceable to their sources.

Miruo should be able to reference:

- Session title.
- Relevant chunk.
- Transcript passage.
- Original audio timestamp.

The user should be able to open the relevant source directly from the answer.

This is essential for distinguishing what was actually said from what a summarization model inferred or reconstructed.

---

## 8. Reliability and Processing Management

The pipeline must be designed for extended sessions and incremental processing.

Requirements:

- Audio persistence must be independent of summarization success.
- Processing must continue while new audio is being captured.
- Failed processing tasks must be retryable.
- Interrupted sessions must be recoverable where possible.
- Already processed chunks must not be duplicated on retry.
- Session and chunk relationships must remain consistent.
- Processing states must be visible.
- Incomplete sessions must remain accessible.
- A completed recording must not be mistaken for a completely processed session.

Suggested processing states:

**Recording:** Audio is actively being captured.

**Transcribing:** Audio transcription is in progress.

**Structuring:** Contextual segmentation and summarization are underway.

**Finalizing:** Session-level organization is being generated.

**Ready:** All required processing has completed.

**Partial:** The session is accessible but some processing is incomplete or failed.

---

## 9. Privacy and User Control

Listen handles potentially sensitive conversations.

The implementation must include:

- Explicit user activation.
- Clear visible recording status.
- Appropriate consent procedures for recorded participants.
- Pause and stop controls.
- Secure audio and transcript storage.
- Access controls.
- User-controlled retention.
- Complete session deletion.
- Protection against unauthorized access.

Speaker diarization, when available, should distinguish speakers without attempting to establish their real-world identities through voice recognition.

The product must make clear when audio is being captured and how it is processed.

---

## 10. Functional Requirements and Acceptance Criteria

The milestone is complete when the following capabilities work together.

| ID | Requirement | Acceptance condition |
|---|---|---|
| LSN-01 | Listen activation | User can explicitly start and stop a session |
| LSN-02 | Session creation | Each activation produces one identifiable session |
| LSN-03 | Long-running capture | Recording continues reliably beyond two hours |
| LSN-04 | Audio preservation | Original audio remains available |
| LSN-05 | Live transcription | Captured speech is incrementally transcribed |
| LSN-06 | Timestamping | Transcript passages reference audio positions |
| LSN-07 | Technical segmentation | Long audio is processed in manageable segments |
| LSN-08 | Semantic chunking | Transcript is divided into meaningful sections |
| LSN-09 | Chunk summarization | Each completed chunk receives structured information |
| LSN-10 | Session summarization | An overall session representation is generated |
| LSN-11 | Session interface | Sessions appear as document-like cards |
| LSN-12 | Session inspection | User can open chunks and inspect full transcripts |
| LSN-13 | Audio reference | User can replay original audio from relevant timestamps |
| LSN-14 | Global search | User can search across recorded sessions |
| LSN-15 | Contextual retrieval | Miruo can retrieve audio memories during conversations |
| LSN-16 | Session discussion | User can explicitly discuss a selected recorded session |
| LSN-17 | Source attribution | Answers link back to relevant original material |
| LSN-18 | Failure recovery | Interrupted processing can resume without losing source audio |
| LSN-19 | Privacy controls | Recording, access, retention and deletion are controllable |

---

## 11. Scope Boundaries

Listen is a personal audio memory and documentation feature.

It is not intended to become:

- A conventional voice chatbot.
- A dedicated meeting-conferencing application.
- A replacement for the existing Miruo conversation interface.
- A system that automatically records the environment without user activation.
- A system that discards original recordings after summarization.
- A system that treats generated summaries as the authoritative source.

The emphasis is on documenting spoken experiences, structuring their information, preserving the original material and making that information useful to Miruo's intelligence.

Advanced features such as automatic task execution from extracted commitments, external calendar synchronization, automatic meeting attendance and real-time conversational responses to recorded speakers are outside this milestone.

---

## 12. Definition of Completion

Miruo Listen is considered complete when a user can activate the feature, record an extended real-world spoken experience, and let Miruo incrementally transcribe and structure it into a persistent Session.

That session must contain an accessible original recording, complete transcript, meaningful contextual chunks, structured summaries and searchable information.

The user must be able to reopen the session, inspect any chunk, read its original transcript, replay the associated audio and search across the entire session repository.

Most importantly, Miruo's conversational intelligence must be able to retrieve and use the recorded information when the user asks about it or when it is relevant to a conversation.

**Final product objective: Transform spoken experiences into persistent, searchable and evidence-backed personal memory that Miruo can understand and use over time.**
