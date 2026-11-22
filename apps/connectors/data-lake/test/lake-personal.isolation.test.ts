// Spec 027 AC18 / T016 (lake.isolation group 10): lake through a personal instance session — the personal listener's
// context checks (listenerContexts 'personal'), the service-layer turn gate, the per-session limit, and egress-flag-stale
// refusing only L2+ and identifier-bearing templates. Real bus pieces, real lake connector, fake lake driver; needs no
// stack (the transport, mTLS and relay stamps are covered for every tool by apps/data-plane/test/personal-listener.isolation.test.ts).
import { afterEach, describe, expect, it } from 'vitest';
import { EGRESS_FLAG_STALE_TEXT, OUTSIDE_TURN_TEXT } from '@guling/core';
import { LAKE_TOOLS, lakeBus, MEMBER, T, type LakeBus } from './lake-bus.ts';

const ARGS: Record<string, Record<string, unknown>> = {
  lake_icd_lookup: { prefix: 'I5' },
  lake_admission_stats: { from: '2026-01', to: '2026-03' },
  lake_los_stats: { from: '2026-01', to: '2026-03' },
  lake_encounter_list: { ward: 'C3', from: '2026-01', to: '2026-03' },
  lake_discharge_notes: { patient: `h_${'a'.repeat(20)}` },
};
const PERSONAL = { instanceClass: 'personal', hostId: 'runtime-dsh-p1', turnActive: true, domainOnly: true, purpose: 'clinical', config: { toolAllowlist: { member: LAKE_TOOLS }, defaultScope: 'space' } } as const;

let b: LakeBus | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
});

describe('REQ-DP-001 个人实例经个人监听调用 lake：回合外拒绝、按会话限速、egress-flag-stale 只拒绝 L2 与带标识的模板', () => {
  it('outside the turn every lake template is refused before the connector', async () => {
    b = await lakeBus({ listener: 'personal' });
    Object.assign(b.ctx, PERSONAL, { turnActive: false });
    const before = b.driver.calls.length;
    for (const tool of LAKE_TOOLS) expect(await b.call(tool, ARGS[tool])).toEqual({ isError: true, text: OUTSIDE_TURN_TEXT });
    expect(b.driver.calls.length).toBe(before);
    expect(b.audits.at(-1)).toMatchObject({ type: 'tool.denied', after: { reason: 'outside-turn' } });
  });

  it('in the turn: L0 / L1 / L2 work, the token level is L2, the L3 role is never chosen', async () => {
    b = await lakeBus({ listener: 'personal' });
    Object.assign(b.ctx, PERSONAL);
    for (const tool of ['lake_icd_lookup', 'lake_admission_stats', 'lake_los_stats', 'lake_encounter_list']) expect((await b.call(tool, ARGS[tool])).isError, tool).toBe(false);
    expect(b.driver.calls.every((c) => c.role !== 'L3')).toBe(true);
    const row = JSON.parse((await b.call('lake_encounter_list', ARGS.lake_encounter_list)).text).rows[0];
    expect(row.name).toBe('[已裁剪：L3]');
    expect(b.audits.filter((a) => a.type === 'tool.called').every((a) => (a.after as { level?: string }).level === 'L2')).toBe(true);
  });

  it('the per-session limit counts lake calls like any personal tool call', async () => {
    let n = 0;
    b = await lakeBus({ listener: 'personal', rateLimiter: { take: async () => (++n > 2 ? 'minute' : 'ok') } });
    Object.assign(b.ctx, PERSONAL);
    expect((await b.call('lake_icd_lookup', ARGS.lake_icd_lookup)).isError).toBe(false);
    expect((await b.call('lake_admission_stats', ARGS.lake_admission_stats)).isError).toBe(false);
    expect(await b.call('lake_los_stats', ARGS.lake_los_stats)).toEqual({ isError: true, text: '调用过于频繁，请稍后再试' });
  });

  it('a space newly bound to lake while the instance runs without domain-only: only L2+ / identifier templates are refused', async () => {
    b = await lakeBus({ listener: 'personal' });
    // Executable content in the generation + a data source (lake) in the space ⇒ domain-only required (spec 039 AC8).
    Object.assign(b.ctx, PERSONAL, { domainOnly: false, executableSinceRebuild: true });
    for (const tool of ['lake_encounter_list', 'lake_discharge_notes']) expect(await b.call(tool, ARGS[tool])).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    for (const tool of ['lake_icd_lookup', 'lake_admission_stats', 'lake_los_stats']) expect((await b.call(tool, ARGS[tool])).isError, tool).toBe(false);
  });

  it('the daily caps count the session\'s member (one member, one personal instance)', async () => {
    b = await lakeBus({ listener: 'personal' });
    Object.assign(b.ctx, PERSONAL);
    await b.call('lake_icd_lookup', ARGS.lake_icd_lookup);
    expect(b.usage.get(T, 'lake', `member:${MEMBER}`)).toMatchObject({ calls: 1 });
  });
});
