import { describe, expect, it } from 'vitest';
import { hashPassword } from '@guling/crypto';
import { LocalIdentityProvider, RateLimiter } from '../src/index.ts';
import { MemoryLoginStore, fixedClock } from './fakes.ts';

const setup = async () => {
  const store = new MemoryLoginStore();
  store.records.set('hosp/alice', { tenantId: 't1', memberId: 'm1', passwordHash: await hashPassword('correct horse'), status: 'active', lockedUntil: null, failedLogins: 0 });
  store.records.set('hosp/ghost', { tenantId: 't1', memberId: 'm2', passwordHash: await hashPassword('correct horse'), status: 'disabled', lockedUntil: null, failedLogins: 0 });
  const clock = fixedClock('2026-11-13T00:00:00Z');
  store.now = clock.now;
  return { store, clock, idp: new LocalIdentityProvider(store, clock) };
};

describe('REQ-TEN-003 本地账号认证', () => {
  it('accepts the right password and answers every failure identically', async () => {
    const { idp } = await setup();
    expect(await idp.authenticate('hosp', 'alice', 'correct horse')).toEqual({ ok: true, tenantId: 't1', memberId: 'm1' });
    const fail = { ok: false, reason: 'invalid-credentials' };
    // The member id (when the account exists) is for the audit row only; callers answer every failure the same.
    expect(await idp.authenticate('hosp', 'alice', 'wrong')).toEqual({ ...fail, memberId: 'm1' });
    expect(await idp.authenticate('hosp', 'nobody', 'correct horse')).toEqual(fail);
    expect(await idp.authenticate('other', 'alice', 'correct horse')).toEqual(fail);
    expect(await idp.authenticate('hosp', 'ghost', 'correct horse')).toEqual({ ...fail, memberId: 'm2' });
  });

  it('every failure path costs one database round trip after lookup (no timing oracle)', async () => {
    const { idp, store } = await setup();
    await idp.authenticate('hosp', 'nobody', 'x');
    await idp.authenticate('hosp', 'ghost', 'x');
    expect(store.misses).toBe(2);
  });

  it('refuses with busy instead of queueing unbounded password checks', async () => {
    const { idp } = await setup();
    const results = await Promise.all(Array.from({ length: 80 }, () => idp.authenticate('hosp', 'nobody', 'x')));
    expect(results.some((r) => !r.ok && r.reason === 'busy')).toBe(true);
    expect(results.every((r) => !r.ok)).toBe(true);
  }, 30_000); // up to 68 scrypt runs: slow under CPU contention when the suites run in parallel

  it('spends a full password check on unknown accounts (no timing oracle)', async () => {
    const { idp } = await setup();
    const t0 = performance.now();
    await idp.authenticate('hosp', 'alice', 'wrong');
    const known = performance.now() - t0;
    const t1 = performance.now();
    await idp.authenticate('hosp', 'nobody', 'wrong');
    const unknown = performance.now() - t1;
    expect(unknown).toBeGreaterThan(known * 0.5);
  });

  it('locks after 5 failures for 15 minutes, even for the right password', async () => {
    const { idp, clock, store } = await setup();
    for (let i = 0; i < 5; i++) await idp.authenticate('hosp', 'alice', 'wrong');
    expect(store.records.get('hosp/alice')!.lockedUntil).not.toBeNull();
    expect(await idp.authenticate('hosp', 'alice', 'correct horse')).toEqual({ ok: false, reason: 'locked', memberId: 'm1' });
    clock.advance(15 * 60_000 + 1);
    expect((await idp.authenticate('hosp', 'alice', 'correct horse')).ok).toBe(true);
    expect(store.records.get('hosp/alice')!.failedLogins).toBe(0);
  });

  it('rate-limits per key and refills over time', () => {
    const clock = fixedClock('2026-11-13T00:00:00Z');
    const limiter = new RateLimiter(3, 1, clock);
    expect([1, 2, 3, 4].map(() => limiter.take('1.2.3.4'))).toEqual([true, true, true, false]);
    expect(limiter.take('5.6.7.8')).toBe(true);
    clock.advance(1000);
    expect(limiter.take('1.2.3.4')).toBe(true);
  });
});
