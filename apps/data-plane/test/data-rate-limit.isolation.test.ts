// Spec 044 AC11 (data plane, in process; two bus instances sharing one Valkey stand-in play two replicas): the per-session
// rate limit covers every tool call of personal and authoring instances (the guling mount included), an unavailable
// store refuses, the denial storm is audited once per window and the rest is summarised by the sweeper. The compose stack
// exercises the real Valkey and its `dgate` user (smoke and isolation runs). Synthetic only.
import { describe, expect, it } from 'vitest';
import { dataBus, INSTALL, INSTANCE, MOUNT } from './data-bus.ts';
import { fakeValkey } from './fake-valkey.ts';

const now = () => 5 * 60_000;

describe('AC11 按会话限速与拒绝节流', () => {
  it('REQ-DP-010 按会话限速覆盖个人与创作实例的全部工具调用，限速存储不可用即拒绝', async () => {
    const valkey = fakeValkey();
    // Two replicas share the counters: 60 calls per minute in total, whichever replica serves them.
    const a = await dataBus({ valkey, now });
    const b = await dataBus({ valkey, now });
    let ok = 0;
    for (let i = 0; i < 70; i++) {
      const r = i % 2 === 0 ? await a.call('count_by_ward') : await b.bus.call(INSTANCE, b.credential, 'ask_user', { question: '合成' });
      if (!(r.isError === true && r.text === '调用过于频繁，请稍后再试')) ok++;
    }
    expect(ok).toBe(60);
    expect([...a.reasons(), ...b.reasons('tool.denied')].filter((x) => x === 'rate-limited').length).toBeGreaterThanOrEqual(1);
    // Authoring listener: limited the same way (its data mount is refused anyway; its guling calls count).
    const auth = await dataBus({ listener: 'authoring', valkey, now });
    const r = await auth.bus.call(INSTANCE, auth.credential, 'ask_user', { question: '合成' });
    expect(r.text).toBe('调用过于频繁，请稍后再试');
    // The store unavailable: refused (never unlimited).
    let down = true;
    const broken = await dataBus({ valkey: fakeValkey({ down: () => down }) });
    expect((await broken.call('count_by_ward')).text).toBe('服务暂不可用');
    expect(broken.reasons()).toEqual(['rate-unavailable']);
    expect(broken.runnerCalls).toEqual([]);
    down = false;
  });

  // Spec 044 AC18 (roadmap 9.6 completion criterion), the data plane's part: the same session's data mount call is refused
  // outside a turn (audited, runner never called) and limited per session inside one.
  it('REQ-DP-010 回合外调用被拒且按会话限速', async () => {
    const valkey = fakeValkey();
    let active = false;
    const s = await dataBus({ valkey, now: () => 13 * 60_000, ctx: { get turnActive() { return active; } } });
    expect((await s.call('count_by_ward')).isError).toBe(true);
    expect(s.reasons()).toEqual(['outside-turn']);
    expect(s.runnerCalls).toEqual([]);
    active = true;
    const results = [];
    for (let i = 0; i < 61; i++) results.push(await s.call('count_by_ward'));
    expect(results.slice(0, 60).every((r) => r.isError !== true)).toBe(true);
    expect(results[60]!.text).toBe('调用过于频繁，请稍后再试');
    expect(s.runnerCalls).toHaveLength(60);
    expect(s.reasons().filter((r) => r !== 'allow')).toEqual(['outside-turn', 'rate-limited']);
    // Per session: the counters are keyed by this session id.
    expect([...valkey.kv.keys()].some((k) => k.startsWith('dg:m:') && k.includes('44444444-4444-4444-8444-444444444444'))).toBe(true);
  });

  it('REQ-DP-010 同一原因的拒绝每分钟只审计第一条并计数', async () => {
    const s = await dataBus({ ctx: { turnActive: false }, now: () => 7 * 60_000 });
    for (let i = 0; i < 10; i++) await s.call('count_by_ward');
    expect(s.reasons()).toEqual(['outside-turn']);
    expect(s.runnerCalls).toEqual([]);
  });

  it('NFR-SEC-008 传输层在回合外拒绝的数据挂载调用经网关的节流审计（outside-turn），从不调用运行器', async () => {
    // Found on the full stack (T014): the transport turn gate refused out-of-turn data mount calls with a log line only.
    const s = await dataBus({ ctx: { turnActive: false }, now: () => 11 * 60_000 });
    for (let i = 0; i < 3; i++) await s.bus.auditDataOutsideTurn(INSTANCE, s.credential, MOUNT, 'count_by_ward');
    expect(s.reasons()).toEqual(['outside-turn']);
    expect(s.audits.find((a) => a.type === 'data.called')!.after).toEqual(expect.objectContaining({ decision: 'deny', reason: 'outside-turn', tool: 'count_by_ward', mountId: MOUNT, installId: INSTALL, server: 'synth', origin: 'personal-instance' }));
    expect(s.runnerCalls).toEqual([]);
    // An unknown credential audits nothing (no context to attribute it to).
    await s.bus.auditDataOutsideTurn(INSTANCE, 'gls_unknown', MOUNT, 'count_by_ward');
    expect(s.reasons()).toEqual(['outside-turn']);
  });

  it('REQ-DP-010 拒绝风暴之后归于沉寂时剩余计数以汇总审计写出且不丢失', async () => {
    let t = 9 * 60_000;
    const s = await dataBus({ ctx: { turnActive: false }, now: () => t });
    for (let i = 0; i < 50; i++) await s.call('count_by_ward');
    expect(s.reasons()).toEqual(['outside-turn']);
    // Quiet afterwards; the sweeper drains closed windows only.
    t += 2 * 60_000;
    expect(await s.bus.drainDenials()).toBe(49);
    const summaries = s.audits.filter((a) => a.type === 'data.called' && (a.after as { suppressed?: number }).suppressed !== undefined);
    expect(summaries.map((a) => a.after)).toEqual([expect.objectContaining({ decision: 'deny', reason: 'outside-turn', suppressed: 49, origin: 'personal-instance' })]);
    expect(summaries[0]!.after).not.toHaveProperty('callId');
    // Nothing is counted twice.
    expect(await s.bus.drainDenials()).toBe(0);
  });
});
