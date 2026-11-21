// Spec 020 AC3 / AC4 / AC14 / AC16 (REQ-OPS-004, NFR-SEC-002): the tenant keyring — creation by observed version,
// leases, refresh, caches, KEK minimum, maintenance — over in-memory adapters. Synthetic values only.
import { describe, expect, it } from 'vitest';
import { SM } from '@guling/crypto';
import { COLUMNS, DomainError, Lease, QuotaExceeded, rowKeys, TenantKeyring } from '../src/index.ts';
import { MemoryDekStore, MemoryDekWrapper, StepClock } from './envelope-fakes.ts';

const T = '00000000-0000-4000-8000-000000000001';
const S = '00000000-0000-4000-8000-0000000000aa';
const R = '00000000-0000-4000-8000-0000000000bb';
const setup = (o: { canCreate?: boolean; purpose?: 'columns' | 'handles'; checkTenantStatus?: boolean } = {}) => {
  const clock = new StepClock();
  const store = new MemoryDekStore();
  store.now = () => clock.now();
  const wrapper = new MemoryDekWrapper(o.purpose ?? 'columns');
  const logs: Record<string, unknown>[] = [];
  const ring = new TenantKeyring({ purpose: o.purpose ?? 'columns', store, wrapper, canCreate: o.canCreate ?? true, checkTenantStatus: o.checkTenantStatus ?? true, clock, log: (e) => logs.push(e) });
  return { clock, store, wrapper, ring, logs };
};
const title = Buffer.from('合成会话标题');
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: DomainError) => e.publicCode ?? e.name);

describe('REQ-OPS-004 sm 套件：新 DEK 为 alg 2、smkek 包装、HKDF-SM3 派生（规格 021 AC9）', () => {
  it('creates alg 2 rows with a smkek wrapping; seals alg 2 ciphertext; an alg 1 row still opens; a vault wrapping is refused', async () => {
    const clock = new StepClock();
    const store = new MemoryDekStore();
    store.now = () => clock.now();
    const wrapper = new MemoryDekWrapper('columns');
    const intl = new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: true, checkTenantStatus: true, clock });
    const old = intl.seal(await intl.prepare(T, 1), COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    expect(old[1]).toBe(1);
    store.retireAll(T);
    wrapper.prefix = 'smkek:';
    const sm = new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: true, checkTenantStatus: true, clock, suite: SM });
    const lease = await sm.prepare(T, 1);
    expect(lease.alg).toBe(2);
    expect(store.rowsOf(T).find((r) => r.version === lease.version)).toMatchObject({ alg: 2 });
    expect(store.rowsOf(T).find((r) => r.version === lease.version)!.wrapped).toMatch(/^smkek:v1:/);
    const ct = sm.seal(lease, COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    expect(ct[1]).toBe(2);
    expect(ct.length).toBe(title.length + 50);
    expect((await sm.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct)).toString()).toBe(title.toString());
    expect((await sm.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, old)).toString()).toBe(title.toString());
    // A suite / wrapping mismatch never inserts a row: a vault wrapping under sm is malformed.
    store.retireAll(T);
    wrapper.prefix = 'vault:';
    const before = store.rowsOf(T).length;
    expect(await code(new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: true, checkTenantStatus: true, clock, suite: SM }).prepare(T, 1))).toBe('crypto-integrity');
    expect(store.rowsOf(T)).toHaveLength(before);
  });
});

describe('REQ-OPS-004 DEK 创建、租约与额度', () => {
  it('creates version 1 (observed max + 1) before the first encryption; the row exists before it is used', async () => {
    const { ring, store } = setup();
    const lease = await ring.prepare(T, 1);
    expect(store.rowsOf(T).map((r) => r.version)).toEqual([1]);
    expect(lease.version).toBe(1);
    const ct = ring.seal(lease, COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    expect((await ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct)).toString()).toBe(title.toString());
  });

  it('concurrent creation yields one row; the loser drops its own plaintext and uses the stored one', async () => {
    const a = setup();
    const b = new TenantKeyring({ purpose: 'columns', store: a.store, wrapper: a.wrapper, canCreate: true, checkTenantStatus: true, clock: a.clock });
    const [la, lb] = await Promise.all([a.ring.prepare(T, 1), b.prepare(T, 1)]);
    expect(a.store.rowsOf(T)).toHaveLength(1);
    expect(la.version).toBe(1);
    expect(lb.version).toBe(1);
    const ct = b.seal(lb, COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    expect((await a.ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct)).toString()).toBe(title.toString());
  });

  it('refuses a datakey whose plaintext is not 32 bytes or whose key_version differs from the wrapping prefix (L10)', async () => {
    const x = setup();
    x.wrapper.plaintextLength = 16;
    expect(await code(x.ring.prepare(T, 1))).toBe('crypto-integrity');
    const y = setup();
    y.wrapper.versionSkew = 1;
    expect(await code(y.ring.prepare(T, 1))).toBe('crypto-integrity');
    expect(y.store.rowsOf(T)).toHaveLength(0);
  });

  it('a non-creating process (data-plane for columns) refuses when there is no version', async () => {
    const { ring, store } = setup({ canCreate: false });
    expect(await code(ring.prepare(T, 1))).toBe('crypto-unavailable');
    expect(store.inserts).toBe(0);
  });

  it('prepare reserves the whole transaction once (block of 4096); seal is synchronous and counts down', async () => {
    const { ring, store } = setup();
    const lease = await ring.prepare(T, 3);
    expect(store.reserves).toBe(1);
    for (let i = 0; i < 3; i++) ring.seal(lease, COLUMNS.approvalTitle, rowKeys.id(R), S, title);
    expect(() => ring.seal(lease, COLUMNS.approvalTitle, rowKeys.id(R), S, title)).toThrow(QuotaExceeded);
    await ring.prepare(T, 10);
    expect(store.reserves).toBe(1); // served from the block
    await ring.prepare(T, 5000);
    expect(store.reserves).toBe(2); // larger than the block: own reservation
    expect(store.rowsOf(T)[0]!.reserved).toBe(4096n + 5000n);
  });

  it('run(): QuotaExceeded inside the transaction → prepare again outside with a larger n and retry once', async () => {
    const { ring } = setup();
    let calls = 0;
    const out = await ring.run(T, 1, async (lease) => {
      calls++;
      ring.seal(lease, COLUMNS.approvalTitle, rowKeys.id(R), S, title);
      if (calls === 1) ring.seal(lease, COLUMNS.approvalQuestion, rowKeys.id(R), S, title);
      return lease.remaining;
    });
    expect(calls).toBe(2);
    expect(out).toBe(1);
  });

  it('reserve returning null refreshes and retries once with the newest version; a retired version only refreshes', async () => {
    const { ring, store, wrapper, clock } = setup({ canCreate: false });
    const creator = new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: true, checkTenantStatus: true, clock });
    await creator.prepare(T, 1);
    const first = await ring.prepare(T, 4096); // uses up its block
    expect(first.version).toBe(1);
    await creator.createNext(T, 1); // elsewhere: version 2 retires version 1
    const lease = await ring.prepare(T, 1);
    expect(lease.version).toBe(2);
    expect(store.rowsOf(T)).toHaveLength(2);
  });

  it('seal checks not_after; past it the next prepare creates a new version', async () => {
    const { ring, clock, store } = setup();
    const lease = await ring.prepare(T, 2);
    clock.advance(91 * 86_400_000);
    expect(() => ring.seal(lease, COLUMNS.sessionTitle, rowKeys.id(S), S, title)).toThrow(QuotaExceeded);
    expect((await ring.prepare(T, 1)).version).toBe(2);
    expect(store.rowsOf(T)[0]!.retiredAt).not.toBeNull();
  });

  it('does not encrypt with a version wrapped below the KEK minimum (M4): creates the next one', async () => {
    const { ring, wrapper, clock } = setup();
    await ring.prepare(T, 1);
    wrapper.rotate();
    wrapper.min = 2;
    clock.advance(61_000);
    const lease = await ring.prepare(T, 1);
    expect(lease.version).toBe(2);
  });
});

describe('REQ-OPS-004 缓存、刷新与租户状态', () => {
  it('KeyObject cache keyed by the wrapping hash: re-wrapping causes one new unwrap (KCV unchanged)', async () => {
    const { ring, store, wrapper, clock } = setup();
    const lease = await ring.prepare(T, 2);
    const ct = ring.seal(lease, COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    await ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct);
    const unwraps = wrapper.unwraps;
    await ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct);
    expect(wrapper.unwraps).toBe(unwraps);
    wrapper.rotate();
    const row = store.rowsOf(T)[0]!;
    row.wrapped = wrapper.rewrap(row.wrapped);
    row.kekVersion = 2;
    clock.advance(61_000);
    expect((await ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct)).toString()).toBe(title.toString());
    expect(wrapper.unwraps).toBe(unwraps + 1);
  });

  it('a KCV mismatch (a substituted DEK row) is an integrity failure and is alerted', async () => {
    const { ring, store, logs } = setup();
    const lease = await ring.prepare(T, 1);
    const ct = ring.seal(lease, COLUMNS.sessionTitle, rowKeys.id(S), S, title);
    const other = setup();
    await other.ring.prepare(T, 1);
    const fresh = new TenantKeyring({ purpose: 'columns', store, wrapper: other.wrapper, canCreate: false, checkTenantStatus: true, log: (e) => logs.push(e) });
    store.rowsOf(T)[0]!.wrapped = other.store.rowsOf(T)[0]!.wrapped; // owner swaps the wrapping, KCV stays
    expect(await code(fresh.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, ct))).toBe('crypto-integrity');
    expect(logs.some((l) => l.event === 'crypto.integrity-failed' && l.reason === 'kcv')).toBe(true);
  });

  it('refreshes every 60 s; a disabled tenant is evicted and refused; the KEK name never comes from the database', async () => {
    const { ring, store, clock } = setup();
    await ring.prepare(T, 1);
    store.status.set(T, 'disabled');
    await ring.prepare(T, 1); // still cached
    clock.advance(61_000);
    expect(await code(ring.prepare(T, 1))).toBe('forbidden');
    expect(await code(ring.prepare('not-a-uuid', 1))).toBe('invalid');
  });

  it('a newer version found on refresh replaces the old one and voids its remaining quota', async () => {
    const { ring, store, clock } = setup();
    await ring.prepare(T, 1);
    await ring.createNext(T, 1);
    clock.advance(61_000);
    const before = store.reserves;
    const lease = await ring.prepare(T, 1);
    expect(lease.version).toBe(2);
    expect(store.reserves).toBe(before + 1);
  });

  it('Transit refusing on a cache miss: crypto-unavailable (never plaintext)', async () => {
    const { ring, wrapper } = setup();
    wrapper.fail = 'refuse';
    expect(await code(ring.prepare(T, 1))).toBe('crypto-unavailable');
  });
});

describe('REQ-OPS-004 维护任务', () => {
  it('creates ahead at 80 % of the budget and on day 80; reports churn (> 3 versions in 24 h)', async () => {
    const { ring, store, clock, logs } = setup();
    expect((await ring.maintain(T)).created).toBe(true);
    store.rowsOf(T)[0]!.reserved = 858_993_459n;
    expect((await ring.maintain(T)).created).toBe(true);
    clock.advance(80 * 86_400_000);
    expect((await ring.maintain(T)).created).toBe(true);
    expect(store.rowsOf(T)).toHaveLength(3);
    await ring.createNext(T, 3);
    await ring.createNext(T, 4);
    await ring.createNext(T, 5);
    await ring.maintain(T);
    expect(logs.some((l) => l.event === 'crypto.dek-churn')).toBe(true);
  });

  it('verifies re-wrapped rows (verified_kek_version < kek_version) by KCV; a mismatch is not marked and alerts', async () => {
    const { ring, store, wrapper, logs } = setup();
    await ring.prepare(T, 1);
    wrapper.rotate();
    const row = store.rowsOf(T)[0]!;
    row.wrapped = wrapper.rewrap(row.wrapped);
    row.kekVersion = 2;
    expect((await ring.maintain(T)).verified).toEqual([1]);
    expect(row.verifiedKekVersion).toBe(2);
    row.kekVersion = 3;
    row.wrapped = wrapper.rewrap(store.rowsOf(T)[0]!.wrapped).replace('vault:v2:', 'vault:v2:'); // same key, kek 3 claimed
    row.kcv = Buffer.alloc(32, 1);
    expect((await ring.maintain(T)).verified).toEqual([]);
    expect(logs.some((l) => l.event === 'crypto.integrity-failed' && l.reason === 'verify')).toBe(true);
  });

  it('data-plane never creates columns DEKs', async () => {
    const { ring, store } = setup({ canCreate: false });
    expect((await ring.maintain(T)).created).toBe(false);
    expect(store.inserts).toBe(0);
  });
});

describe('NFR-SEC-002 DEK 不进日志与错误', () => {
  it('leases serialise without key material; errors carry no key bytes', async () => {
    const { ring, wrapper, logs } = setup();
    const lease = await ring.prepare(T, 1);
    expect(JSON.stringify(lease)).not.toMatch(/key|dek"/i);
    expect(lease).toBeInstanceOf(Lease);
    wrapper.fail = 'refuse';
    const err = await ring.open(T, COLUMNS.sessionTitle, rowKeys.id(S), S, Buffer.alloc(40)).catch((e: Error) => e);
    const text = JSON.stringify(logs) + String((err as Error).message) + String((err as Error).stack);
    for (const k of wrapper.kek.values()) expect(text).not.toContain(k.toString('base64'));
  });
});

describe('NFR-SEC-002 句柄不进日志（规格 020）', () => {
  it('an integrity failure on a handle mapping logs the namespace only, never the handle', async () => {
    const { ring, logs } = setup({ purpose: 'handles' });
    const handle = 'h_synthetichandle23456';
    const rk = rowKeys.handle(handle, 'his:patient');
    const lease = await ring.prepare(T, 1);
    const ct = ring.seal(lease, COLUMNS.handleSealed, rk, null, Buffer.from('SYN00000001'));
    ct[ct.length - 1]! ^= 1;
    expect(await code(ring.open(T, COLUMNS.handleSealed, rk, null, ct))).toBe('crypto-integrity');
    expect(await code(ring.open(T, COLUMNS.handleSealed, rk, null, Buffer.alloc(3)))).toBe('crypto-integrity');
    const alerts = logs.filter((l) => l.level === 'alert');
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    expect(alerts.every((l) => l.namespace === 'his:patient' && l.rowKey === undefined)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(handle);
    expect(JSON.stringify(logs)).not.toContain('SYN0');
  });
});
