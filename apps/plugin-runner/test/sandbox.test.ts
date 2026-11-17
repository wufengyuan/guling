// The sandbox bootstrap and hooks with the local node (their logic is platform independent): the app tree is built by
// the same code as the image (`assembleAppTree`), at <tmp>/opt/app with the plugin at <tmp>/plugin, and run with the
// runtime arguments re-rooted at <tmp>.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLUGIN_BUILTIN_ALLOWLIST } from '@guling/core';
import { assembleAppTree, runBootstrap, writeExamplePlugin } from '../image/build-sandbox.ts';
import { SANDBOX_NODE_ARGS } from '../src/oci.ts';

const REPO = join(import.meta.dirname, '../../..');
let base: string;
let args: string[];

const CONTEXT = { purpose: 'clinical', scope: 'own' };

/** A plugin whose one tool runs `body` (an async function body returning a JSON-able value). */
function writeProbePlugin(body: string, header = ''): void {
  const dir = join(base, 'plugin');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'main.ts'), `${header}
import { defineConnector } from '@guling/mcp-kit/plugin';
export default defineConnector({ name: 'p-probe', tools: [{
  name: 'probe', title: 'probe', description: 'probe', kind: 'read', level: 'L0', inputSchema: {},
  handler: async () => { ${body} },
}] });
`);
}

function callProbe(): Record<string, unknown> {
  const r = runBootstrap({ op: 'call', name: 'p-probe', tool: 'probe', args: {}, context: CONTEXT }, { args, cacheDir: join(base, 'opt/app/compile-cache') });
  const line = r.stdout.trim().split('\n').pop() ?? '';
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`no JSON from bootstrap: ${r.stdout}${r.stderr}`);
  }
}

/** Imports `specifier` from inside the plugin; returns 'ok' or the error code. */
function tryImport(specifier: string): string {
  writeProbePlugin(`try { await import(${JSON.stringify(specifier)}); return { r: 'ok' }; } catch (e) { return { r: String(e?.code ?? e?.name) }; }`);
  const out = callProbe();
  return String((out.structured as { r?: string } | undefined)?.r ?? JSON.stringify(out));
}

beforeAll(() => {
  mkdirSync(join(REPO, '.tmp'), { recursive: true });
  base = mkdtempSync(join(REPO, '.tmp/plugin-sbx-'));
  assembleAppTree({ repoDir: REPO, appDir: join(base, 'opt/app') });
  const reroot = (a: string) => a.replace('/opt/app', join(base, 'opt/app')).replace('=/plugin', `=${join(base, 'plugin')}`);
  args = SANDBOX_NODE_ARGS.map((a, i) => (i === 0 ? process.execPath : reroot(a)));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

// Each case starts node child processes: generous timeout on a loaded host.
describe('sandbox bootstrap and hooks (spec 038 design 3)', { timeout: 60_000 }, () => {
  it('runs the synthetic example plugin with the runtime arguments', () => {
    writeExamplePlugin(REPO, join(base, 'plugin'));
    const list = runBootstrap({ op: 'list', name: 'p-bmi' }, { args, cacheDir: join(base, 'opt/app/compile-cache') });
    expect(JSON.parse(list.stdout).tools[0]).toMatchObject({ name: 'bmi_category', _meta: { guling: { kind: 'read', level: 'L0' } } });
    const call = runBootstrap({ op: 'call', name: 'p-bmi', tool: 'bmi_category', args: { heightCm: 170, weightKg: 65 }, context: CONTEXT }, { args, cacheDir: join(base, 'opt/app/compile-cache') });
    expect(JSON.parse(call.stdout)).toEqual({ structured: { bmi: 22.5, category: '正常' } });
    const bad = runBootstrap({ op: 'call', name: 'p-bmi', tool: 'bmi_category', args: { heightCm: 'x' }, context: CONTEXT }, { args, cacheDir: join(base, 'opt/app/compile-cache') });
    expect(JSON.parse(bad.stdout)).toEqual({ failure: 'invalid-args' });
    // The bootstrap checks the name it was loaded for.
    const other = runBootstrap({ op: 'list', name: 'p-other' }, { args, cacheDir: join(base, 'opt/app/compile-cache') });
    expect(JSON.parse(other.stdout)).toEqual({ failure: 'no-default-export' });
  });

  it('NFR-SEC-001 钩子对所有导入方生效，内置模块只放行允许清单', () => {
    const hooks = readFileSync(join(REPO, 'apps/plugin-runner/sandbox/hooks.ts'), 'utf8');
    // Same list as the static bundle check in core.
    expect(PLUGIN_BUILTIN_ALLOWLIST).toEqual(['buffer', 'crypto', 'util', 'util/types', 'url', 'events', 'string_decoder', 'timers', 'timers/promises', 'path', 'path/posix', 'assert', 'assert/strict']);
    for (const m of PLUGIN_BUILTIN_ALLOWLIST) expect(hooks).toContain(`'${m}'`);
    for (const m of ['crypto', 'node:crypto', 'node:path', 'util/types', 'node:timers/promises', 'assert/strict']) expect(tryImport(m), m).toBe('ok');
    for (const m of ['fs', 'node:fs', 'fs/promises', 'child_process', 'node:net', 'http', 'node:vm', 'worker_threads', 'module', 'node:inspector', 'v8', 'os', 'node:wasi', 'node:sqlite', 'trace_events', 'node:test', 'process', 'node:dns']) {
      expect(tryImport(m), m).toBe('ERR_GULING_IMPORT_DENIED');
    }
    // Every importer: a file in the plugin that is imported by another plugin file is checked as well.
    writeProbePlugin(`return { r: await (await import('./inner.ts')).probe() };`);
    writeFileSync(join(base, 'plugin/inner.ts'), `export async function probe() { try { await import('node:fs'); return 'ok'; } catch (e) { return String(e?.code); } }\n`);
    expect(callProbe()).toEqual({ structured: { r: 'ERR_GULING_IMPORT_DENIED' } });
    // A static import of a refused builtin makes the plugin fail to load.
    writeProbePlugin(`return { r: typeof readFileSync };`, `import { readFileSync } from 'node:fs';`);
    expect(callProbe()).toEqual({ failure: 'load' });
  });

  it('NFR-SEC-001 包只允许 @guling/mcp-kit/plugin 与 zod，data: 与远程导入被拒', () => {
    expect(tryImport('zod')).toBe('ok');
    expect(tryImport('zod/v4')).toBe('ok');
    expect(tryImport('@guling/mcp-kit/plugin')).toBe('ok');
    for (const m of ['@guling/mcp-kit', '@guling/core', '@modelcontextprotocol/sdk', 'vitest', 'data:text/javascript,export default 1', 'https://example.invalid/x.js', 'http://127.0.0.1/x.js', '/etc/passwd', '../opt/app/sandbox/hooks.js', './missing.js']) {
      expect(tryImport(m), m).not.toBe('ok');
    }
    expect(tryImport('data:text/javascript,export default 1')).toBe('ERR_GULING_IMPORT_DENIED');
    expect(tryImport('https://example.invalid/x.js')).toBe('ERR_GULING_IMPORT_DENIED');
    expect(tryImport('@guling/core')).toBe('ERR_GULING_IMPORT_DENIED');
    expect(tryImport('../opt/app/sandbox/hooks.js')).toBe('ERR_GULING_IMPORT_DENIED');
  });

  it('NFR-SEC-001 插件无法经 process.getBuiltinModule 或 process.binding 取得内置模块', () => {
    writeProbePlugin(`
      const p = process as any;
      const out: Record<string, string> = {};
      out.getBuiltinModule = typeof p.getBuiltinModule;
      out.binding = typeof p.binding;
      out.linked = typeof p._linkedBinding;
      try { p.dlopen({}, '/x.node'); out.dlopen = 'ok'; } catch (e: any) { out.dlopen = String(e?.code); }
      try { out.eval = String(eval('1+1')); } catch (e: any) { out.eval = e?.name; }
      try { out.fn = String(new Function('return 1')()); } catch (e: any) { out.fn = e?.name; }
      out.require = typeof (globalThis as any).require;
      return out;`);
    const out = callProbe().structured as Record<string, string>;
    expect(out).toMatchObject({ getBuiltinModule: 'undefined', binding: 'undefined', linked: 'undefined', eval: 'EvalError', fn: 'EvalError', require: 'undefined' });
    expect(out.dlopen).not.toBe('ok');
  });

  it('NFR-SEC-001 导入插件前 WebAssembly 已不可用', () => {
    writeProbePlugin(`return { wasm: typeof (globalThis as any).WebAssembly };`, `const atImport = typeof (globalThis as any).WebAssembly;\nexport const seen = atImport;`);
    expect(callProbe()).toEqual({ structured: { wasm: 'undefined' } });
    writeProbePlugin(`return { atImport };`, `const atImport = typeof (globalThis as any).WebAssembly;`);
    expect(callProbe()).toEqual({ structured: { atImport: 'undefined' } });
    // child.ts never imports packages/core: the sandbox import graph is the kit entry and zod only.
    const child = readFileSync(join(REPO, 'apps/plugin-runner/sandbox/child.ts'), 'utf8');
    const imports = [...child.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.toSorted()).toEqual(['@guling/mcp-kit/plugin', 'zod']);
  });
});
