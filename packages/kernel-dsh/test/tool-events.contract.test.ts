// Spec 042 contract tests against the real DSH (production version unless KERNEL_CHECK_VERSION), locally without gVisor:
// tool-call events carry the dialect's category, skill name and file locations (AC8, T001 E1); `toolOrigin` tells the
// kernel's own tools from MCP and plugin tools, and the plugin-free tool set per policy is the dialect's list (E4); a
// member-disabled plugin row removes its tool and keeps the skill (AC6, E5); `/name` at the start of a prompt is expanded
// by the kernel into the first model request (E2, dialect `slashSkillInvocation`). The synthetic fixtures `wb-demo` and `mcp-stdio` are installed with the adapter's own `dsh plugin add` from a
// loopback registry on 127.0.0.1:18082.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type CompositionPolicy, type HarnessEvent } from '@guling/kernel-port';
import { relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildAll } from '../../../tools/plugin-fixtures/src/build.ts';
import { dialectFor, DshAdapter } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const PORT = 18082;
const run = promisify(execFile);
const dialect = dialectFor(VERSION)!;
// Spec 043 (kernel review M2): with the authoring composition the Creator skills directory is given, as in production.
const adapter = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, ...(dialect.capabilities.authoringComposition ? { creatorSkillsDir: localCreatorSkillsDir(BIN) } : {}) });

const packages = new Map<string, { version: string; file: string; integrity: string; data: Buffer; manifest: Record<string, unknown> }>();
const roots: { name: string; version: string }[] = [];
let registry: Server;
let sim: SimModelServer;
beforeAll(async () => {
  for (const b of buildAll().filter((x) => x.fixture === 'wb-demo' || x.fixture === 'mcp-stdio')) {
    roots.push({ name: b.root.name, version: b.root.version });
    for (const p of b.packages) packages.set(p.name, { version: p.version, file: p.file, integrity: p.integrity, data: p.bytes, manifest: p.manifest });
  }
  registry = createServer((req, res) => {
    const url = req.url ?? '/';
    const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    if (tgz) {
      const p = packages.get(decodeURIComponent(tgz[1]!));
      if (!p || p.file !== tgz[2]) return void res.writeHead(404).end();
      return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(p.data);
    }
    const name = decodeURIComponent(url.slice(1));
    const p = packages.get(name);
    if (!p) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const { scripts: _s, ...manifest } = p.manifest;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: p.version }, versions: { [p.version]: { ...manifest, dist: { tarball: `http://127.0.0.1:${PORT}/${name}/-/${p.file}`, integrity: p.integrity } } } }));
  });
  await new Promise<void>((r) => registry.listen(PORT, '127.0.0.1', r));
  sim = await startSimModel();
});
afterAll(async () => {
  registry.closeAllConnections();
  await new Promise((r) => registry.close(() => r(null)));
  await sim.close();
});

async function instance(id: string, policy: CompositionPolicy, memberDisabledRows: string[] = [], withPlugins = true) {
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const rootDir = tempRoot('tools');
  const plan = withInstanceSecrets(adapter.plan({ instanceId: id, profile, composition: { policy, memberDisabledRows } }), { GULING_MODEL_KEY: 'k' });
  const inst = join(rootDir, id);
  for (const d of [...(plan.dirs ?? []), plan.launchDir, 'home/.config/pnpm']) mkdirSync(join(inst, d), { recursive: true });
  const env = { PATH: process.env.PATH ?? '', HOME: join(inst, 'home'), DSH_HOME: join(inst, 'dsh-home'), DSH_AGENTS_HOME: join(inst, 'agents-home'), DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', ...adapter.profilePreparation!.prepEnv };
  for (const r of withPlugins ? roots.toSorted((a, b) => a.name.localeCompare(b.name)) : []) {
    const add = adapter.profilePreparation!.addCommand(r, `http://127.0.0.1:${PORT}/`);
    await run(process.execPath, [BIN, ...add.args], { cwd: join(inst, plan.launchDir), env, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  }
  const channel = relaunchLocal(plan, { rootDir, secrets: {}, ...launchPolicyFor(VERSION, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
  const driver = await adapter.connect(channel, profile);
  const ws = join(rootDir, 'ws', 'u');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'note.txt'), 'synthetic note\n');
  const { sessionId } = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
  const events: HarnessEvent[] = [];
  driver.onEvent((e) => void (e.sessionId === sessionId && events.push(e)));
  const ask = async (text: string) => {
    const from = events.length;
    await driver.prompt(sessionId, text);
    return events.slice(from);
  };
  const say = async (text: string) => (await ask(text)).flatMap((e) => (e.type === 'message.delta' ? [e.text] : [])).join('');
  return { driver, ask, say };
}
const toolsOf = (reply: string) => JSON.parse(reply.replace(/^TOOLS:/, '')) as string[];

describe(`DSH ${VERSION} 工具调用事件与来源（规格 042 AC6、AC8）`, () => {
  it('REQ-CH-008 工具调用事件带方言判定的类别、skill 名与位置', async () => {
    const i = await instance('tool-events', 'personal');
    try {
      for (let k = 0; k < 30 && !(await i.say('[[say:@tools]]')).includes('fixture_add'); k++) await new Promise((r) => setTimeout(r, 1000));
      const calls = async (text: string) => (await i.ask(text)).filter((e) => e.type === 'tool.call');
      expect(await calls('[[call:wb_echo {"text":"hi"}]]')).toEqual([expect.objectContaining({ title: 'wb_echo', category: 'other' })]);
      expect((await calls('[[call:skill {"name":"wb-notes"}]]'))[0]).toMatchObject({ title: 'skill', category: 'skill', skillName: 'wb-notes' });
      expect((await calls('[[call:read {"file_path":"note.txt"}]]'))[0]).toMatchObject({ title: 'read', category: 'other', locations: ['note.txt'] });
      expect((await calls('[[call:subagent {"description":"合成子任务","prompt":"[[say:SUB-OK]]"}]]'))[0]).toMatchObject({ title: 'subagent', category: 'subagent' });
      const mcp = (await calls('[[call:mcp__fxstdio__fixture_add {"a":1,"b":2}]]'))[0]!;
      expect(mcp).toMatchObject({ category: 'other' });
      expect(mcp).not.toHaveProperty('skillName');
      // A skill name that fails the format is dropped, never passed through.
      const bad = (await calls('[[call:skill {"name":"../etc"}]]'))[0];
      expect(bad).not.toHaveProperty('skillName');
    } finally {
      await i.driver.shutdown();
    }
  });

  it('REQ-CH-008 toolOrigin 区分内核自带工具、MCP 工具与插件工具', async () => {
    const i = await instance('tool-origin', 'personal');
    try {
      let tools: string[] = [];
      for (let k = 0; k < 30 && !(tools = toolsOf(await i.say('[[say:@tools]]'))).includes('mcp__fxstdio__fixture_add'); k++) await new Promise((r) => setTimeout(r, 1000));
      for (const t of tools) {
        const o = adapter.toolOrigin(t, 'personal');
        if (t === 'wb_echo') expect(o, t).toEqual({ kind: 'other' });
        else if (t.startsWith('mcp__')) expect(o, t).toEqual({ kind: 'mcp', server: 'fxstdio' });
        else expect(o, t).toEqual({ kind: 'builtin' });
      }
    } finally {
      await i.driver.shutdown();
    }
  });

  it('REQ-PLG-003 按行停用写入实例的最后一层 patch 后该行的工具消失', async () => {
    const i = await instance('row-disable', 'personal', ['fx-wb-tool']);
    try {
      await new Promise((r) => setTimeout(r, 2000));
      expect(toolsOf(await i.say('[[say:@tools]]'))).not.toContain('wb_echo');
      expect(await i.say('[[say:@has:wb-notes]]')).toBe('HAS:wb-notes:yes');
    } finally {
      await i.driver.shutdown();
    }
  });

  it('REQ-PLG-003 成员停用内置工具行（规格 055）与极简模式后，这些行的工具消失、其余仍在', async () => {
    const minimal = adapter.builtinCatalog().modes.find((m) => m.id === 'minimal')!.disabledRows;
    const i = await instance('builtin-disable', 'personal', [...new Set(['tool-bash', ...minimal])].toSorted(), false);
    try {
      const tools = toolsOf(await i.say('[[say:@tools]]'));
      for (const gone of ['bash', 'skill', 'subagent', 'grep', 'glob', 'workflow', 'todo_write']) expect(tools, gone).not.toContain(gone);
      for (const kept of ['read', 'write', 'edit']) expect(tools, kept).toContain(kept);
    } finally {
      await i.driver.shutdown();
    }
  });

  it('REQ-CH-008 无插件时模型可见的工具恰为方言登记的内核自带工具（E4，三种组合策略；创作组合另加 authoring）', async () => {
    const t = dialect.tools;
    const policies: CompositionPolicy[] = ['baseline', 'personal', 'personal-no-local-tools', ...(dialect.capabilities.authoringComposition ? (['authoring'] as const) : [])];
    for (const policy of policies) {
      const i = await instance(`builtin-${policy}`, policy, [], false);
      try {
        let tools: string[] = [];
        for (let k = 0; k < 30 && !(tools = toolsOf(await i.say('[[say:@tools]]'))).includes('todo_write'); k++) await new Promise((r) => setTimeout(r, 1000));
        // MCP resource helpers appear only with an MCP server configured; everything else is exactly the dialect's list.
        expect(tools.filter((x) => !t.mcpHelperNames.includes(x)).toSorted(), policy).toEqual([...(t.builtinNames[policy] ?? [])].toSorted());
        for (const x of tools) expect(adapter.toolOrigin(x, policy), `${policy}:${x}`).toEqual({ kind: 'builtin' });
      } finally {
        await i.driver.shutdown();
      }
    }
  });

  it('REQ-PLG-001 行首 /skill 名由内核展开进第一个模型请求（E2，kernel review M2）', async () => {
    expect(dialect.tools.slashSkillInvocation).toBe('kernel-expands');
    const i = await instance('slash-skill', 'personal');
    try {
      for (let k = 0; k < 30 && (await i.say('[[say:@has:wb-notes]]')) !== 'HAS:wb-notes:yes'; k++) await new Promise((r) => setTimeout(r, 1000));
      const firstFor = async (text: string) => {
        const from = sim.requests.length;
        await i.say(text);
        const first = sim.requests.slice(from).find((r) => JSON.stringify(r.body.messages ?? []).includes(text));
        expect(first, `a model request for ${text}`).toBeDefined();
        return JSON.stringify(first!.body.messages);
      };
      // Control: without the slash the skill body (not its listed description) is absent.
      const BODY = '这是合成的示例说明';
      expect(await firstFor('不带斜杠的合成请求')).not.toContain(BODY);
      // The skill arrives expanded in the very first request (no `skill` tool call needed).
      const context = await firstFor('/wb-notes 请处理这条合成请求');
      expect(context).toContain('skill_content name=');
      expect(context).toContain(BODY);
    } finally {
      await i.driver.shutdown();
    }
  });

});
