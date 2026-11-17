// The plugin entry runs inside the sandbox (spec 038 §2): nothing but defineConnector and ToolFailure, only zod.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as main from '../src/index.ts';
import * as entry from '../src/plugin.ts';
import { catalogToken, rpc, testSigner } from '../src/testing.ts';
import { Ed25519TokenSigner } from '@guling/crypto';

const PLUGIN = fileURLToPath(new URL('../src/plugin.ts', import.meta.url));

describe('@guling/mcp-kit/plugin', () => {
  it('REQ-DP-008 插件入口只导出 defineConnector 与 ToolFailure，只依赖 zod', () => {
    expect(Object.keys(entry).toSorted()).toEqual(['ToolFailure', 'defineConnector']);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { exports: Record<string, string> };
    expect(pkg.exports['./plugin']).toBe('./src/plugin.ts');
    // Statically: the only import is zod (types only), no node: builtin, no relative file.
    const source = readFileSync(PLUGIN, 'utf8');
    const specifiers = [...source.matchAll(/\b(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2]);
    expect(specifiers).toEqual(['zod']);
    // At run time: loading the entry resolves nothing at all (the zod import is type-only and erased).
    const probe = `
      import { registerHooks } from 'node:module';
      const seen = [];
      registerHooks({ resolve(s, c, next) { if (c.parentURL && c.parentURL.endsWith('/plugin.ts')) seen.push(s); return next(s, c); } });
      const m = await import(${JSON.stringify(PLUGIN)});
      console.log(JSON.stringify({ seen, keys: Object.keys(m) }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ seen: [], keys: ['ToolFailure', 'defineConnector'] });
    // The main entry re-exports the same two values.
    expect(main.ToolFailure).toBe(entry.ToolFailure);
    expect(main.defineConnector).toBe(entry.defineConnector);
  });

  it('defineConnector is a pure, frozen definition that createConnector accepts', async () => {
    const def = entry.defineConnector({
      name: 'p-demo',
      tools: [{ name: 'echo', title: '回显', description: '合成示例', kind: 'read', level: 'L0', inputSchema: { text: z.string() }, handler: ({ text }: { text: string }) => ({ text }) }],
    });
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.tools[0])).toBe(true);
    expect((def as unknown as Record<symbol, unknown>)[Symbol.for('guling.defineConnector')]).toBe(true);
    expect(Object.keys(def)).toEqual(['name', 'tools']);
    const signer = testSigner();
    const verifier = Ed25519TokenSigner.fromPem(signer.kid, undefined, signer.exportPem().publicPem);
    const running = await main.createConnector({ ...def, verifier }).listen();
    try {
      const r = await rpc(running.url, catalogToken(signer, 'p-demo'), 'tools/list');
      expect(r.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['echo']);
    } finally {
      await running.close();
    }
  });
});
