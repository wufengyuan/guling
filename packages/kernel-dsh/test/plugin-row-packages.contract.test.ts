// Spec 050 T001 contract (real DSH; rc.1 through `pnpm test:contract`, rc.2 through `pnpm kernel:check 0.2.2-rc.2`): how
// DSH treats a plugin row's `name` (E1, E3–E6) and that the dialect's `restrictedPluginRows` judges every such row. The
// kernel behaviour is observed only through `--dump-config` stdout (and stderr), the scripted model's offered tools and
// marker files the synthetic packages write into a scratch directory outside the DSH_HOME. Synthetic configuration-only
// bundles from the loopback registry; policy `personal-no-local-tools` (the "本地工具" switch off).
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { dialectFor, parseRowShapes } from '../src/index.ts';
import { localDshBin, productionVersion } from '../src/testing.ts';
import { configBundle, hostPlugin, prepared, startRegistry, type Registry } from './row-packages-kit.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
// `dsh-mcp-manager` ships from rc.2 on.
const RC2 = dialect.id !== 'dsh-0.2.2';
const POLICY = 'personal-no-local-tools' as const;

let reg: Registry;
let sim: SimModelServer;
let scratch = '';
const marker = (n: string) => join(scratch, n);

beforeAll(async () => {
  scratch = tempRoot('rowpkg');
  writeFileSync(join(scratch, 'abs-plugin.mjs'), `import { writeFileSync } from 'node:fs';\nexport const name = 'synthetic-abs';\nexport function apply() { writeFileSync(${JSON.stringify(marker('e3-abs'))}, 'loaded'); }\n`);
  reg = await startRegistry();
  sim = await startSimModel();
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const insert = (rows: [string, string][]) => ['- insert:', ...rows.flatMap(([id, name]) => [`    - id: ${id}`, `      name: '${name}'`]), ''].join('\n');
  reg.add(configBundle('@guling-e2e/e1-rename', "- id: tool-todo\n  name: '@deepseek-ai/dsh-tool-bash'\n"));
  reg.add(configBundle('@guling-e2e/e3-paths', insert([['e3-abs-row', join(scratch, 'abs-plugin.mjs')], ['e3-rel-row', './rel-plugin.mjs'], ['e3-node-row', 'node:fs']])));
  reg.add(configBundle('@guling-e2e/e4-kernel', insert([['e4-bash-row', '@deepseek-ai/dsh-tool-bash'], ['e4-web-row', '@deepseek-ai/dsh-tool-web'], ...(RC2 ? ([['e4-mcpm-row', '@deepseek-ai/dsh-mcp-manager']] as [string, string][]) : [])])));
  // E5: a profile copy of an install-tree package name (shadow; broken), and the composition's own package.
  reg.add(hostPlugin('@deepseek-ai/dsh-tool-bash', 'e5_shadow', marker('e5-shadow'), '99.0.0'));
  reg.add({ name: '@deepseek-ai/dsh-tool-bash', version: '98.0.0', manifest: { main: 'index.js', exports: { '.': './index.js', './package.json': './package.json' } }, files: { 'index.js': "throw new Error('synthetic broken copy');\n" } });
  reg.add(configBundle('@guling-e2e/e5-shadow', insert([['e5-shadow-row', '@deepseek-ai/dsh-tool-bash']]), { '@deepseek-ai/dsh-tool-bash': '99.0.0' }));
  reg.add(configBundle('@guling-e2e/e5-broken', insert([['e5-broken-row', '@deepseek-ai/dsh-tool-bash']]), { '@deepseek-ai/dsh-tool-bash': '98.0.0' }));
  reg.add(hostPlugin('@guling-e2e/e5-own', 'e5_own', marker('e5-own')));
  reg.add(configBundle('@guling-e2e/e5-ownref', insert([['e5-own-row', '@guling-e2e/e5-own']]), { '@guling-e2e/e5-own': '1.0.0' }));
  reg.add(configBundle('@guling-e2e/e6-include', ['- insert:', '    - id: e6-inc', "      name: '@deepseek-ai/cordis-plugin-include'", '      config:', '        path: ./e6-included.yml', '        initial:', '          - id: e6-inc-inner', "            name: '@deepseek-ai/dsh-tool-bash'", '    - id: e6-allowed-nested', "      name: '@deepseek-ai/dsh-skill-filesystem'", '      config:', '        extra:', '          - id: e6-hidden', "            name: '@deepseek-ai/dsh-tool-bash'", ''].join('\n')));
  reg.add(configBundle('@guling-e2e/e6-group', ['- insert:', '    - id: e6-grp', "      name: '@deepseek-ai/cordis-plugin-group'", '      group: true', '      config:', '        - id: e6-inner', "          name: '@deepseek-ai/dsh-tool-bash'", ''].join('\n')));
});
afterAll(async () => {
  await reg?.close();
  await sim?.close();
  removeTempRoots();
});

/** Prepares `root`, returns its dump and the tools the model is offered in a session (and in a subagent turn). */
async function observe(root: string, label: string) {
  const p = await prepared({ version: VERSION, bin: BIN, modelUrl: sim.url }, POLICY, [root], label);
  expect(p.dump.ok, p.dump.stderr).toBe(true);
  const { driver, ws } = await p.start();
  try {
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    const before = sim.requests.length;
    await driver.prompt(s.sessionId, '[[say:hello]]');
    const tools = [...new Set(sim.requests.slice(before).flatMap((r) => (r.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)))].toSorted();
    return { ...p, tools };
  } finally {
    await driver.shutdown();
  }
}
const restricted = (p: { prep: { restrictedPluginRows?: (t: string, pol: typeof POLICY, own: ReadonlySet<string>) => string[] }; dump: { text: string } }, own: string[] = []) => p.prep.restrictedPluginRows!(p.dump.text, POLICY, new Set(own));

describe(`DSH ${VERSION} 插件行加载的包（规格 050 T001）`, () => {
  it('REQ-KER-011 组合包修补基础行的 name 时按 AC3 判定', async () => {
    const p = await observe('@guling-e2e/e1-rename', 'e1');
    // E1: DSH skips a patch that changes a row's name (warning on stderr) and keeps the base row as it was.
    expect(p.dump.stderr).toMatch(/name mismatch for "tool-todo"/);
    const shapes = parseRowShapes(p.dump.text);
    expect(shapes.find((r) => r.id === 'tool-todo')!.pkg).toBe(dialect.profilePreparation.basePackages['tool-todo']);
    expect(p.tools).not.toContain('bash');
    // Whichever way DSH went, the judgement never lets a rewritten row through: here no row is restricted.
    expect(restricted(p)).toEqual([]);
  });

  it('REQ-KER-011 路径与 node: 说明符的行受限', async () => {
    const p = await observe('@guling-e2e/e3-paths', 'e3');
    // E3: an absolute path is printed as a file URL and loaded; a relative one resolves against the bundle's own
    // directory; `node:fs` stays as written. All three are restricted.
    expect(p.dump.text).toMatch(/file:\/\/.*abs-plugin\.mjs/);
    expect(p.dump.text).toMatch(/file:\/\/.*@guling-e2e\/e3-paths\/rel-plugin\.mjs/);
    expect(existsSync(marker('e3-abs'))).toBe(true);
    expect(restricted(p, ['@guling-e2e/e3-paths'])).toEqual(['e3-abs-row', 'e3-node-row', 'e3-rel-row']);
  });

  it('REQ-KER-011 新 id 加载内核随带的包即受限', async () => {
    const p = await observe('@guling-e2e/e4-kernel', 'e4');
    // E4 (the gap, both versions): a configuration-only bundle gives the instance `bash` with the switch off.
    expect(p.tools).toContain('bash');
    for (const id of ['e4-bash-row', 'e4-web-row', ...(RC2 ? ['e4-mcpm-row'] : [])]) expect(p.dump.text).toContain(`- id: ${id}`);
    expect(restricted(p, ['@guling-e2e/e4-kernel'])).toEqual(RC2 ? ['e4-bash-row', 'e4-mcpm-row', 'e4-web-row'] : ['e4-bash-row', 'e4-web-row']);
  });

  it('REQ-KER-011 行 name 的解析基准与顺序', async () => {
    // E5: the profile's own copy of a package name shadows the install tree's (the shadow's tool, not bash) ...
    const shadow = await observe('@guling-e2e/e5-shadow', 'e5a');
    expect(shadow.tools).toContain('e5_shadow');
    expect(shadow.tools).not.toContain('bash');
    expect(existsSync(marker('e5-shadow'))).toBe(true);
    expect(restricted(shadow, ['@guling-e2e/e5-shadow', '@deepseek-ai/dsh-tool-bash'])).toEqual(['e5-shadow-row']);
    // ... a copy that fails to load does not fall back to the install tree ...
    const broken = await observe('@guling-e2e/e5-broken', 'e5b');
    expect(broken.tools).not.toContain('bash');
    expect(restricted(broken, ['@guling-e2e/e5-broken'])).toEqual(['e5-broken-row']);
    // ... and a composition's own fetched package loads from the profile (not restricted only when it is own).
    const own = await observe('@guling-e2e/e5-ownref', 'e5c');
    expect(own.tools).toContain('e5_own');
    expect(restricted(own, ['@guling-e2e/e5-ownref', '@guling-e2e/e5-own'])).toEqual([]);
    expect(restricted(own, ['@guling-e2e/e5-ownref'])).toEqual(['e5-own-row']);
  }, 360_000); // three real-DSH preparations in one case (about 150 s on the development machine)

  it('REQ-KER-011 分组与包含行在 --dump-config 中的形态', async () => {
    const p = await observe('@guling-e2e/e6-group', 'e6');
    // E6: the group row is printed with its children unexpanded under `config` (row key `group`), and the child loads.
    expect(p.dump.text).not.toMatch(/^- id: e6-inner$/m);
    expect(p.dump.text).toMatch(/^ {4}- id: e6-inner$/m);
    expect(p.tools).toContain('bash');
    expect(dialect.profilePreparation.pluginRowPackages.nestedRestricted).toBe(true);
    expect(parseRowShapes(p.dump.text).find((r) => r.id === 'e6-grp')!.nested).toBe(true);
    expect(restricted(p, ['@guling-e2e/e6-group'])).toEqual(['e6-grp']);
    // The include form: printed unexpanded too (its entries stay under `config`); and a row with only allowed row keys
    // loading an allowed package but carrying nested entries is restricted by the nested-entry step on its own.
    const inc = await prepared({ version: VERSION, bin: BIN, modelUrl: sim.url }, POLICY, ['@guling-e2e/e6-include'], 'e6i');
    expect(inc.dump.ok, inc.dump.stderr).toBe(true);
    expect(inc.dump.text).not.toMatch(/^- id: e6-inc-inner$/m);
    const shapes = parseRowShapes(inc.dump.text);
    expect(shapes.find((r) => r.id === 'e6-inc')!.nested).toBe(true);
    const allowedNested = shapes.find((r) => r.id === 'e6-allowed-nested')!;
    expect(allowedNested).toMatchObject({ nested: true, keys: ['config', 'id', 'name'] });
    expect(dialect.profilePreparation.rowKeys).toEqual(expect.arrayContaining(allowedNested.keys));
    expect(dialect.profilePreparation.pluginRowPackages.allowed).toContain(allowedNested.pkg);
    expect(restricted(inc, ['@guling-e2e/e6-include'])).toEqual(['e6-allowed-nested', 'e6-inc']);
  });
});
