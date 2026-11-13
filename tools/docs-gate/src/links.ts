import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface LinkProblem {
  file: string;
  line: number;
  target: string;
}

const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** Returns relative links in a markdown file whose target file does not exist. */
export function findBrokenLinks(file: string, content = readFileSync(file, 'utf8')): LinkProblem[] {
  const problems: LinkProblem[] = [];
  let inFence = false;
  content.split('\n').forEach((text, index) => {
    if (text.trimStart().startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    for (const match of text.matchAll(LINK_RE)) {
      const raw = match[1];
      if (raw === undefined || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('#')) continue;
      const pathPart = decodeURIComponent(raw.split('#')[0]!.replace(/:\d+$/, ''));
      if (pathPart === '') continue;
      if (!existsSync(resolve(dirname(file), pathPart))) {
        problems.push({ file, line: index + 1, target: raw });
      }
    }
  });
  return problems;
}
