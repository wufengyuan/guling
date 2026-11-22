// Spec 022 AC8 (REQ-DP-004) against the real DSH: the model gateway forwards an egress request with the entity handle
// rewritten to an alias; the provider answers with a tool call carrying that alias; the gateway restores it before the
// kernel sees it, so the tool the kernel calls (the data plane's place) receives the real handle — and the egress
// backend never saw it. Local run without gVisor; synthetic handle and data only.
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { modelTokenMessage, testSuite } from '@guling/crypto';
import { compileFormats, ModelGatewayService, scriptedSupervisorReply, Supervisor } from '@guling/core';
import { startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { DshAdapter, dialectFor } from '@guling/kernel-dsh';
import { launchPolicyFor, localDshBin, productionVersion } from '@guling/kernel-dsh/testing';
import { KernelProfile, withInstanceSecrets } from '@guling/kernel-port';
import { launchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { listenGateway, type Listening } from '../../apps/model-gateway/src/http.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const policy = { ...launchPolicyFor(dialect.versionRange[0]!, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
const HANDLE = 'h_abcdefghijklmnopqrst';
const T = '00000000-0000-4000-8000-0000000000c1';
const INSTANCE = 'g-contract-alias-1';
const suite = testSuite();
const seed = new Uint8Array(32).fill(3);
const keys = generateKeyPairSync('ed25519');
let sim: SimModelServer;
let gw: Listening;
let tools: ContractToolServer;

beforeAll(async () => {
  sim = await startSimModel();
  tools = await startToolServer();
  const svc = new ModelGatewayService({
    suite,
    tokenKeys: (v) => (v === 1 ? keys.publicKey : undefined),
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true, instanceClass: 'space' } : undefined) },
    routes: { get: async (_t, n) => (n === 'cloud-a' ? { backend: 'cloud', backendModel: 'sim-orchestrator', egress: true, keyRef: null } : undefined), list: async () => ['cloud-a'] },
    usage: { add: async () => undefined },
    audit: { record: async () => undefined },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: new Supervisor({ backend: { complete: async (req) => scriptedSupervisorReply(req.user, seed, (k, d) => suite.hmac(k, d)).text }, canarySeed: seed, suite, initialServiceMs: 5 }),
  });
  gw = await listenGateway(svc, { cloud: { url: sim.url }, sim: { url: sim.url } }, 0, '127.0.0.1');
});
afterAll(async () => {
  await gw?.close();
  await tools?.close();
  await sim?.close();
});

describe('REQ-DP-004 出域句柄别名与真实 DSH（规格 022 AC8）', () => {
  it('REQ-DP-004 还原后的工具调用句柄可被数据平面解析', async () => {
    const { list, message } = modelTokenMessage(INSTANCE, ['cloud-a']);
    const token = `glm3_${INSTANCE}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, keys.privateKey).toString('base64url')}`;
    const adapter = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath });
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: `${gw.url}/v1`, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'cloud-a' }], defaultModel: 'cloud-a' } });
    const rootDir = join(tmpdir(), `guling-alias-${process.pid}-${Date.now()}`);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: INSTANCE, profile }), { GULING_MODEL_KEY: token }), { rootDir, secrets: {}, ...policy });
    const driver = await adapter.connect(channel, profile);
    try {
      const s = await driver.openSession({ workingDirectory: ws, toolMounts: [{ name: 'guling', url: tools.url, headers: { 'x-guling-session': `gls_${'a'.repeat(43)}` } }] });
      const r = await driver.prompt(s.sessionId, `[[call:${adapter.mountedToolName('guling', 'lookup_patient')} {"handle":"${HANDLE}"}]]`);
      expect(r.stopReason).toBe('end_turn');
      // The kernel called the tool with the real handle (restored by the gateway) …
      expect(tools.calls.map((c) => c.args)).toContainEqual({ handle: HANDLE });
      // … while the egress backend only ever saw aliases.
      const seen = JSON.stringify(sim.requests.map((q) => q.body));
      expect(seen).not.toContain(HANDLE);
      expect(seen).toMatch(/h_[a-z2-7]{20}/);
    } finally {
      await driver.shutdown().catch(() => undefined);
      await channel.kill();
      rmSync(rootDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('REQ-EGR-003 真实 DSH 原样回放工具结果与助手消息（规格 022 T001，提供方来源与缓存命中的前提）', async () => {
    const { list, message } = modelTokenMessage(INSTANCE, ['cloud-a']);
    const token = `glm3_${INSTANCE}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, keys.privateKey).toString('base64url')}`;
    const adapter = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath });
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: `${gw.url}/v1`, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'cloud-a' }], defaultModel: 'cloud-a' } });
    const rootDir = join(tmpdir(), `guling-replay-${process.pid}-${Date.now()}`);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: INSTANCE, profile }), { GULING_MODEL_KEY: token }), { rootDir, secrets: {}, ...policy });
    const driver = await adapter.connect(channel, profile);
    try {
      const from = sim.requests.length;
      const s = await driver.openSession({ workingDirectory: ws, toolMounts: [{ name: 'guling', url: tools.url, headers: { 'x-guling-session': `gls_${'b'.repeat(43)}` } }] });
      await driver.prompt(s.sessionId, `[[call:${adapter.mountedToolName('guling', 'whoami')} {}]]`);
      const reqs = sim.requests.slice(from).map((q) => q.body as { messages?: { role: string; content?: unknown; tool_calls?: { function: { name: string; arguments: string } }[] }[] });
      expect(reqs.length).toBeGreaterThanOrEqual(2);
      const next = reqs.at(-1)!.messages ?? [];
      // The tool result text appears verbatim in the next request's `tool` message …
      const toolMsg = next.find((m) => m.role === 'tool');
      const toolText = typeof toolMsg?.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg?.content);
      expect(toolText).toContain('identity=');
      // … and the assistant message (tool call name and arguments) is replayed as the model returned it.
      const assistant = next.find((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0);
      expect(assistant?.tool_calls?.[0]?.function.name).toContain('whoami');
      expect(JSON.parse(assistant!.tool_calls![0]!.function.arguments || '{}')).toEqual({});
    } finally {
      await driver.shutdown().catch(() => undefined);
      await channel.kill();
      rmSync(rootDir, { recursive: true, force: true });
    }
  }, 120_000);
});
