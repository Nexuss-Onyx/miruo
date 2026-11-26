<p align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="MIRUO" />
</p>

<h1 align="center"><a href="https://miruo-ai.vercel.app/">MIRUO</a></h1>

<p align="center">
  <em>"Memory is not context."</em>
</p>

<br />

<p align="center">
  <img src="docs/assets/preview.png" width="840" alt="MIRUO" />
</p>

## Why

Most conversational software either forgets everything when a session ends, or keeps piling old messages into the window until focus breaks down.

MIRUO is built for one ongoing conversation across text, voice, and recorded audio. To remember things over time without crowding every reply, long-term memory has to stay separate from what is read in the moment. History should be organized quietly in the background, while each reply only sees what matters right now.

## How It Differs

- **Two separate loops** — One loop talks to you in real time. A second loop runs quietly in the background to sort, connect, and update memory without slowing down the conversation.
- **Index first, details second** — Instead of reading everything every time, MIRUO checks a compact index to see *where* an answer lives, and only pulls full notes or exact past messages when needed.
- **One controller for all writes** — Background workers never edit stored memory directly. They suggest updates, and a single controller checks every change, links it back to the original message, and replaces outdated facts cleanly without losing history.
- **Understanding separated from raw logs** — Recording what happened is different from understanding a person. Patterns, goals, and preferences are checked against real history and stored apart from raw chat logs.

## Architecture

### Two Loops Working Together

When you send a message or finish speaking, only a small, focused slice of memory is built for the reply. At the same time, background workers process what was just said and organize it for later.

```text
What you say (Text / Voice / Audio)
  │
  ├──────────────────────────────────────────────┐
  ▼                                              ▼
Working Memory (L3)                      Background Workers
  │  Core · Map · Session · Recall               │  Extract · Sort · Summarize · Audit
  ▼                                              ▼
Active Reply Window (L4)                 Single Memory Controller
  │  Fits inside a strict size budget            │  Verify · Link Sources · Update
  ▼                                              ▼
Reply to You                             Long-Term Memory (L0 / L1 / L2)
```

### Five Layers of Memory

Memory is split into five clear layers. Long-term storage (`L0–L2`) keeps growing as you talk, while active memory (`L3–L4`) stays small on every turn.

| Layer | Name | Stored | What it does |
| :--- | :--- | :--- | :--- |
| **L0** | **Raw Archive** | Saved permanently | Keeps every original message, voice transcript, timestamp, and file note untouched. Never loaded all at once—only opened when exact wording is needed. |
| **L1** | **Memory Index** | Saved permanently | Small index cards holding category, names, topics, dates, privacy level, importance, confidence, and links back to **L0**. |
| **L2** | **Knowledge Store** | Saved permanently | Clean summaries of events and facts, plus a timeline grouped by **Day → Week → Month → Year**. |
| **L3** | **Working Memory** | Built per turn | Collects four slices for the current turn: Core Memory, Memory Map, Session State, and Recalled Notes. |
| **L4** | **Reply Window** | Temporary | The final, size-limited package used to answer—instructions, recent messages, and active **L3** slices. |

### Organized by Both Topic and Time

Memory is tracked along two separate axes so looking something up by subject never gets tangled with looking it up by date:

- **Nine Fixed Categories** — Every record sits in one of nine buckets: Identity, Preferences, Goals, Projects, Relationships, Knowledge, Events & Decisions, Insights, or Open Loops. Names, topics, and links between related memories grow underneath.
- **Day → Week → Month → Year Timeline** — Time summaries roll up step by step from days to years. When building broader summaries, MIRUO checks back against key original episodes so details do not drift over time.

### Working Memory & Budget Control

A large window is treated as a safety cap, not space to fill. Normal turns aim for `25,000–40,000` tokens (`~36,000` typical) inside a hard `185,000`-token ceiling:

| Part | Target Size | What goes inside |
| :--- | :---: | :--- |
| Instructions | `~3,000` | Personality and rules for text or voice |
| **A.** Core Memory | `~3,000` | Key facts about you, active goals, current projects, close relationships, and open tasks |
| **B.** Memory Map | `~2,000` | Counts and pointers showing *where* memories exist without loading their full text |
| **C.** Session State | `~2,000` | What this conversation is about right now, recent decisions, and open questions |
| Recent Messages | `~8,000` | The latest back-and-forth messages word for word |
| **D.** Recalled Notes | `~10,000` | Relevant **L2** summaries and exact **L0** quotes (expands up to `48,000` for deep searches) |
| Reply Room | `~8,000` | Space kept free for writing the answer |

### How Search Works

Instead of running one blunt search over old chats, each turn moves through four steps:

1. **Understand the question** — Spots whether you are asking about history, a preference, a project decision, an open task, or casual talk, and picks up names or dates.
2. **Filter out what does not apply** — Drops outdated, replaced, expired, or restricted records before scoring.
3. **Check the index, then dig deeper if needed** — Reads **L1** index cards first, loads **L2** summaries, and only pulls original **L0** messages when exact proof or wording is needed.
4. **Score and record** — Ranks candidates by topic match, date match, importance, confidence, and freshness based on the kind of question, and logs internally why each memory was included or skipped.

### Background Workers

Seven specialized workers run quietly in the background. None of them write straight to storage—all changes go through the **Memory Controller**:

| Worker | Job |
| :--- | :--- |
| **Experience Extractor** | Pulls facts, decisions, events, and episodes out of new messages |
| **Taxonomy Manager** | Places each memory into one of the 9 categories with clean name and topic tags |
| **Metadata Manager** | Updates links between memories and connects newer facts to older ones they replace |
| **Consolidation Manager** | Rolls daily notes up into weekly, monthly, and yearly summaries checked against real events |
| **Knowledge Synthesizer** | Spots patterns across episodes and keeps Core Memory up to date |
| **Retriever Planner** | Turns your question into a focused search plan across categories, names, and dates |
| **Integrity Auditor** | Catches contradictions, duplicates, forgotten tasks, and broken links |

### Personal Understanding

Alongside raw events, a separate Personal Understanding system maintains a grounded view of the user across seven areas: Identity, Behavioral Patterns, Goals & Motivations, Preferences, Relationships, Life Context, and Self-Reflection.

It separates what was stated directly from what was inferred or later corrected, and tracks whether each point is active, uncertain, outdated, or replaced. Before anything enters the active profile, it is checked against past history for supporting or conflicting evidence.

### Listen — Spoken Audio Memory

Listen began with an idea inspired by [watchOS Audio Intelligence](https://www.wired.com/story/apple-watch-audio-intelligence-live-rewind-siri-recap/) (Live Rewind and Siri Recap)—built around catching spoken moments before they slip away. In MIRUO, that grew beyond simply echoing or recapping words into an assistant that holds structured memories of what happened and lets you talk through them afterward.

Turn Listen on during a lecture, meeting, or live conversation and leave it running. As audio comes in, MIRUO saves the recording and turns speech into memory step by step:

```text
Audio Segments ─▶ Full Transcript ─▶ Topic Chapters ─▶ Chapter Summaries ─▶ Session Overview
```

- **Continuous recording and transcription** — Captures audio continuously alongside a running, timestamped transcript. Original audio stays saved on its own, so a transcription or summary error never loses the recording.
- **YouTube-style topic chapters** — Divides long recordings at natural topic shifts and pauses into clear chapters instead of one long wall of text. Each chapter carries its own title, summary, key points, decisions, and open questions.
- **Full session overview** — Brings every chapter together into a single clear recap of what mattered, what was decided, and what still needs follow-up.
- **Chat with the memory** — Every recording, chapter, and transcript line enters the same search and memory system with exact timestamps, letting you pin a session or ask questions naturally later—turning lectures and meetings into memories you can actually talk with, not static notes.
