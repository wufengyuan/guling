// The sandbox root is read-only: every top-level mount destination of the launcher's auxiliary sandboxes must already
// exist as a directory in the image's /opt/sbxroot, or runsc cannot mount it and the sandbox exits non-zero (2026-11-29:
// `/seed` was missing, so "修改此插件" always failed with workspace-op-failed).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const launcher = readFileSync(new URL('../src/launcher/launcher.ts', import.meta.url), 'utf8');
const destinations = [...new Set([...launcher.matchAll(/destination: '(\/[a-z-]+)'/g)].map((m) => m[1]!))];

describe('辅助沙箱的挂载点在只读根中预先存在', () => {
  it('finds the launcher destinations', () => {
    expect(destinations).toEqual(expect.arrayContaining(['/ws', '/presets', '/seed', '/in', '/vulndb']));
  });
  for (const image of ['dsh-0.2.2-rc.1', 'dsh-0.2.2-rc.2']) {
    it(`${image} image creates every mount point`, () => {
      const dockerfile = readFileSync(new URL(`../../../runtime/${image}/Dockerfile`, import.meta.url), 'utf8');
      for (const d of destinations) expect(dockerfile, d).toContain(`"$R${d}"`);
    });
  }
});
