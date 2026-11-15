// Spec 012 AC3/AC4/AC5 and spec 020 AC11: collecting handles, collision checks, resolving only declared parameters,
// originals under the handles DEK series with the HMAC recomputed on every resolution.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HandleKeyring } from '@guling/crypto';
import { COLUMNS, HandleService, rowKeys, TenantKeyring, type HandleRow, type HandleStore } from '../src/index.ts';
import { MemoryDekStore, MemoryDekWrapper } from './envelope-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';

class MemoryHandles implements HandleStore {
  rows = new Map<string, HandleRow>();
  saves = 0;
  failSave = false;
  /** Simulates a concurrent first insert: the row exists, but this statement's snapshot did not see it. */
  hideOnSave = new Set<string>();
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
  }
}

function setup() {
  const store = new MemoryHandles();
  const logs: Record<string, unknown>[] = [];
  const keyring = new HandleKeyring(randomBytes(32));
  const deks = new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: true });
  return { store, logs, keyring, deks, svc: new HandleService({ keyring, deks, store, log: (e) => void logs.push(e) }) };
}

describe('REQ-DP-004 句柄收集与映射写入（规格 012 AC3）', () => {
  it('dedupes, writes once per flush, and the same value always gets the same handle', async () => {
    const { svc, store } = setup();
    const c = svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN00000001');
    expect(c.handle('patient', 'SYN00000001')).toBe(h);
    expect(c.handle('order', 'SYN00000001')).not.toBe(h);
    expect(c.size).toBe(2);
    await c.flush();
    expect(store.saves).toBe(1);
    expect(store.rows.size).toBe(2);
    const again = svc.collector(T, 'synth');
    expect(again.handle('patient', 'SYN00000001')).toBe(h);
    await again.flush(); // existing row, same value: fine
    expect(store.rows.size).toBe(2);
    expect(svc.collector(U, 'synth').handle('patient', 'SYN00000001')).not.toBe(h);
  });

  it('an existing row with another value, namespace or broken ciphertext is a collision: refused and alerted, value not logged', async () => {
    const { svc, store, logs, deks } = setup();
    const c = svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN00000001');
    await c.flush();
    const row = store.rows.get(`${T}:${h}`)!;
    // Forge a row for the same handle with another value (what a collision would look like): valid ciphertext, wrong original.
    store.rows.set(`${T}:${h}`, { ...row, sealedEnc: deks.seal(await deks.prepare(T, 1), COLUMNS.handleSealed, rowKeys.handle(h, 'synth:patient'), null, Buffer.from('SYN99999999')) });
    const d = svc.collector(T, 'synth');
    d.handle('patient', 'SYN00000001');
    await expect(d.flush()).rejects.toThrow();
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.collision', namespace: 'synth:patient', count: 1 }));
    // Neither the value nor the handle itself appears in any log line (fixed with 4.3b, found while drafting spec 026).
    expect(JSON.stringify(logs)).not.toContain('SYN0000000');
    expect(JSON.stringify(logs)).not.toContain(h);
    expect(logs.every((l) => !('handle' in l))).toBe(true);
    store.rows.set(`${T}:${h}`, { ...row, namespace: 'synth:order' });
    const e = svc.collector(T, 'synth');
    e.handle('patient', 'SYN00000001');
    await expect(e.flush()).rejects.toThrow();
  });

  it('a concurrent first insert (invisible to this statement) is loaded and compared; a store failure is thrown', async () => {
    const { svc, store } = setup();
    const c = svc.collector(T, 'synth');
    const h = c.handle('patient', 'SYN1');
    await c.flush();
    store.hideOnSave.add(h);
    const d = svc.collector(T, 'synth');
    d.handle('patient', 'SYN1');
    await d.flush(); // loaded afterwards: same value
    store.failSave = true;
    const e = svc.collector(T, 'synth');
    e.handle('patient', 'SYN2');
    await expect(e.flush()).rejects.toThrow('db down');
  });
});

async function withHandle(svc: HandleService, connector = 'synth', type = 'patient', raw = 'SYN00000001') {
  const c = svc.collector(T, connector);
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
    const c = svc.collector(T, 'synth');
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
  it('a row with another scheme is refused on resolve and on flush; a concurrent insert that rolled back is refused', async () => {
    const { svc, store } = setup();
    const h = await withHandle(svc);
    const row = store.rows.get(`${T}:${h}`)!;
    store.rows.set(`${T}:${h}`, { ...row, scheme: 2 });
    await expect(svc.resolveArgs(T, 'synth', { patient: 'patient' }, { patient: h })).rejects.toMatchObject({ message: '句柄无效' });
    const c = svc.collector(T, 'synth');
    c.handle('patient', 'SYN00000001');
    await expect(c.flush()).rejects.toThrow();
    // Neither inserted nor visible, and still absent after the extra load (the other transaction rolled back).
    const ghost = setup();
    ghost.store.save = async () => ({ existing: [], inserted: [] });
    const g = ghost.svc.collector(T, 'synth');
    g.handle('patient', 'SYN3');
    await expect(g.flush()).rejects.toThrow();
  });
});
