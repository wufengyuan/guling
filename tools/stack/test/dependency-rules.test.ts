// Spec 036: the dependency rule keeping preset code on KernelCapabilities only (NFR-UPG-001).
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const config = require(resolve(import.meta.dirname, '../../../.dependency-cruiser.cjs')) as { forbidden: { name: string; from: { path: string | string[] }; to: { path: string | string[] } }[] };
const asList = (p: string | string[]) => (Array.isArray(p) ? p : [p]);

describe('NFR-UPG-001 依赖规则 presets-no-kernel-dsh', () => {
  it('forbids preset code from reaching kernel-dsh, the runtime launcher and DSH packages', () => {
    const rule = config.forbidden.find((r) => r.name === 'presets-no-kernel-dsh')!;
    expect(rule).toBeDefined();
    const from = asList(rule.from.path).map((p) => new RegExp(p));
    const to = asList(rule.to.path).map((p) => new RegExp(p));
    expect(from.some((re) => re.test('packages/core/src/presets/service.ts'))).toBe(true);
    expect(from.some((re) => re.test('apps/server/src/handlers/presets.ts'))).toBe(true);
    for (const target of ['packages/kernel-dsh/src/dialects/v0_2_2.ts', 'packages/runtime-launcher/src/index.ts', 'node_modules/@deepseek-ai/dsh/lib/bin.js']) {
      expect(to.some((re) => re.test(target)), target).toBe(true);
    }
  });
});
