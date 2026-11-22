// Spec 012 AC3/AC4/AC5 and spec 020 AC11: collecting handles, collision checks, resolving only declared parameters,
// originals under the handles DEK series with the HMAC recomputed on every resolution.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HandleKeyring, INTL, SM, testSuite, verifiersFor, type HandleScheme } from '@guling/crypto';
import { COLUMNS, HandleService, handlesIn, rowKeys, TenantKeyring, type DisclosureWrite, type HandleRow, type HandleStore } from '../src/index.ts';
import { MemoryDekStore, MemoryDekWrapper } from './envelope-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';

class MemoryHandles implements HandleStore {
  rows = new Map<string, HandleRow>();
  saves = 0;
  failSave = false;
  /** Simulates a concurrent first insert: the row exists, but this statement's snapshot did not see it. */
  hideOnSave = new Set<string>();
  written: DisclosureWrite[] = [];
  async disclose(_d: string, d: DisclosureWrite) {
    this.written.push(d);
  }
  async save(tenantId: string, rows: HandleRow[]) {
    this.saves++;
    if (this.failSave) throw new Error('db down');
    const existing: HandleRow[] = [];
    const inserted: string[] = [];
    for (const r of rows) {
      const key = `${tenantId}:${r.handle}`;
      const found = this.rows.get(key);
      if (found === undefined) {
        this.rows.set(key, r);
        inserted.push(r.handle);
      } else if (!this.hideOnSave.has(r.handle)) existing.push(found);
    }
    return { existing, inserted };
  }
  async load(tenantId: string, handles: string[]) {
    return handles.flatMap((h) => {
      const r = this.rows.get(`${tenantId}:${h}`);
      return r ? [r] : [];
    });
  }  /** handle_scheme_pin(): the scheme the test sets (default: the run's suite, spec 021 T014). */
  pinned = testSuite().handleScheme;
  async scheme(_t: string) {
    return this.pinned;
  }
}

/** `schemes`: the suite's handle schemes (default intl {1}; the sm suite's {1, 2} for the AC10 cases). */
function setup(schemes: ReadonlySet<HandleScheme> = verifiersFor(INTL).handleSchemes) {
  const store = new MemoryHandles();
  const logs: Record<string, unknown>[] = [];
  const keyring = new HandleKeyring(randomBytes(32), schemes);
  const deks = new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: true });
  return { store, logs, keyring, deks, svc: new HandleService({ keyring, deks, store, log: (e) => void logs.push(e) }) };
}

describe('REQ-DP-004 句柄收集与映射写入（规格 012 AC3）', () => {
  it('dedupes, writes once per flush, and the same value always gets the same handle', async () => {
    const { svc, store } = setup();
    const c = await svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN00000001');
    expect(c.handle('patient', 'SYN00000001')).toBe(h);
    expect(c.handle('order', 'SYN00000001')).not.toBe(h);
    expect(c.size).toBe(2);
    await c.flush();
    expect(store.saves).toBe(1);
    expect(store.rows.size).toBe(2);
    const again = await svc.collector(T, 'synth');
    expect(again.handle('patient', 'SYN00000001')).toBe(h);
    await again.flush(); // existing row, same value: fine
    expect(store.rows.size).toBe(2);
    expect((await svc.collector(U, 'synth')).handle('patient', 'SYN00000001')).not.toBe(h);
  });

  it('an existing row with another value, namespace or broken ciphertext is a collision: refused and alerted, value not logged', async () => {
    const { svc, store, logs, deks } = setup();
    const c = await svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN00000001');
    await c.flush();
    const row = store.rows.get(`${T}:${h}`)!;
    // Forge a row for the same handle with another value (what a collision would look like): valid ciphertext, wrong original.
    store.rows.set(`${T}:${h}`, { ...row, sealedEnc: deks.seal(await deks.prepare(T, 1), COLUMNS.handleSealed, rowKeys.handle(h, 'synth:patient'), null, Buffer.from('SYN99999999')) });
    const d = await svc.collector(T, 'synth');
    d.handle('patient', 'SYN00000001');
    await expect(d.flush()).rejects.toThrow();
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.collision', namespace: 'synth:patient', count: 1 }));
    // Neither the value nor the handle itself appears in any log line (fixed with 4.3b, found while drafting spec 026).
    expect(JSON.stringify(logs)).not.toContain('SYN0000000');
    expect(JSON.stringify(logs)).not.toContain(h);
    expect(logs.every((l) => !('handle' in l))).toBe(true);
    store.rows.set(`${T}:${h}`, { ...row, namespace: 'synth:order' });
    const e = await svc.collector(T, 'synth');
    e.handle('patient', 'SYN00000001');
    await expect(e.flush()).rejects.toThrow();
  });

  it('a concurrent first insert (invisible to this statement) is loaded and compared; a store failure is thrown', async () => {
    const { svc, store } = setup();
    const c = await svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN1');
    await c.flush();
    store.hideOnSave.add(h);
    const d = await svc.collector(T, 'synth');
    d.handle('patient', 'SYN1');
    await d.flush(); // loaded afterwards: same value
    store.failSave = true;
    const e = await svc.collector(T, 'synth');
    e.handle('patient', 'SYN2');
    await expect(e.flush()).rejects.toThrow('db down');
  });
});

async function withHandle(svc: HandleService, connector = 'synth', type = 'patient', raw = 'SYN00000001') {
  const c = await svc.collector(T, connector);
  const h = c.handle(type, raw);
  await c.flush();
  return h;
}
describe('REQ-DP-004 句柄解析（规格 012 AC4）', () => {
  it('resolves only declared top-level parameters, without touching the input', async () => {
    const { svc } = setup();
    const h = await withHandle(svc);
    const args = { patient: h, note: h, nested: { patient: h } };
    const r = await svc.resolveArgs(T, 'synth', { patient: 'patient' }, args);
    expect(r.args).toEqual({ patient: 'SYN00000001', note: h, nested: { patient: h } });
    expect(args.patient).toBe(h);
    expect([...r.resolved]).toEqual([['SYN00000001', h]]);
    const none = await svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: 'C3-01' });
    expect(none.args).toEqual({ patient: 'C3-01' });
    expect(none.resolved.size).toBe(0);
  });

  it('refuses unknown handles, other tenants, other connectors and other entity types', async () => {
    const { svc } = setup();
    const h = await withHandle(svc);
    const order = await withHandle(svc, 'synth', 'order', 'ORD-1');
    const his = await withHandle(svc, 'his', 'patient', 'SYN00000001');
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: `h_${'a'.repeat(20)}` })).rejects.toMatchObject({ message: '句柄无效' });
    await expect(svc.resolveArgs(U, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ message: '句柄无效' });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: his })).rejects.toMatchObject({ message: '句柄无效' });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: order })).rejects.toMatchObject({ message: '句柄无效' });
  });

  it('a tampered mapping row fails to open and is refused', async () => {
    const { svc, store } = setup();
    const h = await withHandle(svc);
    const row = store.rows.get(`${T}:${h}`)!;
    const sealedEnc = Buffer.from(row.sealedEnc!);
    sealedEnc[sealedEnc.length - 1]! ^= 1;
    store.rows.set(`${T}:${h}`, { ...row, sealedEnc });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ message: '句柄无效' });
  });

  it('REQ-OPS-004 a row not yet re-encrypted (sealed_enc NULL) is refused with handle-unavailable', async () => {
    const { svc, store } = setup();
    const h = await withHandle(svc);
    store.rows.set(`${T}:${h}`, { ...store.rows.get(`${T}:${h}`)!, sealedEnc: null });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ publicCode: 'handle-unavailable' });
  });

  it('REQ-OPS-004 every resolution recomputes the HMAC: a valid ciphertext of another original is crypto-integrity and alerted', async () => {
    const { svc, store, deks, logs } = setup();
    const h = await withHandle(svc);
    const row = store.rows.get(`${T}:${h}`)!;
    store.rows.set(`${T}:${h}`, { ...row, sealedEnc: deks.seal(await deks.prepare(T, 1), COLUMNS.handleSealed, rowKeys.handle(h, row.namespace), null, Buffer.from('SYN77777777')) });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    expect(logs).toContainEqual(expect.objectContaining({ event: 'handle.integrity-failed', namespace: 'synth:patient' }));
    expect(JSON.stringify(logs)).not.toContain('SYN7');
  });

  it('REQ-OPS-004 originals longer than 1,071 bytes are refused before anything is written', async () => {
    const { svc, store } = setup();
    const c = await svc.collector(T, 'synth');
    c.handle('patient', 'x'.repeat(1072));
    await expect(c.flush()).rejects.toMatchObject({ code: 'invalid' });
    expect(store.saves).toBe(0);
  });
});

describe('REQ-DP-004 原值回显检测（规格 012 AC5，安全审查 M1/M2）', () => {
  it('finds a resolved original in any string value, number or object key; ignores originals shorter than 4', () => {
    const { svc } = setup();
    const resolved = new Map([
      ['SYN00000001', 'h_aaaaaaaaaaaaaaaaaaaa'],
      ['42', 'h_cccccccccccccccccccc'],
      ['12345678', 'h_dddddddddddddddddddd'],
    ]);
    expect(svc.echoes({ msg: '未找到 SYN00000001' }, resolved)).toBe(true);
    expect(svc.echoes({ list: [{ x: 'a"SYN00000001' }] }, resolved)).toBe(true);
    expect(svc.echoes({ SYN00000001: { ok: true } }, resolved)).toBe(true);
    expect(svc.echoes({ n: 12345678 }, resolved)).toBe(true);
    expect(svc.echoes('raw text SYN00000001', resolved)).toBe(true);
    expect(svc.echoes({ n: 42, s: '42', bed: 'C3-01' }, resolved)).toBe(false);
    expect(svc.echoes({ msg: 'SYN00000001' }, new Map())).toBe(false);
  });
});

describe('REQ-DP-004 映射行校验（规格 012 AC3/AC6，安全审查 L2）', () => {
  it('a row with another scheme is refused on resolve (crypto-integrity, alerted) and on flush; a concurrent insert that rolled back is refused', async () => {
    const { svc, store, logs } = setup();
    const h = await withHandle(svc);
    const row = store.rows.get(`${T}:${h}`)!;
    store.rows.set(`${T}:${h}`, { ...row, scheme: store.pinned === 1 ? 2 : 1 });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.integrity-failed', reason: 'scheme' }));
    const c = await svc.collector(T, 'synth');
    c.handle('patient', 'SYN00000001');
    await expect(c.flush()).rejects.toThrow();
    // Neither inserted nor visible, and still absent after the extra load (the other transaction rolled back).
    const ghost = setup();
    ghost.store.save = async () => ({ existing: [], inserted: [] });
    const g = await ghost.svc.collector(T, 'synth');
    g.handle('patient', 'SYN3');
    await expect(g.flush()).rejects.toThrow();
  });
});

describe('REQ-OPS-004 切换前后句柄不变 / 方案 2（规格 021 AC10）', () => {
  it('the tenant scheme is pinned once (store.scheme) and decides the handle: scheme 1 tenants keep HMAC-SHA256 handles', async () => {
    const one = setup(verifiersFor(SM).handleSchemes);
    one.store.pinned = 1;
    const two = new HandleService({ keyring: one.keyring, deks: one.deks, store: Object.assign(new MemoryHandles(), { pinned: 2 as const }) });
    const h1 = (await one.svc.collector(T, 'synth')).handle('patient', 'SYN00000001');
    const h2 = (await two.collector(T, 'synth')).handle('patient', 'SYN00000001');
    expect(h1).toBe(one.keyring.forTenant(T, 1).handleOf('synth:patient', 'SYN00000001'));
    expect(h2).toBe(one.keyring.forTenant(T, 2).handleOf('synth:patient', 'SYN00000001'));
    expect(h1).not.toBe(h2);
    // The scheme is asked once per tenant (pinned values never change).
    let asked = 0;
    const counting = Object.assign(new MemoryHandles(), { scheme: async () => (asked++, 2 as const) });
    const svc = new HandleService({ keyring: one.keyring, deks: one.deks, store: counting });
    await svc.collector(T, 'synth');
    await svc.collector(T, 'synth');
    expect(asked).toBe(1);
  });

  it('scheme 2 rows are written with scheme 2 and resolve; an unknown pinned scheme is an integrity failure', async () => {
    const x = setup(verifiersFor(SM).handleSchemes);
    x.store.pinned = 2;
    const c = await x.svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN00000077');
    await c.flush();
    expect(x.store.rows.get(`${T}:${h}`)!.scheme).toBe(2);
    expect((await x.svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).args.patient).toBe('SYN00000077');
    const bad = new HandleService({ keyring: x.keyring, deks: x.deks, store: Object.assign(new MemoryHandles(), { scheme: async () => 3 as 1 }) });
    await expect(bad.collector(T, 'synth')).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
  });

  it('intl: a tenant pinned to scheme 2 is an integrity failure (alerted) for collecting and resolving, never handled with scheme 1', async () => {
    const x = setup();
    x.store.pinned = 2;
    await expect(x.svc.collector(T, 'synth')).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    await expect(x.svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: 'h_aaaaaaaaaaaaaaaaaaaa' })).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    expect(x.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.integrity-failed', reason: 'scheme-not-allowed' }));
    expect(x.store.rows.size).toBe(0);
  });
});

describe('REQ-DP-004 披露参数与显示解密（规格 023 AC2、AC3 第 6 条）', () => {
  const basis = { sessionId: '55555555-5555-4555-8555-555555555555', tool: 'patient_find', scope: 'own' as const, identifyingArgs: false };

  it('REQ-DP-004 收集器带披露参数、映射写入后返回待登记的披露、写入失败即拒绝', async () => {
    const { svc, store } = setup();
    const c = await svc.collector(T, 'synth', basis);
    const a = c.handle('patient', 'SYN00000001');
    const b = c.handle('patient', 'SYN00000002');
    expect(c.minted).toEqual(new Set([a, b]));
    // Only the minted handles that were handed over (b dropped; a foreign handle ignored).
    const w = await c.flush([a, `h_${'q'.repeat(20)}`]);
    expect(store.saves).toBe(1);
    expect(w).toEqual({ ...basis, connector: 'synth', handles: [a] });
    expect(store.written).toEqual([]); // registered only by the caller, after its audit row (security review L1)
    await svc.disclose(T, w);
    expect(store.written).toEqual([w]);
    expect(store.rows.size).toBe(2);
    // Without a basis: mappings only, no disclosure argument at all.
    const plain = await svc.collector(T, 'synth');
    plain.handle('patient', 'SYN00000003');
    expect(await plain.flush([a])).toBeUndefined();
    expect(store.written).toHaveLength(1);
    store.failSave = true;
    const e = await svc.collector(T, 'synth', basis);
    const h = e.handle('patient', 'SYN00000004');
    await expect(e.flush([h])).rejects.toThrow('db down');
  });

  it('REQ-DP-004 handlesIn: string leaves and keys, boundary rule (spec 022), no partial or adjacent matches', () => {
    const h = `h_${'a'.repeat(20)}`;
    const k = `h_${'b'.repeat(20)}`;
    expect(handlesIn({ x: [`见 ${h}。`], [k]: 1, y: `x${h}`, z: `${h}_2`, n: 3 })).toEqual(new Set([h, k]));
    expect(handlesIn(`${h.slice(0, 15)}…`)).toEqual(new Set());
  });

  it('REQ-DP-004 reveal decrypts and checks like resolveArgs: missing and unavailable (not re-encrypted, integrity)', async () => {
    const { svc, store, logs, deks } = setup();
    const h = await withHandle(svc, 'synth', 'patient', 'SYN00000001');
    const g = await withHandle(svc, 'synth', 'patient', 'SYN00000002');
    const n = await withHandle(svc, 'synth', 'patient', 'SYN00000003');
    store.rows.set(`${T}:${n}`, { ...store.rows.get(`${T}:${n}`)!, sealedEnc: null });
    // A row whose ciphertext opens to another value: integrity failure (alerted, value not logged).
    store.rows.set(`${T}:${g}`, { ...store.rows.get(`${T}:${g}`)!, sealedEnc: deks.seal(await deks.prepare(T, 1), COLUMNS.handleSealed, rowKeys.handle(g, 'synth:patient'), null, Buffer.from('SYN99999999')) });
    const missing = `h_${'z'.repeat(20)}`;
    const r = await svc.reveal(T, [h, g, n, missing, 'not-a-handle']);
    expect(r.get(h)).toEqual({ namespace: 'synth:patient', value: 'SYN00000001' });
    expect(r.get(g)).toBe('unavailable');
    expect(r.get(n)).toBe('unavailable');
    expect(r.get(missing)).toBe('missing');
    expect(r.has('not-a-handle')).toBe(false);
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.integrity-failed' }));
    expect(JSON.stringify(logs)).not.toContain('SYN');
    // Another tenant sees nothing.
    expect((await svc.reveal(U, [h])).get(h)).toBe('missing');
  });
});
