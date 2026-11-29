// Contract suite against the real DSH kernel (REQ-KER-006, AC9) plus DSH-specific baseline checks (AC5).
// kernel:check runs this file against a candidate DSH via KERNEL_CHECK_* variables.
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runContractSuite, startToolServer, TURN_GATE_OUTSIDE_METHODS } from '@guling/kernel-contract';
import { KernelProfile, withInstanceSecrets } from '@guling/kernel-port';
import { buildEnv, launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DIALECTS, DshAdapter, compilePatches, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const PROBE = process.env.KERNEL_CHECK_DIALECT;
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = PROBE ? DIALECTS.find((d) => d.id === PROBE)! : dialectFor(VERSION)!;
const policy = { ...launchPolicyFor(dialect.versionRange[0]!, binPath), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
const newAdapter = () => new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath, ...(PROBE ? { probeDialect: PROBE } : {}) });

runContractSuite(`dsh-${VERSION}`, async () => {
  const rootDir = tempRoot('instances');
  return {
    adapter: newAdapter(),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, ...policy }),
    forbiddenToolNames: dialect.forbiddenToolNames,
    crash: (_id, channel) => channel.kill(),
    relaunch: (plan, secrets) => relaunchLocal(plan, { rootDir, secrets, ...policy }),
    // DSH's bash writing outside the workspace asks first (escalation, T001 E8); it took effect when the file exists.
    nativePermission: {
      newTarget: () => join(rootDir, `outside-${Math.random().toString(36).slice(2, 10)}`),
      prompt: (target) => `[[call:bash ${JSON.stringify({ command: `touch ${target} && echo escalated-ok`, description: 'write outside', sandbox_permissions: 'danger-full-access', justification: 'synthetic contract test' })}]]`,
      done: (target) => existsSync(target),
    },
  };
});

describe(`DSH ${VERSION} 安全基线`, () => {
  let sim: SimModelServer;
  beforeAll(async () => {
    sim = await startSimModel();
  });
  afterAll(async () => {
    await sim.close();
  });

  it('REQ-KER-005 前置层重新开启无效：最终组合中全部禁用行均为禁用，禁止的包不存在或已禁用', () => {
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const root = tempRoot('dump');
    const reEnable = dialect.disabledRows.map((id) => ({ id, disabled: false }));
    // An earlier layer that tries to re-enable every disabled row, between provider and security (the compiler has no
    // such layer any more, spec 036; the security layer must still win over anything placed before it).
    const [provider, security] = compilePatches(dialect, profile);
    const files = [provider!, { name: 'patches/01-reenable.json', content: JSON.stringify(reEnable) }, { ...security!, name: 'patches/02-security.json' }];
    mkdirSync(join(root, 'patches'), { recursive: true });
    mkdirSync(join(root, 'launch'), { recursive: true });
    for (const f of files) writeFileSync(join(root, f.name), f.content);
    const dump = execFileSync(process.execPath, [binPath, '--profile', 'acp', ...files.flatMap((f) => ['--patch', join(root, f.name)]), '--dump-config'], {
      cwd: join(root, 'launch'),
      env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
    }).toString();
    const blocks = dump.split(/\n(?=- id: )/);
    const blockOf = (pred: (b: string) => boolean) => blocks.filter(pred);
    for (const row of dialect.disabledRows) {
      const found = blockOf((b) => b.startsWith(`- id: ${row}\n`));
      // A row absent from the composition cannot run; a present one must be disabled.
      for (const b of found) expect(b, row).toMatch(/\n {2}disabled: true/);
    }
    for (const pkg of dialect.forbiddenPackages) {
      for (const block of blockOf((b) => b.includes(`name: '${pkg}'`))) expect(block, pkg).toMatch(/\n {2}disabled: true/);
    }
    expect(blockOf((b) => b.startsWith('- id: agent-instructions\n'))[0]).toMatch(/projectRootMarkers:\n\s+- '?\.guling-root'?/);
  });

  it('REQ-KER-005 模型请求中没有技能目录（宿主技能不可见）', async () => {
    const rootDir = tempRoot('skills');
    const adapter = newAdapter();
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: 'skills-1', profile }), { GULING_MODEL_KEY: 'k' }), { rootDir, secrets: {}, ...policy });
    const driver = await adapter.connect(channel, profile);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    await driver.prompt(s.sessionId, '[[say:skills-check]]');
    const payload = JSON.stringify(sim.requests.at(-1)!.body);
    expect(payload).toContain('skills-check');
    expect(payload).not.toContain('<available_skills>');
    await driver.shutdown();
  });

  it('ADR-0017 R16 原地重启保留的 DSH_HOME 上，最终组合中的禁用行仍为禁用', async () => {
    const rootDir = tempRoot('r16');
    const adapter = newAdapter();
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const plan = adapter.plan({ instanceId: 'r16-1', profile });
    const channel = launchLocal(withInstanceSecrets(plan, { GULING_MODEL_KEY: 'k' }), { rootDir, secrets: {}, ...policy });
    const driver = await adapter.connect(channel, profile);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    await driver.prompt(s.sessionId, '[[say:r16]]');
    await channel.kill(); // crash: the kernel's own state stays in dsh-home
    // Compose the configuration the restarted kernel would get: the plan's own arguments and environment (from the
    // dialect), with the kept DSH_HOME. Guling only points DSH at the directory; it never reads the files inside.
    // More conservative than a real restart: HOME and DSH_AGENTS_HOME still hold whatever the old process left.
    const root = join(rootDir, 'r16-1');
    const args = plan.args.map((a) => a.split('${INSTANCE_ROOT}').join(root));
    const dump = execFileSync(plan.command, [...args, '--dump-config'], { cwd: join(root, plan.launchDir), env: buildEnv(withInstanceSecrets(plan, { GULING_MODEL_KEY: 'k' }), root, {}, policy.allowedEnv, policy.allowedInstanceSecrets) }).toString();
    const blocks = dump.split(/\n(?=- id: )/);
    for (const row of dialect.disabledRows) {
      for (const b of blocks.filter((x) => x.startsWith(`- id: ${row}\n`))) expect(b, row).toMatch(/\n {2}disabled: true/);
    }
  });
});

/** The final composition DSH computes for a plan, without starting it (the plan's own files, arguments and env). */
const dumpOf = (plan: ReturnType<DshAdapter['plan']>, label: string) => {
  const root = tempRoot(`np-${label}`);
  const full = withInstanceSecrets(plan, { GULING_MODEL_KEY: 'k' });
  for (const dir of [...(full.dirs ?? []), full.launchDir]) mkdirSync(join(root, dir), { recursive: true });
  for (const f of full.files) {
    mkdirSync(join(root, f.path, '..'), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
  }
  const args = full.args.map((a) => a.split('${INSTANCE_ROOT}').join(root));
  try {
    return execFileSync(full.command, [...args, '--dump-config'], { cwd: join(root, full.launchDir), env: buildEnv(full as never, root, {}, policy.allowedEnv, policy.allowedInstanceSecrets) })
      .toString()
      .split(root)
      .join('<root>');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe(`DSH ${VERSION} 非生产宿主（规格 038 设计第 8 节，ADR-0043）`, () => {
  it('REQ-KER-005 非生产 profile 的启动组合与空间实例相同', () => {
    const adapter = newAdapter();
    const models = [{ id: 'sim-orchestrator', contextWindow: 131072 }];
    const space = KernelProfile.parse({ modelGateway: { baseUrl: 'http://172.30.20.40:8090/v1', apiKeyEnv: 'GULING_MODEL_KEY', models, defaultModel: 'sim-orchestrator' } });
    // RuntimePool.start on a nonprod host: the same profile with the gateway's kernel-np listener.
    const nonprod = { ...space, modelGateway: { ...space.modelGateway, baseUrl: 'http://172.30.21.40:8090/v1' } };
    const a = adapter.plan({ instanceId: 'np-same-1', profile: space });
    const b = adapter.plan({ instanceId: 'np-same-1', profile: nonprod });
    // Same command, arguments, environment names, directories and file set; only the gateway address differs.
    expect(JSON.stringify(b).split('172.30.21.40').join('172.30.20.40')).toBe(JSON.stringify(a));
    const dumpA = dumpOf(a, 'space');
    const dumpB = dumpOf(b, 'trial');
    expect(dumpB).toContain('172.30.21.40');
    expect(dumpB.split('172.30.21.40').join('172.30.20.40')).toBe(dumpA);
    // And the composition keeps every disabled row disabled (same security baseline as space instances).
    const blocks = dumpB.split(/\n(?=- id: )/);
    for (const row of dialect.disabledRows) {
      const found = blocks.filter((x) => x.startsWith(`- id: ${row}\n`));
      // Every disabled row must actually appear once (a missing row would otherwise pass silently).
      expect(found, row).toHaveLength(1);
      expect(found[0], row).toMatch(/\n {2}disabled: true/);
    }
  });
});

describe(`DSH ${VERSION} 模型凭据与模型端拒绝（规格 013，接触面清单）`, () => {
  let sim: SimModelServer;
  beforeAll(async () => {
    sim = await startSimModel();
  });
  afterAll(async () => {
    await sim.close();
  });
  const profileOf = () => KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const sent = (marker: string, from: number) => sim.requests.slice(from).filter((r) => JSON.stringify(r.body).includes(marker));

  it('REQ-MOD-001 模型端 403：恰好请求一次、prompt 以错误结束、无事件；同一会话之后仍被拒', async () => {
    const rootDir = tempRoot('refuse');
    const adapter = newAdapter();
    const profile = profileOf();
    const channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: 'refuse-1', profile }), { GULING_MODEL_KEY: 'k-refuse' }), { rootDir, secrets: {}, ...policy });
    const driver = await adapter.connect(channel, profile);
    const events: { type: string; sessionId?: string }[] = [];
    driver.onEvent((e) => void events.push(e as never));
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    const marker = `refused-${Date.now()}`;
    const before = sim.requests.length;
    const refused = await driver.prompt(s.sessionId, `[[fail:403]] ${marker}`).then(() => undefined, (e: unknown) => e);
    // Guling shows the gateway's own refusal text (core turn-failure): DSH must keep "<status>: <error object>" in the detail.
    expect(refused).toMatchObject({ code: 'rpc-failed', detail: expect.stringMatching(/ 403: \{.*"message":"sim-model scripted failure"/) });
    expect(sent(marker, before)).toHaveLength(1); // no retry
    expect(events.filter((e) => e.sessionId === s.sessionId)).toEqual([]);
    // The refused message stays in the history without a reply: the same session is refused again.
    const again = sim.requests.length;
    await expect(driver.prompt(s.sessionId, '[[say:again]]')).rejects.toThrow();
    expect(sent(marker, again)).toHaveLength(1);
    await driver.shutdown();
  });

  it('ADR-0020 原地重启换用新凭据后，模型端看到的是新凭据（保留的 DSH_HOME 中的状态不优先于环境变量）', async () => {
    const rootDir = tempRoot('cred');
    const adapter = newAdapter();
    const profile = profileOf();
    const plan = adapter.plan({ instanceId: 'cred-1', profile });
    const opts = { rootDir, secrets: {}, ...policy };
    const first = launchLocal(withInstanceSecrets(plan, { GULING_MODEL_KEY: 'k-old' }), opts);
    const d1 = await adapter.connect(first, profile);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s1 = await d1.openSession({ workingDirectory: ws, toolMounts: [] });
    await d1.prompt(s1.sessionId, '[[say:cred-old]]');
    expect(sent('cred-old', 0).at(-1)!.headers.authorization).toBe('Bearer k-old');
    await first.kill(); // local kill keeps the instance directory (dsh-home included)
    const second = relaunchLocal(withInstanceSecrets(plan, { GULING_MODEL_KEY: 'k-new' }), opts);
    const d2 = await adapter.connect(second, profile);
    const s2 = await d2.openSession({ workingDirectory: ws, toolMounts: [] });
    await d2.prompt(s2.sessionId, '[[say:cred-new]]');
    expect(sent('cred-new', 0).at(-1)!.headers.authorization).toBe('Bearer k-new');
    await d2.shutdown();
  });
  it('REQ-SES-010 DSH 在回合门控下正常建会话、恢复与关闭', async () => {
    // Spec 039 design 8 (N8): the data plane's transport gate in front of the tool bus — a batch is refused, outside a
    // turn only initialize / notifications/initialized / tools/list / ping pass, GET and DELETE pass without a body.
    const tools = await startToolServer();
    const OUTSIDE = new Set(TURN_GATE_OUTSIDE_METHODS);
    let inTurn = false;
    const refused: string[] = [];
    const gate = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const body = Buffer.concat(chunks);
          if (req.method === 'GET' || req.method === 'DELETE') {
            if (body.length > 0) return void (refused.push(`${req.method}+body`), res.writeHead(400).end());
          } else {
            let msg: unknown;
            try {
              msg = JSON.parse(body.toString('utf8'));
            } catch {
              return void (refused.push('not-json'), res.writeHead(400).end());
            }
            if (Array.isArray(msg)) return void (refused.push('batch'), res.writeHead(400).end());
            const method = (msg as { method?: unknown }).method;
            if (typeof method !== 'string' || (!OUTSIDE.has(method) && !(inTurn && method === 'tools/call'))) return void (refused.push(String(method)), res.writeHead(409).end());
          }
          const headers: Record<string, string> = {};
          for (const h of ['content-type', 'accept', 'x-guling-session', 'mcp-session-id', 'mcp-protocol-version']) if (typeof req.headers[h] === 'string') headers[h] = req.headers[h];
          const r = await fetch(tools.url, { method: req.method ?? 'POST', headers, ...(body.length > 0 ? { body } : {}) });
          res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
          res.end(Buffer.from(await r.arrayBuffer()));
        })().catch(() => {
          if (!res.headersSent) res.writeHead(502).end();
          else res.destroy();
        });
      });
    });
    await new Promise<void>((r) => gate.listen(0, '127.0.0.1', r));
    const gateUrl = `http://127.0.0.1:${(gate.address() as AddressInfo).port}/mcp`;
    const rootDir = tempRoot('gate');
    const adapter = newAdapter();
    const profile = profileOf();
    const plan = withInstanceSecrets(adapter.plan({ instanceId: 'gate-1', profile }), { GULING_MODEL_KEY: 'k-gate' });
    const opts = { rootDir, secrets: {}, ...policy };
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const mounts = [{ name: 'guling', url: gateUrl, headers: { 'x-guling-session': `gls_${'g'.repeat(43)}` } }];
    try {
      const first = launchLocal(plan, opts);
      const d1 = await adapter.connect(first, profile);
      // Outside a turn: the session opens (initialize, tools/list).
      const s = await d1.openSession({ workingDirectory: ws, toolMounts: mounts });
      inTurn = true;
      const r = await d1.prompt(s.sessionId, `[[call:${adapter.mountedToolName('guling', 'whoami')} {}]]`);
      inTurn = false;
      expect(r.stopReason).toBe('end_turn');
      expect(tools.calls.length).toBe(1);
      // Recovery (ADR-0017): the instance restarts with its DSH_HOME and the session resumes outside a turn.
      await first.kill();
      const second = relaunchLocal(plan, opts);
      const d2 = await adapter.connect(second, profile);
      await d2.resumeSession(s.sessionId, { workingDirectory: ws, toolMounts: mounts });
      await d2.closeSession(s.sessionId);
      await d2.shutdown();
      // DSH 0.2.2 probes `server/discover` before `initialize`; the gate refuses it (409, not in the allowlist) and DSH
      // falls back to `initialize` (finding recorded in the design's measurements). Nothing else is ever refused.
      expect(refused.filter((m) => m !== 'server/discover')).toEqual([]);
    } finally {
      await new Promise((r) => gate.close(r));
      await tools.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe(`DSH ${VERSION} 回复长度上限`, () => {
  // 2026-11-29: caps are per model (8192 for a deepseek-chat-type model next to a 64000 one) — the default model's own applies.
  it('REQ-MOD-001 profile 的 maxTokens 限定请求的 max_completion_tokens（缺省时为上下文余量，超出部分模型的输出上限）；按模型各自生效', async () => {
    const sim = await startSimModel();
    try {
      const rootDir = tempRoot('max-tokens');
      const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator', contextWindow: 131072, maxTokens: 8192 }, { id: 'sim-wide', contextWindow: 131072, maxTokens: 64000 }], defaultModel: 'sim-orchestrator' } });
      const adapter = newAdapter();
      const channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: 'max-tokens-1', profile }), { GULING_MODEL_KEY: 'k' }), { rootDir, secrets: {}, ...policy });
      const driver = await adapter.connect(channel, profile);
      const ws = join(rootDir, 'ws', 'u');
      mkdirSync(ws, { recursive: true });
      const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
      const before = sim.requests.length;
      await driver.prompt(s.sessionId, '[[say:max-tokens]]');
      const asked = sim.requests.slice(before).map((r) => (r.body as { max_completion_tokens?: number; max_tokens?: number }).max_completion_tokens ?? (r.body as { max_tokens?: number }).max_tokens);
      expect(asked.length).toBeGreaterThan(0);
      for (const n of asked) expect(n).toBeLessThanOrEqual(8192);
      // The default model's own cap (not the other model's 64000, not the context remainder).
      expect(asked).toContain(8192);
      await driver.shutdown();
    } finally {
      await sim.close();
    }
  });
});
