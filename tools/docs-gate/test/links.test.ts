import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findBrokenLinks } from '../src/links.ts';

describe('findBrokenLinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-gate-'));
  writeFileSync(join(dir, 'exists.md'), '# ok');
  const file = join(dir, 'doc.md');

  it('reports missing relative targets and ignores urls, anchors, code fences', () => {
    const content = [
      '[ok](exists.md) [ok-line](exists.md:3) [web](https://example.com) [anchor](#x)',
      '[bad](missing.md)',
      '```',
      '[fenced](also-missing.md)',
      '```',
    ].join('\n');
    const problems = findBrokenLinks(file, content);
    expect(problems).toEqual([{ file, line: 2, target: 'missing.md' }]);
  });
});
