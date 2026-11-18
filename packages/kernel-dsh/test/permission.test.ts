// Spec 040 AC10: native permission requests correlated with exactly one earlier tool_call of the same id, the raw input
// frozen at request time, only `allow_once` ever selected, everything else rejected. Synthetic data only.
import { describe, expect, it } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import { KernelProfile, type HarnessEvent, type KernelPermissionRequest, type StdioChannel } from '@guling/kernel-port';
import { DshAdapter } from '../src/index.ts';
import { canonicalJson, PERMISSION_TABLE_MAX, PERMISSION_TOMBSTONES_MAX } from '../src/driver.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'orch' }], defaultModel: 'orch' } });
const OPTIONS = [
  { optionId: 'a', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'aa', name: 'Always', kind: 'allow_always' as const },
  { optionId: 'r', name: 'Reject', kind: 'reject_once' as const },
];
type Step = { update: Record<string, unknown> } | { request: { toolCallId: string; options?: acp.PermissionOption[]; rawInput?: unknown } } | { wait: Promise<unknown> };

/** A fake DSH whose prompt plays a script of notifications and permission requests. */
function fakeDsh(script: (conn: acp.AgentSideConnection) => Step[]) {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  let exit!: (v: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exit = r));
  const answers: acp.RequestPermissionResponse[] = [];
  void new acp.AgentSideConnection(
    (conn) =>
      ({
        initialize: async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' } }),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: 's1' }),
        closeSession: async () => ({}),
        cancel: async () => undefined,
        prompt: async () => {
          const pending: Promise<void>[] = [];
          for (const step of script(conn)) {
            if ('update' in step) await conn.sessionUpdate({ sessionId: 's1', update: step.update as never });
            else if ('wait' in step) await step.wait;
            else pending.push(conn.requestPermission({ sessionId: 's1', toolCall: { toolCallId: step.request.toolCallId, ...(Object.hasOwn(step.request, 'rawInput') ? { rawInput: step.request.rawInput } : {}) }, options: step.request.options ?? OPTIONS }).then((a) => void answers.push(a)));
          }
          await Promise.all(pending);
          return { stopReason: 'end_turn' };
        },
      }) as acp.Agent,
    acp.ndJsonStream(toClient.writable, toAgent.readable),
  );
  const channel: StdioChannel = { readable: toClient.readable, writable: toAgent.writable, exited, kill: async () => exit({ code: 0, signal: null }) };
  return { channel, answers, exit };
}
const call = (id: string, rawInput: unknown, title = 'bash') => ({ update: { sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'execute', status: 'pending', rawInput } });
const upd = (id: string, rawInput: unknown) => ({ update: { sessionUpdate: 'tool_call_update', toolCallId: id, rawInput } });
const req = (toolCallId: string, options?: acp.PermissionOption[]) => ({ request: { toolCallId, ...(options ? { options } : {}) } });

async function run(script: (conn: acp.AgentSideConnection) => Step[], handler?: (r: KernelPermissionRequest, s: AbortSignal) => Promise<'allow-once' | 'reject'>, before?: (driver: unknown) => void) {
  const dsh = fakeDsh(script);
  const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
  const seen: KernelPermissionRequest[] = [];
  const events: HarnessEvent[] = [];
  driver.onEvent((e) => events.push(e));
  if (handler) driver.setPermissionHandler!(async (r, s) => { seen.push(r); return handler(r, s); });
  await driver.openSession({ workingDirectory: '/ws/u1', toolMounts: [] });
  before?.(driver);
  await driver.prompt('s1', 'x');
  return { answers: dsh.answers, seen, events, driver, dsh };
}
const allow = async () => 'allow-once' as const;
/** Fills the session's completed-id set to its bound (white-box: reaching it through the protocol takes 8192 requests). */
const fillCompleted = (driver: unknown) => {
  const s = (driver as { session(id: string): { completed: Set<string> } }).session('s1');
  for (let i = 0; i < PERMISSION_TOMBSTONES_MAX; i++) s.completed.add(`old${i}`);
};

describe('REQ-APR-005 内核权限请求的关联与冻结', () => {
  it('REQ-APR-005 权限请求按唯一的同 id tool_call 关联，零个或多个即拒绝', async () => {
    const ok = await run(() => [call('c1', { command: 'touch /x' }), req('c1')], allow);
    expect(ok.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'a' } }]);
    expect(ok.seen[0]).toMatchObject({ sessionId: 's1', toolCallId: 'c1', toolName: 'bash', reportedBy: 'instance', input: { command: 'touch /x' } });
    const none = await run(() => [req('c-missing')], allow);
    expect(none.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(none.seen).toEqual([]);
    expect(none.events).toContainEqual(expect.objectContaining({ type: 'permission.requested', decision: 'rejected', reason: 'uncorrelated' }));
    const dup = await run(() => [call('c2', { a: 1 }), call('c2', { a: 2 }), req('c2')], allow);
    expect(dup.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(dup.events).toContainEqual(expect.objectContaining({ reason: 'ambiguous' }));
    // A second request for an already frozen id is ambiguous too.
    const twice = await run(() => [call('c3', { a: 1 }), req('c3'), req('c3')], allow);
    expect(twice.answers.map((a) => (a.outcome as { optionId?: string }).optionId).toSorted()).toEqual(['a', 'r']);
  });

  it('REQ-APR-005 淘汰后的同 id 保留墓碑，之后的同 id tool_call 计为重复', async () => {
    const r = await run(() => [call('old', { v: 0 }), ...Array.from({ length: PERMISSION_TABLE_MAX }, (_, i) => call(`f${i}`, { i })), call('old', { v: 1 }), req('old')], allow);
    expect(r.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(r.seen).toEqual([]);
  });

  it('REQ-APR-005 冻结前的更新替换参数，卡片显示请求时的值', async () => {
    const r = await run(() => [call('c1', { command: 'ls' }), upd('c1', { command: 'touch /dsh-home/x', description: 'w' }), req('c1')], allow);
    expect(r.seen[0]!.input).toEqual({ command: 'touch /dsh-home/x', description: 'w' });
    expect(r.seen[0]!.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 0 }] })).toBe('{"a":[2,{"c":0,"d":1}],"b":1}');
  });

  it('REQ-APR-005 待应答期间参数被改即拒绝，冻结后未变的更新不影响', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const changed = await run(
      () => [call('c1', { command: 'a' }), req('c1'), { wait: new Promise((r) => setTimeout(r, 30)) }, upd('c1', { command: 'b' }), { wait: new Promise((r) => setTimeout(() => { release(); r(null); }, 30)) }],
      async () => { await gate; return 'allow-once'; },
    );
    expect(changed.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(changed.events).toContainEqual(expect.objectContaining({ reason: 'input-changed' }));
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    const same = await run(
      () => [call('c1', { command: 'a' }), req('c1'), { wait: new Promise((r) => setTimeout(r, 30)) }, upd('c1', { command: 'a' }), { wait: new Promise((r) => setTimeout(() => { release2(); r(null); }, 30)) }],
      async () => { await gate2; return 'allow-once'; },
    );
    expect(same.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'a' } }]);
  });

  it('REQ-APR-005 允许只选 allow_once，没有该选项即拒绝', async () => {
    const onlyAlways = await run(() => [call('c1', {}), req('c1', [{ optionId: 'aa', name: 'Always', kind: 'allow_always' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }])], allow);
    expect(onlyAlways.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(onlyAlways.events).toContainEqual(expect.objectContaining({ reason: 'no-allow-option' }));
    const rejected = await run(() => [call('c1', {}), req('c1')], async () => 'reject');
    expect(rejected.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
  });

  it('REQ-APR-005 处理器抛错与未设置处理器一律拒绝', async () => {
    const thrown = await run(() => [call('c1', {}), req('c1')], async () => { throw new Error('boom'); });
    expect(thrown.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(thrown.events).toContainEqual(expect.objectContaining({ reason: 'handler-error' }));
    const noHandler = await run(() => [call('c1', {}), req('c1')]);
    expect(noHandler.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
  });

  it('REQ-APR-005 会话关闭时中止待应答的请求并按拒绝应答', async () => {
    const dsh = fakeDsh(() => [call('c1', {}), req('c1')]);
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    let aborted = false;
    driver.setPermissionHandler!((_r, signal) => new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve('allow-once'); })));
    await driver.openSession({ workingDirectory: '/ws/u1', toolMounts: [] });
    const p = driver.prompt('s1', 'x');
    await new Promise((r) => setTimeout(r, 50));
    await driver.closeSession('s1');
    await p;
    expect(aborted).toBe(true);
    expect(dsh.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
  });

  it('REQ-APR-005 请求自带的参数与关联的 tool_call 不同即拒绝（input-changed）', async () => {
    const differ = await run(() => [call('c1', { command: 'ls' }), { request: { toolCallId: 'c1', rawInput: { command: 'rm -rf /inst/dsh-home' } } }], allow);
    expect(differ.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(differ.events).toContainEqual(expect.objectContaining({ reason: 'input-changed' }));
    expect(differ.seen).toEqual([]);
    // Positive control: the same input in the request is fine.
    const same = await run(() => [call('c1', { command: 'ls' }), { request: { toolCallId: 'c1', rawInput: { command: 'ls' } } }], allow);
    expect(same.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'a' } }]);
  });

  it('REQ-APR-005 冻结后再出现同 id 的 tool_call 即拒绝', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const r = await run(
      () => [call('c1', { command: 'a' }), req('c1'), { wait: new Promise((x) => setTimeout(x, 30)) }, call('c1', { command: 'a' }), { wait: new Promise((x) => setTimeout(() => { release(); x(null); }, 30)) }],
      async () => { await gate; return 'allow-once'; },
    );
    expect(r.answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(r.events).toContainEqual(expect.objectContaining({ reason: 'input-changed' }));
  });

  it('REQ-APR-005 已应答的请求释放关联表，长会话不会因表满而拒绝', async () => {
    const n = PERMISSION_TABLE_MAX + 50;
    const r = await run(() => Array.from({ length: n }, (_, i) => [call(`k${i}`, { i }), req(`k${i}`)]).flat(), allow);
    expect(r.answers).toHaveLength(n);
    expect(r.answers.every((a) => (a.outcome as { optionId?: string }).optionId === 'a')).toBe(true);
    // A released id is never "exactly one" again.
    const reuse = await run(() => [call('z', { a: 1 }), req('z'), call('z', { a: 2 }), req('z')], allow);
    expect(reuse.answers.map((a) => (a.outcome as { optionId?: string }).optionId).toSorted()).toEqual(['a', 'r']);
  }, 60_000);

  it('REQ-APR-005 已完成集合与墓碑一样在上限处饱和，之后的请求一律拒绝', async () => {
    // Re-review N3: the bound never forgets an id; it saturates the session (known risk: about 9,200 tool calls).
    const later = new Promise<void>((r) => setTimeout(r, 100));
    const r = await run(() => [call('last', { a: 1 }), req('last'), { wait: later }, call('next', { a: 2 }), req('next')], allow, fillCompleted);
    expect(r.answers.map((a) => (a.outcome as { optionId?: string }).optionId)).toEqual(['a', 'r']);
    expect(r.events).toContainEqual(expect.objectContaining({ type: 'permission.requested', reason: 'ambiguous' }));
  });
});
