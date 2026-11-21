// Spec 038 AC1: the template and the example plugin pack and pass the same checks as an upload.
import { testSuite } from '@guling/crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { bundleHash, pluginBundleProblems } from '@guling/core';
import { packPlugin, scaffoldPlugin, workspaceRootOf } from '../src/dev.ts';

const KIT = fileURLToPath(new URL('..', import.meta.url));
const ROOT = workspaceRootOf(KIT)!;
mkdirSync(join(ROOT, '.tmp'), { recursive: true });
const SCRATCH = mkdtempSync(join(ROOT, '.tmp', 'mcp-kit-template-'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** What `pnpm install` gives a workspace member under plugins/: its two dependencies linked. */
function linkDependencies(dir: string): void {
  mkdirSync(join(dir, 'node_modules', '@guling'), { recursive: true });
  symlinkSync(KIT, join(dir, 'node_modules', '@guling', 'mcp-kit'), 'dir');
  symlinkSync(realpathSync(join(KIT, 'node_modules', 'zod')), join(dir, 'node_modules', 'zod'), 'dir');
}

function readPacked(file: string): { format: number; name: string; files: Record<string, string> } {
  return JSON.parse(readFileSync(file, 'utf8'));
}

describe('plugin template and example', () => {
  it('REQ-DP-008 模板生成的插件可打包并通过检查', async () => {
    const dir = join(SCRATCH, 'p-tpl-check');
    scaffoldPlugin('p-tpl-check', dir);
    linkDependencies(dir);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; dependencies: Record<string, string> };
    expect(pkg.name).toBe('p-tpl-check');
    expect(Object.keys(pkg.dependencies).toSorted()).toEqual(['@guling/mcp-kit', 'zod']);
    const packed = await packPlugin(dir, { outDir: SCRATCH });
    expect(packed.file).toBe(join(SCRATCH, `p-tpl-check-${packed.bundleHash.slice(0, 8)}.gplugin.json`));
    const bundle = readPacked(packed.file);
    expect(Object.keys(bundle)).toEqual(['format', 'name', 'files']);
    expect(bundle.name).toBe('p-tpl-check');
    expect(Object.keys(bundle.files).toSorted()).toEqual(['src/main.ts', 'src/reference.ts', 'src/tools.ts']);
    expect(pluginBundleProblems(bundle, 'p-tpl-check')).toEqual([]);
    expect(bundleHash(bundle as never, testSuite().hash)).toBe(packed.bundleHash);
    expect(packed.advisories).toEqual([]);
  }, 300_000);

  it('REQ-DP-008 示例插件 p-bmi 可打包并通过检查，源码只导入插件入口与 zod', async () => {
    const packed = await packPlugin(join(KIT, 'examples', 'plugin-bmi'), { outDir: SCRATCH });
    const bundle = readPacked(packed.file);
    expect(bundle.name).toBe('p-bmi');
    expect(pluginBundleProblems(bundle, 'p-bmi')).toEqual([]);
    const specifiers = Object.values(bundle.files).flatMap((src) => [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]));
    expect(new Set(specifiers)).toEqual(new Set(['@guling/mcp-kit/plugin', 'zod', './tools.ts', './reference.ts']));
  }, 300_000);
});
