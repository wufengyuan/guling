// Reusable contract suite for any KernelAdapter (REQ-KER-006). Each DSH dialect must pass it before it is
// added to the support matrix. Test names start with the requirement they verify.
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, missingCapabilities, type HarnessEvent, type KernelAdapter, type KernelDriver, type LaunchPlan, type StdioChannel, type ToolMount } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { CREDENTIAL_HEADER, credentialLabel, startToolServer, type ContractToolServer } from './tool-server.ts';

export interface ContractFactory {
  adapter: KernelAdapter;
  /** Starts a launch plan (locally or through runtime-host). `secrets` fills plan.secretEnv. */
  launch(plan: LaunchPlan, secrets: Record<string, string>): StdioChannel | Promise<StdioChannel>;
  /** Kernel-native tool names that must not be callable in a space instance (local exec, files, network…). */
  forbiddenToolNames: readonly string[];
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

export function runContractSuite(name: string, makeFactory: () => Promise<ContractFactory>): void {
  describe(`内核契约：${name}`, () => {
    let factory: ContractFactory;
    let channel: StdioChannel;
    const rig = {} as ContractRig;

    beforeAll(async () => {
      factory = await makeFactory();
      rig.sim = await startSimModel({ models: [ORCH, EXEC] });
      rig.tools = await startToolServer();
      rig.events = [];
      rig.credentials = [];
      const root = mkdtempSync(join(tmpdir(), `guling-contract-${name}-`));
      const profile = KernelProfile.parse({
        modelGateway: { baseUrl: rig.sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: ORCH, contextWindow: 131072 }, { id: EXEC, contextWindow: 131072 }], defaultModel: ORCH },
      });
      rig.workspace = buildWorkspace(root, profile.instructionRootMarker);
      const plan = factory.adapter.plan({ instanceId: 'contract-1', profile });
      channel = await factory.launch(plan, { GULING_MODEL_KEY: 'contract-key' });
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
    });

    const whoami = () => `[[call:${factory.adapter.mountedToolName(MOUNT, 'whoami')} {}]]`;
    const userDir = (u: string) => join(rig.workspace, 's-a', u);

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

    it('REQ-SES-006 实例退出时上报 instance.exited 且挂起调用失败', async () => {
      const s = await rig.driver.openSession({ workingDirectory: userDir('u1'), toolMounts: rig.mount(newCredential()) });
      const pending = rig.driver.prompt(s.sessionId, `[[call:${factory.adapter.mountedToolName(MOUNT, 'slow')} {"ms":20000}]]`);
      await new Promise((r) => setTimeout(r, 500));
      await channel.kill();
      await expect(pending).rejects.toThrow();
      await expect.poll(() => rig.events.some((e) => e.type === 'instance.exited'), { timeout: 10000 }).toBe(true);
    });
  });
}
