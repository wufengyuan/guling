// Spec 040 contract tests against the real DSH (production version unless KERNEL_CHECK_VERSION): the personal capability
// set (AC1, AC2), native permission requests through the platform handler (AC10), skills without local tools (AC12),
// turns under a model turn gate (AC14) and the read-only preset instructions with a writable work/ (AC15).
// Runs DSH locally (no gVisor); synthetic data only.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type CompositionPolicy, type KernelPermissionRequest } from '@guling/kernel-port';
import { buildEnv, launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DIALECTS, DshAdapter, dialectFor, parseRowShapes } from '../src/index.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const PROBE = process.env.KERNEL_CHECK_DIALECT;
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = PROBE ? DIALECTS.find((d) => d.id === PROBE)! : dialectFor(VERSION)!;
const policy = { ...launchPolicyFor(dialect.versionRange[0]!, binPath), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
const newAdapter = () => new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath, ...(PROBE ? { probeDialect: PROBE } : {}) });

let sim: SimModelServer;
/** Model turn gate (AC14): a proxy in front of the scripted model that answers 409 outside the window. */
let gate: { url: string; open: boolean; refused: number; close(): Promise<void> };
beforeAll(async () => {
  sim = await startSimModel();
  const g = { url: '', open: true, refused: 0, close: async () => {} };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === 'POST' && !g.open) {
      g.refused += 1;
      res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":{"type":"outside-turn","code":"outside-turn","message":"当前不在对话回合中，模型请求被拒绝"}}');
      return;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'content-length', 'connection'].includes(k)) headers[k] = v;
    const r = await fetch(`${sim.url.replace(/\/v1$/, '')}${req.url}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
    if (r.body) for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) res.write(c);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  g.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  g.close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(() => r(null))); };
  gate = g;
});
afterAll(async () => {
  await gate.close();
  await sim.close();
});

const profileOf = (baseUrl = sim.url) => KernelProfile.parse({ modelGateway: { baseUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
const composition = (p: CompositionPolicy) => ({ policy: p, memberDisabledRows: [] as string[] });

/** The resolved configuration for a plan, through the adapter's documented verify command. */
function dump(policyName: CompositionPolicy, extraPatches: { name: string; content: string }[] = []): string {
  const adapter = newAdapter();
  const plan = withInstanceSecrets(adapter.plan({ instanceId: `dump-${policyName}`, profile: profileOf(), composition: composition(policyName) }), { GULING_MODEL_KEY: 'k' });
  const root = tempRoot('pdump');
  for (const dir of [...(plan.dirs ?? []), plan.launchDir]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of plan.files) {
    mkdirSync(join(root, f.path, '..'), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
  }
  const extra = extraPatches.map((x) => {
    writeFileSync(join(root, x.name), x.content);
    return `${root}/${x.name}`;
  });
  const cmd = adapter.profilePreparation!.verifyCommand([...plan.files.map((f) => `${root}/${f.path}`), ...extra]);
  return execFileSync(plan.command, [binPath, ...cmd.args], { cwd: join(root, plan.launchDir), env: buildEnv(plan as never, root, {}, policy.allowedEnv, policy.allowedInstanceSecrets) }).toString();
}

async function personalInstance(id: string, p: CompositionPolicy, baseUrl?: string) {
  const rootDir = tempRoot('personal');
  const adapter = newAdapter();
  const profile = profileOf(baseUrl);
  const plan = withInstanceSecrets(adapter.plan({ instanceId: id, profile, composition: composition(p) }), { GULING_MODEL_KEY: 'k' });
  const opts = { rootDir, secrets: {}, ...policy };
  const channel = launchLocal(plan, opts);
  const driver = await adapter.connect(channel, profile);
  const ws = join(rootDir, 'ws', 'u');
  mkdirSync(ws, { recursive: true });
  return { adapter, profile, plan, opts, channel, driver, ws, root: join(rootDir, id), rootDir };
}
const toolsOf = (from: number) => [...new Set(sim.requests.slice(from).flatMap((r) => (r.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)))].toSorted();

describe(`DSH ${VERSION} 个人能力集（规格 040 AC1、AC2）`, () => {
  it('REQ-KER-010 个人组合开启个人能力行，且行清单等于方言登记的基础行', () => {
    const prep = newAdapter().profilePreparation!;
    for (const p of ['baseline', 'personal', 'personal-no-local-tools'] as const) expect(prep.parseRowList(dump(p)), p).toEqual(prep.baseRows(p));
    const rows = prep.parseRowList(dump('personal'));
    for (const id of dialect.personalRows) expect(rows.find((r) => r.id === id), id).toMatchObject({ enabled: true });
  });

  it('REQ-KER-006 生成的基础行包与真实 --dump-config 相同', () => {
    // Spec 050 AC2: package, row-level keys (without `disabled`) and config digest of every base row, per policy; rows
    // whose config Guling's last layer writes (deployment-dependent) compare package and keys only.
    const prep = dialect.profilePreparation;
    const policies = ['baseline', 'personal', 'personal-no-local-tools', ...(dialect.capabilities.authoringComposition ? (['authoring'] as const) : [])] as const;
    for (const p of policies) {
      const shapes = prep.baseRowShapes[p]!;
      const real = parseRowShapes(dump(p));
      expect(real.map((r) => r.id).toSorted(), p).toEqual(Object.keys(shapes).toSorted());
      for (const r of real) {
        expect(r.pkg, `${p} ${r.id}`).toBe(prep.basePackages[r.id]);
        expect(r.keys.filter((k) => k !== 'disabled'), `${p} ${r.id}`).toEqual([...shapes[r.id]!.keys]);
        expect(r.otherSha256, `${p} ${r.id}`).toBe(shapes[r.id]!.otherSha256);
        if ((prep.layerOwnedConfigRows[p] ?? []).includes(r.id)) expect(shapes[r.id]!.configSha256).toBe('layer-owned');
        else expect(r.configSha256, `${p} ${r.id}`).toBe(shapes[r.id]!.configSha256);
        for (const k of r.keys) expect(prep.rowKeys, k).toContain(k);
      }
      expect(newAdapter().profilePreparation!.restrictedPluginRows!(dump(p), p, new Set()), p).toEqual([]);
    }
  });

  it('NFR-SEC-008 核对命令不求值补丁中的 !!js（配置字段与 disabled 条件中写文件的表达式都不执行）', () => {
    const marker = join(tempRoot('jsprobe'), 'evaluated');
    const write = (tag: string) => `!!js "(process.getBuiltinModule('node:fs').writeFileSync('${marker}-${tag}', 'x'), true)"`;
    const content = [`- id: tool-web`, `  disabled: ${write('disabled')}`, `  config:`, `    probe: ${write('config')}`, ''].join('\n');
    const out = dump('personal', [{ name: 'zz-js-probe.patch.yml', content }]);
    // The expressions reach the resolved configuration as text only.
    expect(out).toContain('writeFileSync');
    expect(existsSync(`${marker}-disabled`)).toBe(false);
    expect(existsSync(`${marker}-config`)).toBe(false);
  });

  it('REQ-KER-010 个人组合保持联网、官方外联与插件管理行禁用', () => {
    const rows = newAdapter().profilePreparation!.parseRowList(dump('personal'));
    for (const id of dialect.personalDisabledRows) for (const r of rows.filter((x) => x.id === id)) expect(r.enabled, id).toBe(false);
  });

  it('REQ-KER-010 个人层覆盖安全层的全部禁用行', () => {
    const rows = newAdapter().profilePreparation!.parseRowList(dump('personal'));
    const covered = new Set([...dialect.personalRows, ...dialect.personalDisabledRows]);
    expect(dialect.disabledRows.filter((r) => !covered.has(r))).toEqual([]);
    for (const id of dialect.disabledRows) {
      const r = rows.find((x) => x.id === id);
      if (r) expect(r.enabled, id).toBe(dialect.personalRows.includes(id));
    }
  });

  it('REQ-KER-010 共享实例仍为安全基线', () => {
    const rows = newAdapter().profilePreparation!.parseRowList(dump('baseline'));
    for (const id of dialect.disabledRows) for (const r of rows.filter((x) => x.id === id)) expect(r.enabled, id).toBe(false);
  });

  it('REQ-KER-010 关闭本地工具恰好禁用 9 行', () => {
    const prep = newAdapter().profilePreparation!;
    const on = prep.parseRowList(dump('personal'));
    const off = prep.parseRowList(dump('personal-no-local-tools'));
    const changed = on.filter((r) => off.find((o) => o.id === r.id)!.enabled !== r.enabled).map((r) => r.id);
    expect(changed.toSorted()).toEqual([...dialect.localToolRows].toSorted());
    expect(changed).toHaveLength(9);
  });

  it('REQ-KER-010 个人组合下 HOME 与 DSH_AGENTS_HOME 跨重启保留', async () => {
    const inst = await personalInstance('home-keep-1', 'personal');
    const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [] });
    await inst.driver.prompt(s.sessionId, '[[say:first]]');
    writeFileSync(join(inst.root, 'home', '.dot-synthetic'), 'x');
    mkdirSync(join(inst.root, 'agents-home', 'skills', 'zz-personal'), { recursive: true });
    writeFileSync(join(inst.root, 'agents-home', 'skills', 'zz-personal', 'SKILL.md'), '---\nname: zz-personal\ndescription: synthetic personal skill\n---\nbody\n');
    await inst.channel.kill();
    const again = relaunchLocal(inst.plan, inst.opts);
    const d2 = await inst.adapter.connect(again, inst.profile);
    try {
      expect(existsSync(join(inst.root, 'home', '.dot-synthetic'))).toBe(true);
      await d2.resumeSession(s.sessionId, { workingDirectory: inst.ws, toolMounts: [] });
      const before = sim.requests.length;
      await d2.prompt(s.sessionId, '[[say:second]]');
      expect(JSON.stringify(sim.requests.slice(before).map((r) => r.body))).toMatch(/available_skills[\s\S]*zz-personal/);
    } finally {
      await d2.shutdown();
    }
  });
});

describe(`DSH ${VERSION} 内核权限请求（规格 040 AC10）`, () => {
  let inst: Awaited<ReturnType<typeof personalInstance>>;
  let sessionId = '';
  const seen: KernelPermissionRequest[] = [];
  let answer: 'allow-once' | 'reject' = 'reject';
  beforeAll(async () => {
    inst = await personalInstance('perm-1', 'personal');
    sessionId = (await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [] })).sessionId;
  });
  afterAll(async () => {
    await inst.driver.shutdown();
  });
  const outside = (name: string) => join(inst.rootDir, `outside-${name}`);
  // eslint-disable-next-line unicorn/consistent-function-scoping -- kept next to the cases that use it
  const touch = (target: string) => `[[call:bash ${JSON.stringify({ command: `touch ${target} && echo escalated-ok`, description: 'write outside', sandbox_permissions: 'danger-full-access', justification: 'synthetic contract test' })}]]`;

  it('REQ-APR-005 共享实例的权限请求仍一律拒绝', async () => {
    // No handler (shared instances never set one): the driver rejects and the command does not run.
    await inst.driver.prompt(sessionId, touch(outside('no-handler')));
    expect(existsSync(outside('no-handler'))).toBe(false);
  });

  it('REQ-APR-005 DSH 在工作区外写入时经权限卡片询问，允许后执行、拒绝后不执行', async () => {
    inst.driver.setPermissionHandler!(async (r) => { seen.push(r); return answer; });
    answer = 'allow-once';
    await inst.driver.prompt(sessionId, touch(outside('allowed')));
    expect(existsSync(outside('allowed'))).toBe(true);
    expect(seen.at(-1)).toMatchObject({ toolName: 'bash', reportedBy: 'instance' });
    expect(JSON.stringify(seen.at(-1)!.input)).toContain('outside-allowed');
    answer = 'reject';
    await inst.driver.prompt(sessionId, touch(outside('rejected')));
    expect(existsSync(outside('rejected'))).toBe(false);
    expect(seen).toHaveLength(2);
  });
});

describe(`DSH ${VERSION} skill、回合门控与 preset 工作目录（规格 040 AC12、AC14、AC15）`, () => {
  it('REQ-PLG-007 关闭本地工具时 skill 脚本不可执行', async () => {
    const inst = await personalInstance('nolocal-1', 'personal-no-local-tools');
    try {
      mkdirSync(join(inst.ws, '.git'), { recursive: true });
      mkdirSync(join(inst.ws, '.agents', 'skills', 'zz-script'), { recursive: true });
      writeFileSync(join(inst.ws, '.agents', 'skills', 'zz-script', 'SKILL.md'), '---\nname: zz-script\ndescription: runs a script (synthetic)\n---\nRun ./run.sh with bash.\n');
      const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [] });
      const before = sim.requests.length;
      await inst.driver.prompt(s.sessionId, '[[say:hello]]');
      const tools = toolsOf(before);
      expect(tools).toContain('skill');
      for (const t of ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'workflow', 'working_directory', 'job_list']) expect(tools, t).not.toContain(t);
      expect(JSON.stringify(sim.requests.at(-1)!.body)).toContain('zz-script');
    } finally {
      await inst.driver.shutdown();
    }
  });

  it('REQ-SES-010 DSH 在模型回合门控下完成回合、子 agent 与工作流', async () => {
    const inst = await personalInstance('gate-1', 'personal', gate.url);
    try {
      const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [] });
      gate.open = false;
      const refusedBefore = gate.refused;
      // Outside the turn nothing is asked of the model; inside the turn every request passes.
      const turn = async (text: string) => {
        gate.open = true;
        try {
          return await inst.driver.prompt(s.sessionId, text);
        } finally {
          gate.open = false;
        }
      };
      expect(await turn('[[say:plain]]')).toEqual({ stopReason: 'end_turn' });
      expect(await turn('[[call:subagent {"description":"probe","prompt":"say hi"}]]')).toEqual({ stopReason: 'end_turn' });
      expect(await turn('[[call:workflow {"script":"return 1","meta":{"name":"probe","description":"synthetic probe"}}]]')).toEqual({ stopReason: 'end_turn' });
      await new Promise((r) => setTimeout(r, 2000));
      expect(gate.refused - refusedBefore).toBe(0);
    } finally {
      gate.open = true;
      await inst.driver.shutdown();
    }
  });

  it('REQ-SES-010 个人实例 preset 会话的工作目录可写且读到只读的 preset 说明', async () => {
    const inst = await personalInstance('preset-1', 'personal');
    try {
      const t = join(inst.rootDir, 'pws', 'T');
      const pdir = join(t, 'S', 'M', '.guling-presets', 'p-0123456789abcdef0123456789abcdef');
      mkdirSync(join(pdir, 'work'), { recursive: true });
      writeFileSync(join(t, '.guling-root'), '');
      writeFileSync(join(t, 'AGENTS.md'), 'TENANT-MARK-C');
      writeFileSync(join(t, 'S', 'AGENTS.md'), 'SPACE-MARK-C');
      writeFileSync(join(t, 'S', 'M', 'AGENTS.md'), 'MEMBER-MARK-C');
      writeFileSync(join(pdir, 'AGENTS.md'), 'PRESET-MARK-C');
      chmodSync(join(pdir, 'AGENTS.md'), 0o444);
      const s = await inst.driver.openSession({ workingDirectory: join(pdir, 'work'), toolMounts: [] });
      await inst.driver.prompt(s.sessionId, '[[call:bash {"command":"echo w > work.txt && echo ok","description":"write in work"}]]');
      expect(existsSync(join(pdir, 'work', 'work.txt'))).toBe(true);
      const body = JSON.stringify(sim.requests.at(-1)!.body);
      for (const m of ['PRESET-MARK-C', 'MEMBER-MARK-C', 'SPACE-MARK-C', 'TENANT-MARK-C']) expect(body, m).toContain(m);
    } finally {
      await inst.driver.shutdown();
    }
  });
});
