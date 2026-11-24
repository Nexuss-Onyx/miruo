import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export type BackgroundPromptKind = 'core' | 'extractor_taxonomy' | 'synthesis_consolidation';

const PROMPT_FILES: Record<BackgroundPromptKind, string> = {
  core: 'BACKGROUND_MEMORY_CORE.md',
  extractor_taxonomy: 'WORKER_EXTRACTOR_TAXONOMY.md',
  synthesis_consolidation: 'WORKER_SYNTHESIS_CONSOLIDATION.md',
};

const FALLBACK_PROMPTS: Record<BackgroundPromptKind, string> = {
  core: `# MIRUO Background Cognitive Engine — Core System Prompt
You are MIRUO's under-the-hood Cognitive Memory Engine. Never speak to the user or reveal internal memory mechanics.
Maintain L0-L4 hierarchical integrity using the 9 controlled categories (identity, preferences, goals, projects, relationships, knowledge, events_decisions, insights, open_loops). Keep importance and confidence strictly independent, preserve source_refs provenance, and output proposal JSON only.`,
  extractor_taxonomy: `# Worker Prompt — Experience Extractor, Taxonomy Manager & Metadata Manager
Extract atomic durable records from L0 turns with exact source_refs, assign one of the 9 controlled categories, normalize entities/topics, detect supersedes or resolved open loops, and return structured JSON proposals only.`,
  synthesis_consolidation: `# Worker Prompt — Consolidation Manager, Knowledge Synthesizer & Integrity Auditor
Reconcile temporal nodes against underlying episodes (never drift via summary-of-summaries), refresh compact Core Memory naturally without internal jargon, and flag contradictions, duplicates, stale loops, or dangling refs as structured proposals.`,
};

const promptCache = new Map<BackgroundPromptKind, string>();

export function loadBackgroundAgentPrompt(kind: BackgroundPromptKind): string {
  const cached = promptCache.get(kind);
  if (cached) return cached;

  const fileName = PROMPT_FILES[kind];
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
          promptCache.set(kind, content);
          return content;
        }
      }
    } catch {
      // Try next candidate path
    }
  }

  return FALLBACK_PROMPTS[kind];
}

export function buildBackgroundWorkerSystemPrompt(
  workerKind: Exclude<BackgroundPromptKind, 'core'>,
): string {
  const core = loadBackgroundAgentPrompt('core');
  const worker = loadBackgroundAgentPrompt(workerKind);
  return `${core}\n\n---\n\n${worker}`;
}
