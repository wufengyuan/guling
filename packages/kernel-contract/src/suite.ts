// Reusable contract suite for any KernelAdapter (REQ-KER-006). Each DSH dialect must pass it before it is
// added to the support matrix. Test names start with the requirement they verify.
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, executorModelRouting, missingCapabilities, withInstanceSecrets, type HarnessEvent, type PermissionHandler, type KernelAdapter, type KernelDriver, type LaunchPlan, type StdioChannel, type ToolMount } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { CREDENTIAL_HEADER, credentialLabel, markedText, markedValues, startToolServer, type ContractToolServer } from './tool-server.ts';

export interface ContractFactory {
  adapter: KernelAdapter;
  /**
   * Starts a launch plan (locally or through runtime-host). `secrets` are host-held secrets; the model credential
   * travels in the plan (`instanceSecrets`, ADR-0020), so the host must allow `GULING_MODEL_KEY` as an instance secret.
   */
  launch(plan: LaunchPlan, secrets: Record<string, string>): StdioChannel | Promise<StdioChannel>;
  /** Kernel-native tool names that must not be callable in a space instance (local exec, files, network…). */
  forbiddenToolNames: readonly string[];
  /** Ends the instance's process, keeping its directory (a crash). Remote channels' kill() deletes it: not that. */
  crash(instanceId: string, channel: StdioChannel): Promise<void>;
  /** In-place restart keeping the plan's stateDirs (ADR-0017). */
  relaunch(plan: LaunchPlan, secrets: Record<string, string>): StdioChannel | Promise<StdioChannel>;
  /**
   * Spec 040 (kernel review L4): a native action of a personal-composition instance that asks the platform for
   * permission first — the prompt that makes the kernel attempt it, and whether it took effect. Absent: the adapter
   * has no permission forwarding (those cases check only the refusal of personal compositions).
   */
  nativePermission?: { prompt(target: string): string; done(target: string): boolean; newTarget(): string };
}

export interface ContractRig {
  driver: KernelDriver;
  sim: SimModelServer;
  tools: ContractToolServer;
  events: HarnessEvent[];
  workspace: string;
  credentials: string[];
  mount(credential: string): ToolMount[];
}

const MOUNT = 'guling';
/** A per-instance model credential, like the server mints (spec 013): only the shape matters to the kernel. */
const keyFor = (id: string) => ({ GULING_MODEL_KEY: `glm_${id}.contract-${randomBytes(6).toString('hex')}` });
const ORCH = 'sim-orchestrator';
const EXEC = 'sim-executor';

export function newCredential(): string {
  return `gls_${randomBytes(32).toString('base64url')}`;
}

/** Workspace tree /ws/<tenant>/<space>/<user> with AGENTS.md at each level and the root marker. */
function buildWorkspace(root: string, marker: string): string {
  const ws = join(root, 'ws', 't-contract');
  const files: Record<string, string> = {
    [join(ws, marker)]: '',
    [join(ws, 'AGENTS.md')]: 'TENANT-RULE-CONTRACT',
    [join(ws, 's-a', 'AGENTS.md')]: 'SPACE-RULE-CONTRACT',
    [join(ws, 's-a', 'u1', 'AGENTS.md')]: 'USER1-PREF-CONTRACT',
    [join(ws, 's-a', 'u2', 'AGENTS.md')]: 'USER2-PREF-CONTRACT',
    [join(root, 'ws', 'AGENTS.md')]: 'OUTSIDE-MARKER-CONTRACT',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
  }
  return ws;
}

const lastRequestFor = (sim: SimModelServer, needle: string) => sim.requests.toReversed().find((r) => JSON.stringify(r.body).includes(needle));

const toolNames = (body: { tools?: { function: { name: string } }[] }) => (body.tools ?? []).map((t) => t.function.name).toSorted();

/** Records everything written to the kernel's stdin (spec 039 AC3: the ACP initialize we send). */
function tapWrites(channel: StdioChannel, sent: Uint8Array[]): StdioChannel {
  const writer = channel.writable.getWriter();
  return {
    ...channel,
    readable: channel.readable,
    exited: channel.exited,
    kill: () => channel.kill(),
    writable: new WritableStream<Uint8Array>({
      write: (chunk) => {
        sent.push(chunk);
        return writer.write(chunk);
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    }),
  };
}

export function runContractSuite(name: string, makeFactory: () => Promise<ContractFactory>): void {
  describe(`内核契约：${name}`, () => {
    let factory: ContractFactory;
    let channel: StdioChannel;
    let profile: KernelProfile;
    const rig = {} as ContractRig;
    // No host-held model key: each instance gets its own credential in its plan (spec 013 AC2).
    const SECRETS = {};
    let mainPlan: LaunchPlan;
    const sent: Uint8Array[] = [];
    let root: string | undefined;

    beforeAll(async () => {
      factory = await makeFactory();
      rig.sim = await startSimModel({ models: [ORCH, EXEC] });
      rig.tools = await startToolServer();
      rig.events = [];
      rig.credentials = [];
      root = mkdtempSync(join(tmpdir(), `guling-contract-${name}-`));
      profile = KernelProfile.parse({
        modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: ORCH, contextWindow: 131072 }, { id: EXEC, contextWindow: 131072 }], defaultModel: ORCH },
      });
      rig.workspace = buildWorkspace(root, profile.instructionRootMarker);
      mainPlan = withInstanceSecrets(factory.adapter.plan({ instanceId: 'contract-1', profile }), keyFor('contract-1'));
      channel = tapWrites(await factory.launch(mainPlan, SECRETS), sent);
      rig.driver = await factory.adapter.connect(channel, profile);
      rig.driver.onEvent((e) => rig.events.push(e));
      rig.mount = (credential: string) => {
        rig.credentials.push(credential);
        return [{ name: MOUNT, url: rig.tools.url, headers: { [CREDENTIAL_HEADER]: credential } }];
      };
    });

    afterAll(async () => {
      await rig.driver?.shutdown().catch(() => undefined);
      await rig.sim?.close();
      await rig.tools?.close();
      // 9.5a test hygiene: the scratch workspace is removed with the suite.
      if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    });

    const whoami = () => `[[call:${factory.adapter.mountedToolName(MOUNT, 'whoami')} {}]]`;
    const userDir = (u: string) => join(rig.workspace, 's-a', u);

    it('REQ-KER-005 ACP initialize 的 clientCapabilities 为空', () => {
      // Spec 039 AC3: the client never offers file system or terminal access to the kernel (a personal instance's
      // sandbox must not get host-side capabilities through ACP).
      const messages = Buffer.concat(sent).toString('utf8').split('\n').filter((l) => l.trim() !== '').map((l) => {
        try {
          return JSON.parse(l) as { method?: string; params?: { clientCapabilities?: unknown } };
        } catch {
          return {};
        }
      });
      const init = messages.find((m) => m.method === 'initialize');
      // The in-process fake kernel has no ACP stream: nothing is offered at all.
      if (factory.adapter.descriptor.kind === 'fake') expect(init).toBeUndefined();
      else expect(init?.params?.clientCapabilities).toEqual({});
      for (const m of messages) expect(JSON.stringify(m.params ?? {})).not.toMatch(/"(fs|terminal)"\s*:/);
    });

    it('REQ-KER-001 适配器能力满足平台最低要求', () => {
      expect(missingCapabilities(factory.adapter.capabilities)).toEqual([]);
      expect(factory.adapter.descriptor.dialect).not.toBe('');
    });

    it('REQ-KER-002 同实例两个会话的工具调用各自携带本会话凭据', async () => {
      const a = newCredential();
      const b = newCredential();
      const s1 = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(a) });
      const s2 = await rig.driver.openSession({ workingDirectory: userDir('u2'), toolMounts: rig.mount(b) });
      const before = rig.tools.calls.length;
      const [r1, r2] = await Promise.all([rig.driver.prompt(s1.sessionId, whoami()), rig.driver.prompt(s2.sessionId, whoami())]);
      expect([r1.stopReason, r2.stopReason]).toEqual(['end_turn', 'end_turn']);
      const seen = rig.tools.calls.slice(before).map((c) => c.credential);
      expect(seen.toSorted()).toEqual([a, b].toSorted());
      const text = (sid: string) => rig.events.filter((e) => e.type === 'message.delta' && e.sessionId === sid).map((e) => (e as { text: string }).text).join('');
      expect(text(s1.sessionId)).toContain(credentialLabel(a));
      expect(text(s2.sessionId)).toContain(credentialLabel(b));
    });

    it('REQ-KER-003 同实例两个会话可同时使用不同模型', async () => {
      const s1 = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const s2 = await rig.driver.openSession({ workingDirectory: userDir('u2'), toolMounts: rig.mount(newCredential()), model: EXEC });
      await rig.driver.prompt(s1.sessionId, '[[say:model-check-orch]]');
      await rig.driver.prompt(s2.sessionId, '[[say:model-check-exec]]');
      expect(lastRequestFor(rig.sim, 'model-check-orch')?.body.model).toBe(ORCH);
      expect(lastRequestFor(rig.sim, 'model-check-exec')?.body.model).toBe(EXEC);
      await rig.driver.setModel(s1.sessionId, EXEC);
      await rig.driver.prompt(s1.sessionId, '[[say:model-check-switched]]');
      expect(lastRequestFor(rig.sim, 'model-check-switched')?.body.model).toBe(EXEC);
    });

    it('REQ-KER-005 模型可见工具只有挂载工具与适配器声明的原生工具', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      await rig.driver.prompt(s.sessionId, '[[say:tool-list-check]]');
      const seen = (lastRequestFor(rig.sim, 'tool-list-check')?.body.tools ?? []).map((t) => t.function.name);
      const prefix = factory.adapter.mountedToolName(MOUNT, '');
      const unexpected = seen.filter((t) => !t.startsWith(prefix) && !factory.adapter.nativeTools.includes(t));
      expect(unexpected).toEqual([]);
      expect(seen).toContain(factory.adapter.mountedToolName(MOUNT, 'whoami'));
    });

    it('REQ-KER-005 本地执行、文件、网络等原生工具不可调用', async () => {
      expect(factory.forbiddenToolNames.length).toBeGreaterThan(0);
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const before = rig.tools.calls.length;
      for (const tool of factory.forbiddenToolNames) {
        const marker = rig.events.length;
        await rig.driver.prompt(s.sessionId, `[[call:${tool} {}]]`);
        const reply = rig.events.slice(marker).filter((e) => e.type === 'message.delta' && e.sessionId === s.sessionId).map((e) => (e as { text: string }).text).join('');
        expect(reply, tool).toContain('找不到工具');
      }
      expect(rig.tools.calls.length).toBe(before);
    });

    it('REQ-KER-005 AGENTS.md 指令链以根标记为上界且按用户隔离', async () => {
      const s1 = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: [] });
      await rig.driver.prompt(s1.sessionId, '[[say:instr-u1]]');
      const p = JSON.stringify(lastRequestFor(rig.sim, 'instr-u1')?.body);
      expect(p).toContain('TENANT-RULE-CONTRACT');
      expect(p).toContain('SPACE-RULE-CONTRACT');
      expect(p).toContain('USER1-PREF-CONTRACT');
      expect(p).not.toContain('USER2-PREF-CONTRACT');
      expect(p).not.toContain('OUTSIDE-MARKER-CONTRACT');
    });

    it('REQ-KER-009 preset 加入运行中的实例且不影响已有会话', async () => {
      // Spec 036 AC4: a preset session's working directory is a sibling of the member directory holding ONE
      // server-rendered AGENTS.md. Both directories are created after the instance started; observed at the model end.
      const presetDir = (tag: string, sentinel: string) => {
        const dir = join(rig.workspace, 's-a', `u1~p${tag}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'AGENTS.md'), `# 本会话所用 agent\n${sentinel}\n# 平台规则（最后）\nPLATFORM-CLOSING-CONTRACT`);
        return dir;
      };
      const before = rig.events.filter((e) => e.type === 'instance.exited').length;
      const a = await rig.driver.openSession({ workingDirectory: presetDir(randomBytes(4).toString('hex'), 'PRESET-X-SENTINEL'), toolMounts: [] });
      await rig.driver.prompt(a.sessionId, '[[say:hot-a1]] hot-a1');
      const b = await rig.driver.openSession({ workingDirectory: presetDir(randomBytes(4).toString('hex'), 'PRESET-Y-SENTINEL'), toolMounts: [] });
      await rig.driver.prompt(b.sessionId, '[[say:hot-b1]] hot-b1');
      await rig.driver.prompt(a.sessionId, '[[say:hot-a2]] hot-a2');
      const seen = (needle: string) => JSON.stringify(lastRequestFor(rig.sim, needle)?.body);
      for (const marker of ['hot-a1', 'hot-a2']) {
        expect(seen(marker), marker).toContain('PRESET-X-SENTINEL');
        expect(seen(marker), marker).not.toContain('PRESET-Y-SENTINEL');
      }
      expect(seen('hot-b1')).toContain('PRESET-Y-SENTINEL');
      expect(seen('hot-b1')).not.toContain('PRESET-X-SENTINEL');
      // The chain is tenant, space and the one merged file: the member directory (not on the chain) is never read.
      expect(seen('hot-b1')).toContain('TENANT-RULE-CONTRACT');
      expect(seen('hot-b1')).toContain('SPACE-RULE-CONTRACT');
      expect(seen('hot-b1')).not.toContain('USER1-PREF-CONTRACT');
      // Same instance, same session: A's history continues (no restart), and the instance never exited.
      expect(seen('hot-a2')).toContain('hot-a1');
      expect(rig.events.filter((e) => e.type === 'instance.exited').length).toBe(before);
      await rig.driver.closeSession(a.sessionId);
      await rig.driver.closeSession(b.sessionId);
    });

    it('REQ-KER-001 取消进行中的回合', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const pending = rig.driver.prompt(s.sessionId, `[[call:${factory.adapter.mountedToolName(MOUNT, 'slow')} {"ms":20000}]]`);
      const started = Date.now();
      await new Promise((r) => setTimeout(r, 800));
      await rig.driver.cancel(s.sessionId);
      const result = await pending;
      expect(result.stopReason).toBe('cancelled');
      expect(Date.now() - started).toBeLessThan(15000);
    });

    it('REQ-SES-002 健康检查在正常实例上成功（能力声明时）', async () => {
      if (!factory.adapter.capabilities.healthCheck) return;
      expect(rig.driver.healthCheck).toBeTypeOf('function');
      await expect(rig.driver.healthCheck!(5000)).resolves.toBeUndefined();
    });

    it('REQ-KER-001 已关闭的会话不能再发消息', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: [] });
      await rig.driver.closeSession(s.sessionId);
      await expect(rig.driver.prompt(s.sessionId, '[[say:after-close]]')).rejects.toThrow();
    });

    it('NFR-SEC-002 会话凭据不出现在模型请求与内核事件中', () => {
      expect(rig.credentials.length).toBeGreaterThan(0);
      const modelPayload = JSON.stringify(rig.sim.requests.map((r) => r.body));
      const eventPayload = JSON.stringify(rig.events);
      for (const credential of rig.credentials) {
        expect(modelPayload.includes(credential)).toBe(false);
        expect(eventPayload.includes(credential)).toBe(false);
      }
    });

    /** A separate instance per recovery case: crashing it must not affect the shared one. */
    async function ownInstance(): Promise<{ plan: LaunchPlan; channel: StdioChannel; driver: KernelDriver }> {
      const id = `contract-r-${randomBytes(3).toString('hex')}`;
      const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: id, profile }), keyFor(id));
      const ch = await factory.launch(plan, SECRETS);
      return { plan, channel: ch, driver: await factory.adapter.connect(ch, profile) };
    }

    it('REQ-MOD-001 模型凭据：计划声明模型密钥变量；实例凭据作为请求头到达模型端；不进入请求体与事件（规格 013 a/b/d）', async () => {
      const declared = factory.adapter.plan({ instanceId: 'contract-probe', profile });
      expect(declared.secretEnv).toContain(profile.modelGateway.apiKeyEnv);
      expect(declared).not.toHaveProperty('instanceSecrets'); // only the platform sets them
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      await rig.driver.prompt(s.sessionId, '[[say:model-key-check]]');
      const key = mainPlan.instanceSecrets!.GULING_MODEL_KEY!;
      const req = lastRequestFor(rig.sim, 'model-key-check')!;
      expect(req.headers.authorization).toBe(`Bearer ${key}`);
      expect(JSON.stringify(rig.sim.requests.map((r) => r.body))).not.toContain(key);
      expect(JSON.stringify(rig.events)).not.toContain(key);
      expect(JSON.stringify(rig.tools.calls)).not.toContain(key); // nor at the tool bus
    });

    it('REQ-MOD-001 模型端拒绝（403）：回合结束、重试有上限（规格 013 e）', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const marker = `refused-${randomBytes(3).toString('hex')}`;
      const before = rig.sim.requests.length;
      const outcome = await rig.driver.prompt(s.sessionId, `[[fail:403]] ${marker}`).then(
        (r) => `stop:${r.stopReason}`,
        () => 'rejected',
      );
      const attempts = rig.sim.requests.slice(before).filter((r) => JSON.stringify(r.body).includes(marker)).length;
      // Record what the kernel does (kernel-surface.md): it must not end the turn normally, and must not retry forever.
      console.log(JSON.stringify({ contract: 'model-403', outcome, attempts }));
      expect(outcome).not.toBe('stop:end_turn');
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(attempts).toBeLessThanOrEqual(5);
      // The refused message stays in that session's history (no assistant reply), so the session keeps being refused —
      // the user starts a new session (spec 013 edge case). The instance itself stays usable.
      const next = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      expect((await rig.driver.prompt(next.sessionId, '[[say:after-refusal]]')).stopReason).toBe('end_turn');
    });

    it('REQ-SES-002 原地重启后恢复会话：历史延续、新凭据生效、工具集与指令不变、30 秒内就绪', async (ctx) => {
      if (!factory.adapter.capabilities.resume) ctx.skip();
      const inst = await ownInstance();
      const s = await inst.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      await inst.driver.prompt(s.sessionId, '[[say:resume-before]] RESUME-MARKER-1');
      const before = lastRequestFor(rig.sim, 'resume-before')!.body;
      await factory.crash(inst.plan.instanceId, inst.channel);
      const started = Date.now();
      const ch = await factory.relaunch(inst.plan, SECRETS);
      const driver = await factory.adapter.connect(ch, profile);
      expect(Date.now() - started).toBeLessThan(30_000);
      const fresh = newCredential();
      await driver.resumeSession(s.sessionId, { workingDirectory: userDir('u1'), toolMounts: rig.mount(fresh) });
      const calls = rig.tools.calls.length;
      expect((await driver.prompt(s.sessionId, `${whoami()} resume-after`)).stopReason).toBe('end_turn');
      const afterReq = lastRequestFor(rig.sim, 'resume-after')!;
      const after = afterReq.body;
      expect(JSON.stringify(after.messages)).toContain('RESUME-MARKER-1');
      // Spec 013 c: the same instance credential after the restart (observed at the model end only; DSH_HOME untouched).
      expect(afterReq.headers.authorization).toBe(`Bearer ${inst.plan.instanceSecrets!.GULING_MODEL_KEY}`);
      expect(rig.tools.calls.slice(calls).map((c) => c.credential)).toEqual([fresh]);
      // Nothing new became visible across the restart (ADR-0017 R16): same tools, same instructions.
      expect(toolNames(after)).toEqual(toolNames(before));
      // The history the kernel sends after the restart starts with exactly what it sent before (system prompt and
      // instructions included); the next message is the reply to that turn — no newly injected context in between.
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
      expect((after.messages[before.messages.length] as { role?: string } | undefined)?.role).toBe('assistant');
      await expect(driver.resumeSession('00000000-0000-4000-8000-000000000000', { workingDirectory: userDir('u1'), toolMounts: [] })).rejects.toThrow();
      await driver.shutdown();
    });

    it('NFR-AVL-002 同实例 20 个会话原地重启后恢复率 ≥ 95%', async (ctx) => {
      if (!factory.adapter.capabilities.resume) ctx.skip();
      const inst = await ownInstance();
      const sessions = await Promise.all(Array.from({ length: 20 }, () => inst.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) })));
      await Promise.all(sessions.map((s, i) => inst.driver.prompt(s.sessionId, `[[say:rate-${i}-before]]`)));
      await factory.crash(inst.plan.instanceId, inst.channel);
      const driver = await factory.adapter.connect(await factory.relaunch(inst.plan, SECRETS), profile);
      const outcomes = await Promise.all(
        sessions.map(async (s, i) => {
          try {
            await driver.resumeSession(s.sessionId, { workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
            const r = await driver.prompt(s.sessionId, `[[say:rate-${i}-after]]`);
            return r.stopReason === 'end_turn' && JSON.stringify(lastRequestFor(rig.sim, `rate-${i}-after`)?.body.messages ?? []).includes(`rate-${i}-before`);
          } catch {
            return false;
          }
        }),
      );
      expect(outcomes.filter(Boolean).length).toBeGreaterThanOrEqual(19);
      await driver.shutdown();
    });

    // ── Spec 024 AC18 / AC21 / AC32: executor sessions on an executor pool instance (ADR-0014 baseline, its own profile) ──
    describe('REQ-KER-003 执行者会话（执行者池实例）', () => {
      let pool: { driver: KernelDriver; channel: StdioChannel; plan: LaunchPlan } | undefined;
      let poolProfile: KernelProfile;
      beforeAll(async () => {
        // The pool instance's profile lists only the execution model (design revision 1): its default is that model.
        poolProfile = KernelProfile.parse({ modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: EXEC, contextWindow: 131072 }], defaultModel: EXEC } });
        const id = `contract-x-${randomBytes(3).toString('hex')}`;
        const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: id, profile: poolProfile }), keyFor(id));
        const ch = await factory.launch(plan, SECRETS);
        pool = { driver: await factory.adapter.connect(ch, poolProfile), channel: ch, plan };
      });
      afterAll(async () => {
        await pool?.driver.shutdown().catch(() => undefined);
      });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const execDir = () => {
        const dir = join(rig.workspace, '..', `exec-${randomBytes(4).toString('hex')}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, profile.instructionRootMarker), '');
        writeFileSync(join(dir, 'AGENTS.md'), 'EXECUTOR-FIXED-CONTRACT');
        return dir;
      };

      it('REQ-KER-003 执行者会话：并发开子会话、互不影响', async () => {
        expect(executorModelRouting(factory.adapter.capabilities)).not.toBe('none');
        const parentCred = newCredential();
        const parent = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(parentCred) });
        // The parent's tool call is still pending while the child is opened on the pool instance.
        const pending = rig.driver.prompt(parent.sessionId, `[[call:${factory.adapter.mountedToolName(MOUNT, 'slow')} {"ms":3000}]] parent-pending`);
        await new Promise((r) => setTimeout(r, 300));
        const childCred = newCredential();
        const child = await pool!.driver.openSession({ workingDirectory: execDir(), toolMounts: rig.mount(childCred), ...(factory.adapter.capabilities.perSessionModel ? { model: EXEC } : {}) });
        const before = rig.tools.calls.length;
        expect((await pool!.driver.prompt(child.sessionId, `${whoami()} child-exec`)).stopReason).toBe('end_turn');
        expect(lastRequestFor(rig.sim, 'child-exec')?.body.model).toBe(EXEC);
        expect(rig.tools.calls.slice(before).filter((c) => c.tool === 'whoami').map((c) => c.credential)).toEqual([childCred]);
        // Cancelling the child stops only the child; closing it leaves the parent usable.
        const childSlow = pool!.driver.prompt(child.sessionId, `[[call:${factory.adapter.mountedToolName(MOUNT, 'slow')} {"ms":20000}]]`);
        await new Promise((r) => setTimeout(r, 500));
        await pool!.driver.cancel(child.sessionId);
        expect((await childSlow).stopReason).toBe('cancelled');
        expect((await pending).stopReason).toBe('end_turn');
        await pool!.driver.closeSession(child.sessionId);
        expect((await rig.driver.prompt(parent.sessionId, '[[say:parent-after-child]]')).stopReason).toBe('end_turn');
        await rig.driver.closeSession(parent.sessionId);
      });

      it('REQ-KER-003 执行者会话：不指定模型时只用池实例的缺省模型', async () => {
        const s = await pool!.driver.openSession({ workingDirectory: execDir(), toolMounts: rig.mount(newCredential()) });
        const from = rig.sim.requests.length;
        await pool!.driver.prompt(s.sessionId, '[[say:pool-default]] pool-default');
        const models = rig.sim.requests.slice(from).filter((r) => JSON.stringify(r.body).includes('pool-default')).map((r) => r.body.model);
        expect(models.length).toBeGreaterThan(0);
        expect(new Set(models)).toEqual(new Set([EXEC]));
        await pool!.driver.closeSession(s.sessionId);
      });

      it('REQ-KER-003 执行者会话：标记在长上下文中保持原样（取数上限 48 KiB，生产 contextWindow）', async () => {
        const s = await pool!.driver.openSession({ workingDirectory: execDir(), toolMounts: rig.mount(newCredential()) });
        const tool = factory.adapter.mountedToolName(MOUNT, 'marked');
        const from = rig.sim.requests.length;
        // Kernel review M2: at least 48 KiB of marked results in one turn (4 × 13 KiB; the cap is checked before each call,
        // so an executor can receive 48 KiB plus one more result).
        const kib = 13;
        expect([0, 1, 2, 3].reduce((n, i) => n + Buffer.byteLength(markedText(i, kib), 'utf8'), 0)).toBeGreaterThanOrEqual(48 * 1024);
        const calls = [0, 1, 2, 3].map((i) => `[[call:${tool} {"i":${i},"kib":${kib}}]]`).join(' ');
        expect((await pool!.driver.prompt(s.sessionId, `${calls} [[say:marked-done]] marked-run`)).stopReason).toBe('end_turn');
        const requests = rig.sim.requests.slice(from).filter((r) => JSON.stringify(r.body).includes('marked-run'));
        // Request j (j ≥ 1) follows tool results 0 … j−1: each must still carry every marker and marked value verbatim.
        let checked = 0;
        for (const [j, r] of requests.entries()) {
          const body = JSON.stringify(r.body);
          for (let i = 0; i < Math.min(j, 4); i++) {
            for (const v of markedValues(i, kib)) expect(body.includes(`⟦L3⟧${v}⟦/L3⟧`), `request ${j} value ${v}`).toBe(true);
            checked++;
          }
        }
        expect(checked).toBeGreaterThanOrEqual(4);
        await pool!.driver.closeSession(s.sessionId);
      });

      // Spec 024 AC18 (case 5, observation): with a small contextWindow the kernel's long-context handling triggers; what it
      // does to the markers and where it triggers is recorded (kernel-surface.md), and the production limits stay below it.
      it('REQ-KER-003 执行者会话：较小 contextWindow 下长上下文处理的观察', async () => {
        const small = KernelProfile.parse({ modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: EXEC, contextWindow: 8192 }], defaultModel: EXEC } });
        const id = `contract-lc-${randomBytes(3).toString('hex')}`;
        const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: id, profile: small }), keyFor(id));
        const driver = await factory.adapter.connect(await factory.launch(plan, SECRETS), small);
        try {
          const s = await driver.openSession({ workingDirectory: execDir(), toolMounts: rig.mount(newCredential()) });
          const tool = factory.adapter.mountedToolName(MOUNT, 'marked');
          const from = rig.sim.requests.length;
          const calls = [0, 1, 2, 3].map((i) => `[[call:${tool} {"i":${i},"kib":12}]]`).join(' ');
          const outcome = await driver.prompt(s.sessionId, `${calls} [[say:lc-done]] lc-run`).then((r) => r.stopReason, (e: unknown) => `rejected:${String(e).slice(0, 80)}`);
          const requests = rig.sim.requests.slice(from).filter((r) => JSON.stringify(r.body).includes('lc-run') || JSON.stringify(r.body).includes('SYN-L3-'));
          const perRequest = requests.map((r, j) => {
            const body = JSON.stringify(r.body);
            const kept = [0, 1, 2, 3].filter((i) => i < j).map((i) => markedValues(i, 12).every((v) => body.includes(`⟦L3⟧${v}⟦/L3⟧`)));
            // A value present without its markers would be a kernel rewrite that strips them (the security-relevant case).
            const all = [0, 1, 2, 3].flatMap((i) => markedValues(i, 12));
            const bare = all.filter((v) => body.includes(v) && !body.includes(`⟦L3⟧${v}⟦/L3⟧`)).length;
            return { chars: body.length, messages: (r.body.messages ?? []).length, allMarkedKept: kept.every(Boolean), partiallyKept: kept.some(Boolean) || kept.length === 0, valuesPresent: all.filter((v) => body.includes(v)).length, valuesWithoutMarkers: bare };
          });
          console.log(JSON.stringify({ contract: 'executor-long-context', kernel: factory.adapter.descriptor.kind, contextWindow: 8192, outcome, requests: perRequest }));
          expect(requests.length).toBeGreaterThan(0);
          // Whatever the kernel's long-context handling keeps of a marked value, it keeps with its markers.
          expect(perRequest.every((r) => r.valuesWithoutMarkers === 0)).toBe(true);
        } finally {
          await driver.shutdown().catch(() => undefined);
        }
      });

      // Security review M3 (observation): a parent that received mode-B results (marked values in USER messages) keeps
      // working until the kernel's long-context handling triggers. Recorded: whether a summarisation request is made (its
      // last message asks the model to condense the conversation), and that no request — the summarisation request
      // included — carries a value without its markers. The summary itself is written by the model: outside the kernel's
      // guarantee and not verified here (the scripted model's reply is not accepted as a checkpoint); the server's route
      // lock covers it (kernel-surface.md).
      it('REQ-KER-003 父会话收到方式 B 后经内核压缩标记仍在（含摘要阶段）', async () => {
        const small = KernelProfile.parse({ modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: EXEC, contextWindow: 8192 }], defaultModel: EXEC } });
        const id = `contract-mb-${randomBytes(3).toString('hex')}`;
        const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: id, profile: small }), keyFor(id));
        const driver = await factory.adapter.connect(await factory.launch(plan, SECRETS), small);
        try {
          const s = await driver.openSession({ workingDirectory: execDir(), toolMounts: rig.mount(newCredential()) });
          const tool = factory.adapter.mountedToolName(MOUNT, 'marked');
          const from = rig.sim.requests.length;
          const rounds = [20, 21, 22, 23, 24, 25, 26, 27];
          const outcomes: string[] = [];
          for (const i of rounds) {
            // A delivered mode-B result (user message, every value marked), then a tool result in the same turn.
            const text = `[古灵执行者 #${i}] 结果：${markedText(i, 6)} [[call:${tool} {"i":${i + 100},"kib":4}]] [[say:mb-ack-${i}]] mb-run`;
            outcomes.push(await driver.prompt(s.sessionId, text).then((r) => r.stopReason, (e: unknown) => `rejected:${String(e).slice(0, 80)}`));
          }
          const all = rounds.flatMap((i) => [...markedValues(i, 6), ...markedValues(i + 100, 4)]);
          const requests = rig.sim.requests.slice(from);
          const SUMMARY = /summar|compact|condense|总结|摘要|压缩|概括/iu;
          const perRequest = requests.map((r) => {
            const body = JSON.stringify(r.body);
            const msgs = (r.body.messages ?? []) as { role: string; content?: unknown }[];
            const last = msgs.at(-1);
            const lastText = JSON.stringify(last?.content ?? '');
            const continuation = body.includes('mb-run');
            return {
              chars: body.length,
              messages: msgs.length,
              continuation,
              summaryLike: !continuation || SUMMARY.test(lastText),
              valuesPresent: all.filter((v) => body.includes(v)).length,
              valuesWithoutMarkers: all.filter((v) => body.includes(v) && !body.includes(`⟦L3⟧${v}⟦/L3⟧`)).length,
              // The last message's role and opening (synthetic text only) — how a summarisation request would show itself.
              last: `${last?.role ?? '-'}:${lastText.replace(/⟦L3⟧SYN-L3-[\d-]+⟦\/L3⟧/gu, '<v>').slice(0, 120)}`,
            };
          });
          const summaries = perRequest.filter((r) => r.summaryLike).length;
          console.log(JSON.stringify({ contract: 'executor-mode-b-parent', kernel: factory.adapter.descriptor.kind, contextWindow: 8192, outcomes, summaryRequests: summaries, maxChars: Math.max(...perRequest.map((r) => r.chars)), requests: perRequest }));
          expect(requests.length).toBeGreaterThan(0);
          // Whatever the kernel keeps of a marked value — user message or tool result, before or after compaction — it keeps
          // with its markers; values in a model-written summary (if any) are counted the same way.
          expect(perRequest.every((r) => r.valuesWithoutMarkers === 0)).toBe(true);
        } finally {
          await driver.shutdown().catch(() => undefined);
        }
      });

      it('REQ-KER-003 共享基线实例同时挂载 guling 与数据挂载', async () => {
        const data = await startToolServer({ toolNames: ['syn_query', 'syn_count'] });
        try {
          const dataMount: ToolMount = { name: 'synth-data', url: data.url, headers: { [CREDENTIAL_HEADER]: newCredential() } };
          const s = await pool!.driver.openSession({ workingDirectory: execDir(), toolMounts: [...rig.mount(newCredential()), dataMount] });
          await pool!.driver.prompt(s.sessionId, '[[say:dual-mount]] dual-mount');
          const seen = toolNames(lastRequestFor(rig.sim, 'dual-mount')!.body);
          for (const t of ['whoami', 'slow']) expect(seen).toContain(factory.adapter.mountedToolName(MOUNT, t));
          for (const t of ['syn_query', 'syn_count']) expect(seen).toContain(factory.adapter.mountedToolName('synth-data', t));
          const prefixes = [factory.adapter.mountedToolName(MOUNT, ''), factory.adapter.mountedToolName('synth-data', '')];
          expect(seen.filter((t) => !prefixes.some((p) => t.startsWith(p)) && !factory.adapter.nativeTools.includes(t))).toEqual([]);
          await pool!.driver.prompt(s.sessionId, `[[call:${factory.adapter.mountedToolName('synth-data', 'syn_count')} {}]]`);
          expect(data.calls.map((c) => c.tool)).toEqual(['syn_count']);
          // No third-party row: the pool instance's plan is the baseline composition (the data mount exists only per session) —
          // the same files, command and arguments as an ordinary shared instance's plan (kernel review low: compared with it).
          expect(JSON.stringify(pool!.plan.files)).not.toContain('synth-data');
          const baseline = factory.adapter.plan({ instanceId: pool!.plan.instanceId, profile });
          expect(pool!.plan.files.map((f) => f.path).toSorted()).toEqual(baseline.files.map((f) => f.path).toSorted());
          expect({ command: pool!.plan.command, args: pool!.plan.args, dirs: pool!.plan.dirs }).toEqual({ command: baseline.command, args: baseline.args, dirs: baseline.dirs });
          await pool!.driver.closeSession(s.sessionId);
        } finally {
          await data.close();
        }
      });
    });

    // ── Spec 052: image prompts (capability promptImages; the instance declares them when its default model takes images) ──
    describe('REQ-KER-003 图片提示（规格 052）', () => {
      // A 32×32 synthetic PNG (DSH's attachment store normalises images; a real raster keeps it on its happy path).
      const PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAANElEQVR4nO3NMQ0AMAwDsCLpPUxFN2ADMww5K1ny73pnIh0qgUAgEOwI7kQ6JBAIBIIVwQcPS+w9gKr5sQAAAABJRU5ErkJggg==';
      let inst: { driver: KernelDriver } | undefined;
      beforeAll(async () => {
        const imgProfile = KernelProfile.parse({ modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: ORCH, contextWindow: 131072, imageInput: true }], defaultModel: ORCH } });
        const id = `contract-i-${randomBytes(3).toString('hex')}`;
        const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: id, profile: imgProfile }), keyFor(id));
        inst = { driver: await factory.adapter.connect(await factory.launch(plan, SECRETS), imgProfile) };
      });
      afterAll(async () => {
        await inst?.driver.shutdown().catch(() => undefined);
      });

      it('REQ-KER-003 声明 promptImages 的适配器：默认模型收图的实例接受图片，模型端收到 image_url 数据 URI；不收图的实例拒绝', async () => {
        expect(factory.adapter.capabilities.promptImages).toBe(true);
        expect(inst!.driver.acceptsImages?.()).toBe(true);
        // The main instance's default model declares no image input: it does not accept images.
        expect(rig.driver.acceptsImages?.() ?? false).toBe(false);
        const s = await inst!.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: [] });
        const events: HarnessEvent[] = [];
        const off = inst!.driver.onEvent((e) => events.push(e));
        expect((await inst!.driver.prompt(s.sessionId, '[[say:@images]] image-contract', [{ mimeType: 'image/png', data: PNG }])).stopReason).toBe('end_turn');
        off();
        const reply = events.filter((e) => e.type === 'message.delta' && e.sessionId === s.sessionId).map((e) => (e as { text: string }).text).join('');
        expect(reply).toMatch(/^IMAGES:1:image\/(png|jpeg|webp)$/);
        const req = lastRequestFor(rig.sim, 'image-contract');
        console.log(JSON.stringify({ contract: 'prompt-images', kernel: factory.adapter.descriptor.kind, reply, requestBytes: JSON.stringify(req?.body ?? {}).length }));
      });
    });

    it('REQ-SES-006 实例退出时上报 instance.exited 且挂起调用失败', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const pending = rig.driver.prompt(s.sessionId, `[[call:${factory.adapter.mountedToolName(MOUNT, 'slow')} {"ms":20000}]]`);
      await new Promise((r) => setTimeout(r, 500));
      await channel.kill();
      await expect(pending).rejects.toThrow();
      await expect.poll(() => rig.events.some((e) => e.type === 'instance.exited'), { timeout: 10000 }).toBe(true);
    });

    // ── Spec 040 (kernel review L4): personal compositions and native permission requests, through the port only ──
    it('REQ-KER-010 未声明个人组合能力的适配器拒绝个人组合的启动计划', () => {
      const plan = () => factory.adapter.plan({ instanceId: 'contract-personal-plan', profile, composition: { policy: 'personal', memberDisabledRows: [] } });
      if (factory.adapter.capabilities.personalComposition) expect(plan).not.toThrow();
      else expect(plan).toThrow();
    });

    describe('REQ-APR-005 原生权限请求经平台处理器（规格 040 AC10）', () => {
      let inst: { driver: KernelDriver; channel: StdioChannel } | undefined;
      let sessionId = '';
      beforeAll(async () => {
        if (!factory.adapter.capabilities.permissionForwarding || factory.nativePermission === undefined) return;
        const plan = withInstanceSecrets(factory.adapter.plan({ instanceId: 'contract-perm', profile, composition: { policy: 'personal', memberDisabledRows: [] } }), keyFor('contract-perm'));
        const ch = await factory.launch(plan, SECRETS);
        inst = { driver: await factory.adapter.connect(ch, profile), channel: ch };
        sessionId = (await inst.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: [] })).sessionId;
      });
      afterAll(async () => {
        await inst?.driver.shutdown().catch(() => undefined);
      });
      const attempt = async (handler: PermissionHandler | undefined) => {
        const h = factory.nativePermission!;
        const target = h.newTarget();
        inst!.driver.setPermissionHandler!(handler);
        await inst!.driver.prompt(sessionId, h.prompt(target));
        return h.done(target);
      };

      it('REQ-APR-005 没有处理器或处理器抛错即拒绝', async (ctx) => {
        if (inst === undefined) ctx.skip();
        expect(await attempt(undefined)).toBe(false);
        expect(await attempt(async () => { throw new Error('handler down'); })).toBe(false);
      });

      it('REQ-APR-005 允许一次只执行这一次', async (ctx) => {
        if (inst === undefined) ctx.skip();
        let asked = 0;
        expect(await attempt(async () => (asked++, 'allow-once'))).toBe(true);
        expect(asked).toBe(1);
        expect(await attempt(async () => (asked++, 'reject'))).toBe(false);
        expect(asked).toBe(2);
      });

      it('REQ-APR-005 会话关闭时中止待应答的请求且不执行', async (ctx) => {
        if (inst === undefined) ctx.skip();
        const h = factory.nativePermission!;
        const target = h.newTarget();
        const s = (await inst!.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: [] })).sessionId;
        let aborted = false;
        let asked!: () => void;
        const askedP = new Promise<void>((r) => (asked = r));
        inst!.driver.setPermissionHandler!((_r, signal) => new Promise((resolve) => {
          asked();
          signal.addEventListener('abort', () => { aborted = true; resolve('allow-once'); });
        }));
        const running = inst!.driver.prompt(s, h.prompt(target)).catch(() => undefined);
        await askedP;
        await inst!.driver.closeSession(s);
        await running;
        expect(aborted).toBe(true);
        expect(h.done(target)).toBe(false);
      });
    });
  });
}
