import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export type ListenPromptKind =
  | 'context_segmenter'
  | 'chunk_structurer'
  | 'session_synthesizer';

export const LISTEN_PROMPT_FILES: Record<ListenPromptKind, string> = {
  context_segmenter: 'LISTEN_CONTEXT_SEGMENTER.md',
  chunk_structurer: 'LISTEN_CHUNK_STRUCTURER.md',
  session_synthesizer: 'LISTEN_SESSION_SYNTHESIZER.md',
};

export const LISTEN_PROMPT_VERSIONS: Record<ListenPromptKind, string> = {
  context_segmenter: 'listen_segmenter_v1',
  chunk_structurer: 'listen_structurer_v1',
  session_synthesizer: 'listen_synthesizer_v1',
};

const FALLBACK_LISTEN_PROMPTS: Record<ListenPromptKind, string> = {
  context_segmenter: `# MIRUO Listen — Contextual Segmentation Worker Prompt
**Prompt Version:** \`listen_segmenter_v1\`
Group chronological transcript passages into semantically coherent chunks using topic transitions, speaker turns, pauses, and overlap. Never split purely by fixed word/token counts. Output JSON only.`,
  chunk_structurer: `# MIRUO Listen — Chunk Summarization & Structuring Worker Prompt
**Prompt Version:** \`listen_structurer_v1\`
Extract Title, Summary, Key points, Topics, Entities, Facts, Decisions, Action items, Questions, Highlights, and exact passageId/timestamp references. Preserve explicit vs inferred vs unresolved markers and never upgrade uncertain transcriptions to high/explicit. Output JSON only.`,
  session_synthesizer: `# MIRUO Listen — Session-Level Synthesis Worker Prompt
**Prompt Version:** \`listen_synthesizer_v1\`
Synthesize overall session overview, summary, topics, discussions, findings, decisions, action items, questions, and referencedChunkIds strictly from completed chunks. Output JSON only.`,
};

const listenPromptCache = new Map<ListenPromptKind, string>();

export function loadListenPrompt(kind: ListenPromptKind): string {
  const cached = listenPromptCache.get(kind);
  if (cached) return cached;

  const fileName = LISTEN_PROMPT_FILES[kind];
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    path.resolve(process.cwd(), 'prompts', fileName),
    path.resolve(moduleDir, '../../prompts', fileName),
    path.resolve(moduleDir, '../../../prompts', fileName),
  ];

  for (const candidatePath of candidatePaths) {
    try {
      if (fs.existsSync(candidatePath)) {
        const content = fs.readFileSync(candidatePath, 'utf8').trim();
        if (content) {
          listenPromptCache.set(kind, content);
          return content;
        }
      }
    } catch {
      // Try next candidate path
    }
  }

  return FALLBACK_LISTEN_PROMPTS[kind];
}

export function clearListenPromptCache(): void {
  listenPromptCache.clear();
}
