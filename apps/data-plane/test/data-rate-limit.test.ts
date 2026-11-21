// Spec 044 AC11 (unit, in-memory Valkey stand-in): the denial throttle audits the first denial per window, counts the
// rest, drains only closed windows (≤ now − 2), keeps tenant and member in the index, and deletes a drained counter only
// after its summary was written (security re-review 5: rename, then delete on ack). Synthetic ids only.
import { describe, expect, it } from 'vitest';
import { ValkeyDenialThrottle, ValkeyRateLimiter } from '../src/rate-limit.ts';

import { fakeValkey } from './fake-valkey.ts';

const S = '00000000-0000-4000-8000-000000000001';
const ctx = { tenantId: '00000000-0000-4000-8000-0000000000aa', memberId: '00000000-0000-4000-8000-0000000000bb' };

describe('AC11 拒绝节流（单元）', () => {
  it('REQ-DP-010 拒绝风暴之后归于沉寂时剩余计数以汇总审计写出且不丢失', async () => {
    const v = fakeValkey();
    let now = 10 * 60_000;
    const t = new ValkeyDenialThrottle(v, () => now);
    const firsts = [];
    for (let i = 0; i < 50; i++) firsts.push((await t.first(S, 'outside-turn', 'guling', ctx)).audit);
    expect(firsts.filter(Boolean)).toHaveLength(1);
    // The window is still open (now − 1 is not drained).
    now += 60_000;
    expect(await t.drain()).toEqual([]);
    now += 60_000;
    const drained = await t.drain();
    expect(drained.map((d) => ({ ...d, ack: undefined }))).toEqual([{ ...ctx, sessionId: S, reason: 'outside-turn', mount: 'guling', suppressed: 49, ack: undefined }]);
    // Not acknowledged (the summary audit failed): the next sweep returns it again; acknowledged: gone for good.
    const again = await t.drain();
    expect(again.map((d) => d.suppressed)).toEqual([49]);
    await again[0]!.ack!();
    expect(await t.drain()).toEqual([]);
    expect([...v.kv.keys()].filter((k) => k.startsWith('dg:d:') || k.startsWith('dg:p:'))).toEqual([]);
    // The index is popped, never deleted wholesale; expiries are set only once (NX).
    expect(v.log.some((c) => c[0] === 'DEL' && c[1]!.startsWith('dg:idx:'))).toBe(false);
    expect(v.log.filter((c) => c[0] === 'EXPIRE').every((c) => c.at(-1) === 'NX')).toBe(true);
  });

  it('REQ-DP-010 两个副本共享 Valkey 时每个计数只由一个副本认领，未确认的不会被另一副本重复写出（安全审查 L7）', async () => {
    const v = fakeValkey();
    let now = 10 * 60_000;
    const a = new ValkeyDenialThrottle(v, () => now, 'replica-a');
    const b = new ValkeyDenialThrottle(v, () => now, 'replica-b');
    for (let i = 0; i < 5; i++) await a.first(S, 'outside-turn', 'guling', ctx);
    now += 120_000;
    const [da, db] = [await a.drain(), await b.drain()];
    expect([...da, ...db].map((d) => d.suppressed)).toEqual([4]);
    // Not acknowledged by its claimer: the other replica still never returns it; the claimer does.
    const claimer = da.length === 1 ? a : b;
    const other = claimer === a ? b : a;
    expect(await other.drain()).toEqual([]);
    const again = await claimer.drain();
    expect(again.map((d) => d.suppressed)).toEqual([4]);
    await again[0]!.ack!();
    expect([await a.drain(), await b.drain()]).toEqual([[], []]);
    expect([...v.kv.keys()].filter((k) => /^dg:[dpc]:/.test(k))).toEqual([]);
    // A pending counter left by an earlier version (dg:p:, listed in dg:pidx) is claimed once as well.
    for (let i = 0; i < 3; i++) await a.first(S, 'pdp', 'guling', ctx);
    now += 120_000;
    const key = [...v.kv.keys()].find((k) => k.startsWith('dg:d:'))!;
    await v.command(['RENAME', key, key.replace('dg:d:', 'dg:p:')]);
    await v.command(['SADD', 'dg:pidx', `${key.replace('dg:d:', 'dg:p:')}|${ctx.tenantId}:${ctx.memberId}`]);
    const [pa, pb] = [await a.drain(), await b.drain()];
    expect([...pa, ...pb].map((d) => d.suppressed)).toEqual([2]);
  });

  it('REQ-DP-010 副本标识只接受安全字符', () => {
    expect(() => new ValkeyDenialThrottle(fakeValkey(), Date.now, 'bad:id')).toThrow(/replica/);
  });

  it('REQ-DP-010 按会话限速的每分钟与每回合上限', async () => {
    const v = fakeValkey();
    const r = new ValkeyRateLimiter(v, { rpm: 3, perTurn: 5, now: () => 0 });
    const got = [];
    for (let i = 0; i < 4; i++) got.push(await r.take(S, 'turn1'));
    expect(got).toEqual(['ok', 'ok', 'ok', 'minute']);
    await expect(r.take('not-a-session', 'turn1')).rejects.toThrow();
  });
});
