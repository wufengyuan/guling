// Spec 044 T005 contract (real DSH, production version unless KERNEL_CHECK_VERSION; T001 E1): the dialect's optional
// `mcpServersOf` extracts the MCP rows of the synthetic data sample and of the same-name fixture from the verify command's
// real output — literal names only, `!!js` as null, transports mapped to the port enum — without evaluating anything.
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, type CompositionPolicy } from '@guling/kernel-port';
import { compilePatches, DshAdapter, dialectFor } from '../src/index.ts';
import { localDshBin, productionVersion } from '../src/testing.ts';
import { addAll, freshHome, run, startFixtureRegistry, type FixtureRegistry } from './data-plugin-registry.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const adapter = new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath });
const prep = adapter.profilePreparation!;
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
let registry: FixtureRegistry;
let dump = '';

async function verify(env: NodeJS.ProcessEnv, policy: CompositionPolicy, dataDisabledRows: string[] = []): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'guling-dsh-mcpdef-'));
  const patches = compilePatches(dialectFor(VERSION)!, profile, { policy, memberDisabledRows: [], dataDisabledRows });
  for (const p of patches) writeFileSync(join(root, p.name.replace('patches/', '')), p.content);
  const r = await run(env, binPath, prep.verifyCommand(patches.map((p) => join(root, p.name.replace('patches/', '')))).args);
  if (r.status !== 0) throw new Error(r.stderr.slice(-400));
  return r.stdout;
}

beforeAll(async () => {
  registry = await startFixtureRegistry(['synth-data', 'dup-mcp-name', 'synth-data-http']);
  const env = freshHome();
  await addAll(prep, binPath, env, registry.url, [{ name: '@guling-sample/synth-data', version: '1.0.0' }, { name: '@guling-fixture/dup-mcp-name', version: '1.0.0' }, { name: '@guling-sample/synth-data-http', version: '1.0.0' }]);
  dump = await verify(env, 'personal');
}, 300_000);
afterAll(async () => {
  await registry?.close();
});

describe(`DSH ${VERSION} MCP 定义的静态提取（规格 044 T001 E1）`, () => {
  it('REQ-DP-009 声明的行须存在于每个内核版本的参考定义中，同名或无法确定名称的其他 MCP 行即拒绝（方言 mcpServersOf 的真实输出）', () => {
    expect(prep.mcpServersOf, 'the dialect records MCP definitions').toBeDefined();
    const defs = prep.mcpServersOf!(dump);
    expect(defs.filter((d) => d.bundle !== null && /synth-data$|dup-mcp-name/.test(d.bundle)).toSorted((a, b) => a.rowId.localeCompare(b.rowId))).toEqual([
      { rowId: 'dup-dyn-mcp', bundle: '@guling-fixture/dup-mcp-name', serverName: null, transport: 'stdio' },
      { rowId: 'dup-synth-mcp', bundle: '@guling-fixture/dup-mcp-name', serverName: 'synth', transport: 'stdio' },
      { rowId: 'synth-mcp', bundle: '@guling-sample/synth-data', serverName: 'synth', transport: 'stdio' },
    ]);
    // The skill row of the sample is not an MCP row.
    expect(defs.some((d) => d.rowId === 'synth-skills')).toBe(false);
  });

  it('REQ-DP-009 官方 MCP 模板形态的 streamable-http 行被提取为 http 传输与字面量 URL', () => {
    // Spec 046 T001 E1: the official template row (as DSH resolves it) is an `http` row with its literal loopback URL.
    const defs = prep.mcpServersOf!(dump).filter((d) => d.bundle === '@guling-sample/synth-data-http');
    expect(defs).toEqual([{ rowId: 'synthh-mcp', bundle: '@guling-sample/synth-data-http', serverName: 'synthh', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }]);
  });

  it('NFR-SEC-008 提取只取字面量，从不求值组合包中的 !!js', async () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'guling-mcpdef-js-')), 'evaluated');
    const probe = `- id: zz-mcp-probe\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: !!js "(process.getBuiltinModule('node:fs').writeFileSync('${marker}', 'x'), 'probe')"\n    transport: stdio\n`;
    const defs = prep.mcpServersOf!(`${dump}\n# == @guling-fixture/js-probe\n${probe}`);
    expect(defs.find((d) => d.rowId === 'zz-mcp-probe')).toEqual({ rowId: 'zz-mcp-probe', bundle: '@guling-fixture/js-probe', serverName: null, transport: 'stdio' });
    expect(existsSync(marker)).toBe(false);
  });

  it('REQ-DP-009 数据行被停用后出现在最后一层并带 disabled，归属仍为插件', async () => {
    const env = freshHome();
    await addAll(prep, binPath, env, registry.url, [{ name: '@guling-sample/synth-data', version: '1.0.0' }]);
    const rows = prep.parseRowList(await verify(env, 'personal', ['synth-mcp']));
    expect(rows.find((r) => r.id === 'synth-mcp')).toEqual({ id: 'synth-mcp', bundle: '@guling-sample/synth-data', enabled: false });
    expect(rows.find((r) => r.id === 'synth-skills')).toMatchObject({ enabled: true });
  });
});
