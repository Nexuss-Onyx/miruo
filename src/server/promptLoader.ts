import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Resolves a markdown system prompt from the `system-prompts/` directory,
 * probing both the current working directory and compiled module ancestors so
 * Express Node runtime, Vercel serverless bundles, and local tests all resolve
 * the same source-of-truth prompt assets.
 */
export function loadSystemPromptMarkdown(
  relativeSegments: readonly string[],
  fallbackContent: string,
): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    path.resolve(process.cwd(), 'system-prompts', ...relativeSegments),
    path.resolve(moduleDir, '../../system-prompts', ...relativeSegments),
    path.resolve(moduleDir, '../../../system-prompts', ...relativeSegments),
  ];

  for (const candidatePath of candidatePaths) {
    try {
      if (fs.existsSync(candidatePath)) {
        const content = fs.readFileSync(candidatePath, 'utf8').trim();
        if (content) {
          return content;
        }
      }
    } catch {
      // Try next candidate path
    }
  }

  return fallbackContent;
}
