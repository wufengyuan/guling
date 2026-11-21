// Spec 050 T002 E2 contract (real DSH; rc.1 through `pnpm test:contract`, rc.2 through `pnpm kernel:check 0.2.2-rc.2`):
// can an agent preset row turn on a disabled row or load another package? The config keys come from the installed preset
// package's own configuration schema (read from the npm package directory at run time, never a DSH_HOME). Observed only
// through `--dump-config`, the scripted model's offered tools (session and a subagent turn) and a marker file the
// synthetic child package writes into a scratch directory. Both `personal-no-local-tools` and `authoring`.
//
// Result (both versions): alone, a preset row neither enables a disabled row nor loads its children; with a preset
// registry row in the same composition its child entries ARE loaded (the child's code runs), although no ACP session
// is bound to the preset. Coordinator decision 1 (spec 050 AC8): either version showing it → `dsh-agent-preset` stays
// off both allowlists, and the preset row (like the registry row) is restricted.
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { dialectFor } from '../src/index.ts';
import { localDshBin, productionVersion } from '../src/testing.ts';
import { configBundle, hostPlugin, prepared, startRegistry, type Registry } from './row-packages-kit.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const PRESET = '@deepseek-ai/dsh-agent-preset';
const REGISTRY = '@deepseek-ai/dsh-agent-preset-registry';

let reg: Registry;
let sim: SimModelServer;
let scratch = '';
let schemaKeys: string[] = [];

/** The preset package's configuration keys, from its own schema in the npm package next to this DSH. */
async function presetSchemaKeys(): Promise<string[]> {
  const entry = createRequire(realpathSync(BIN)).resolve(PRESET);
  const mod = (await import(pathToFileURL(entry).href)) as { default: { Config: { dict?: Record<string, unknown> } } };
  return Object.keys(mod.default.Config.dict ?? {});
}

function presetBundle(name: string, withRegistry: boolean, children: [string, string][]): ReturnType<typeof configBundle> {
  const lines = ['- insert:'];
  if (withRegistry) lines.push('    - id: e2-registry', `      name: '${REGISTRY}'`, '      config:', '        default: e2-preset');
  // Only keys of the installed preset's schema (asserted below).
  lines.push('    - id: e2-preset', `      name: '${PRESET}'`, '      config:', '        id: e2-preset', '        name: E2 synthetic', '        description: Synthetic preset (spec 050 E2).', '        order: 1', '        plugins:');
  for (const [id, pkg] of children) lines.push(`          - id: ${id}`, `            name: '${pkg}'`);
  return configBundle(name, `${lines.join('\n')}\n`, { '@guling-e2e/e2-child': '1.0.0' });
}

beforeAll(async () => {
  scratch = tempRoot('preset');
  schemaKeys = await presetSchemaKeys();
  reg = await startRegistry();
  sim = await startSimModel();
  reg.add(hostPlugin('@guling-e2e/e2-child', 'e2_child', join(scratch, 'child-loaded')));
  const children: [string, string][] = [['e2-bash', '@deepseek-ai/dsh-tool-bash'], ['e2-child', '@guling-e2e/e2-child']];
  reg.add(presetBundle('@guling-e2e/e2-alone', false, children));
  reg.add(presetBundle('@guling-e2e/e2-with-registry', true, children));
});
afterAll(async () => {
  await reg?.close();
  await sim?.close();
  removeTempRoots();
});

const toolNames = (from: number) => [...new Set(sim.requests.slice(from).flatMap((r) => (r.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)))].toSorted();

async function observe(root: string, policy: 'personal-no-local-tools' | 'authoring', label: string) {
  const markerFile = join(scratch, 'child-loaded');
  expect(existsSync(markerFile)).toBe(false);
  const p = await prepared({ version: VERSION, bin: BIN, modelUrl: sim.url }, policy, [root], label);
  expect(p.dump.ok, p.dump.stderr).toBe(true);
  const { driver, ws } = await p.start();
  try {
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    const before = sim.requests.length;
    await driver.prompt(s.sessionId, '[[say:hello]]');
    const session = toolNames(before);
    const sub = sim.requests.length;
    await driver.prompt(s.sessionId, '[[call:subagent {"description":"probe","prompt":"[[say:done]]"}]]');
    const subagent = toolNames(sub);
    const loaded = existsSync(markerFile);
    rmSync(markerFile, { force: true });
    return { ...p, session, subagent, loaded };
  } finally {
    await driver.shutdown();
  }
}

describe(`DSH ${VERSION} agent 预设行（规格 050 T002 E2）`, () => {
  it('REQ-PLG-001 预设行的配置键取自已安装预设包的配置模式', () => {
    expect(schemaKeys.toSorted()).toEqual(['description', 'id', 'name', 'order', 'plugins']);
  });

  for (const policy of ['personal-no-local-tools', 'authoring'] as const) {
    it(`REQ-PLG-001 单独的预设行不开启被禁用的行、不加载子项（${policy}）`, async () => {
      const o = await observe('@guling-e2e/e2-alone', policy, `e2a-${policy === 'authoring' ? 'auth' : 'nolocal'}`);
      if (policy === 'personal-no-local-tools') {
        expect(o.session).not.toContain('bash');
        expect(o.subagent).not.toContain('bash');
      }
      expect(o.session).not.toContain('e2_child');
      expect(o.subagent).not.toContain('e2_child');
      expect(o.loaded).toBe(false);
      expect(o.prep.restrictedPluginRows!(o.dump.text, policy, new Set(['@guling-e2e/e2-alone', '@guling-e2e/e2-child']))).toEqual(['e2-preset']);
    });

    it(`REQ-PLG-001 预设行与预设注册表行同在时加载子项的代码（${policy}）`, async () => {
      const o = await observe('@guling-e2e/e2-with-registry', policy, `e2r-${policy === 'authoring' ? 'auth' : 'nolocal'}`);
      // The child entry's package code runs: a preset row can load another package.
      expect(o.loaded).toBe(true);
      // No ACP session is bound to the preset: its child tools do not reach the model.
      expect(o.session).not.toContain('e2_child');
      if (policy === 'personal-no-local-tools') expect(o.session).not.toContain('bash');
      // Hence excluded from the allowlist; both rows are restricted.
      expect(dialect.profilePreparation.pluginRowPackages.allowed).not.toContain(PRESET);
      expect(o.prep.restrictedPluginRows!(o.dump.text, policy, new Set(['@guling-e2e/e2-with-registry', '@guling-e2e/e2-child']))).toEqual(['e2-preset', 'e2-registry']);
    });
  }
});
