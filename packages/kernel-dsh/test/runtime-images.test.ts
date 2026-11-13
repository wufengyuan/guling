// The runtime image's launch policy must admit every variable its dialect sets, or instances refuse to start.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dialectFor } from '../src/dialects/index.ts';
import { supportMatrix } from '../src/support-matrix.ts';

const repoRoot = join(import.meta.dirname, '../../..');

describe('REQ-KER-006 运行时镜像与方言一致', () => {
  for (const entry of supportMatrix().versions) {
    it(`${entry.version}: ALLOWED_ENV / ALLOWED_FLAGS / ALLOWED_ENTRIES cover the dialect`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      const value = (name: string) => (new RegExp(`${name}=(\\S+)`).exec(dockerfile)?.[1] ?? '').split(',');
      const dialect = dialectFor(entry.version)!;
      expect(dialect.id).toBe(entry.dialect);
      const envKeys = Object.keys(dialect.launch.env).filter((k) => !['HOME', 'TMPDIR', 'LANG', 'TZ'].includes(k));
      expect(value('ALLOWED_ENV')).toEqual(expect.arrayContaining(envKeys));
      expect(value('ALLOWED_FLAGS')).toEqual(expect.arrayContaining([...dialect.launch.flags]));
      expect(value('ALLOWED_ENTRIES')).toContain(dialect.launch.imageBinPath);
    });
  }
});
