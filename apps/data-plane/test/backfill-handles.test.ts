// Spec 020 AC11 (REQ-OPS-004): the data-plane handle backfill — old-scheme decryption, the handle recomputed with the HMAC
// key and compared, sealed with the handles DEK series, self-checked, written with sha256(old sealed) as the expected
// value. Before and after, the same original gives the same handle and the master-key fingerprint is unchanged; an HMAC
// mismatch aborts. Synthetic values only.
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { backfillHandles, COLUMNS, rowKeys, TenantKeyring, type BackfillOutcome, type HandleBackfillSource, type LegacyHandle } from '@guling/core';
import { HandleKeyring } from '@guling/crypto';
import { LegacyHandleOpener } from '@guling/crypto/legacy-handles';
import { MemoryDekStore, MemoryDekWrapper } from '../../../packages/core/test/envelope-fakes.ts';

const T = '00000000-0000-4000-8000-0000000000c1';
const master = randomBytes(32);

function world(n: number) {
  const hmac = new HandleKeyring(master);
  const legacy = new LegacyHandleOpener(master);
  const rows: (LegacyHandle & { enc: Buffer | null; raw: string })[] = [];
  for (let i = 0; i < n; i++) {
    const raw = `SYN${String(5_000_000 + i).padStart(8, '0')}`;
    const handle = hmac.forTenant(T).handleOf('his:patient', raw);
    const sealed = legacy.sealForTest(T, handle, 'his:patient', raw);
    rows.push({ handle, namespace: 'his:patient', sealed, expected: createHash('sha256').update(sealed).digest(), enc: null, raw });
  }
  rows.sort((a, b) => a.handle.localeCompare(b.handle));
  const source: HandleBackfillSource = {
    tenants: async () => [T],
    page: async (_t, after, limit) => rows.filter((r) => r.enc === null && (after === undefined || r.handle > after)).slice(0, limit),
    apply: async (_t, items): Promise<BackfillOutcome[]> =>
      items.map(({ row, enc }) => {
        const r = rows.find((x) => x.handle === row.handle)!;
        if (r.enc !== null) return 'already';
        if (!createHash('sha256').update(r.sealed).digest().equals(row.expected)) return 'changed';
        r.enc = enc;
        return 'done';
      }),
  };
  const keyring = new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: false });
  return { hmac, legacy, rows, source, keyring };
}

describe('REQ-OPS-004 句柄映射回填子命令（规格 020 AC11）', () => {
  it('re-encrypts every mapping with the handles series; same original → same handle; fingerprint unchanged', async () => {
    const w = world(7);
    const fp = w.hmac.fingerprint();
    const logs: Record<string, unknown>[] = [];
    const r = await backfillHandles({ source: w.source, keyring: w.keyring, openLegacy: (t, h, ns, s) => w.legacy.open(t, h, ns, s), handleOf: (t, ns, raw) => w.hmac.forTenant(t).handleOf(ns, raw), log: (e) => logs.push(e), batch: 3 });
    expect(r).toEqual({ exitCode: 0, counts: { [T]: { done: 7 } } });
    for (const row of w.rows) {
      const back = await w.keyring.open(T, COLUMNS.handleSealed, rowKeys.handle(row.handle, row.namespace), null, row.enc!);
      expect(back.toString('utf8')).toBe(row.raw);
      expect(new HandleKeyring(master).forTenant(T).handleOf('his:patient', row.raw)).toBe(row.handle);
    }
    expect(new HandleKeyring(master).fingerprint()).toBe(fp);
    expect(JSON.stringify(logs)).not.toContain('SYN');
  });

  it('a mapping whose recomputed handle differs (a swapped old ciphertext) aborts with exit 1 before writing it', async () => {
    const w = world(2);
    // Row 0 carries row 1's old ciphertext re-sealed under row 0's binding: decrypts, but to the wrong original.
    w.rows[0]!.sealed = w.legacy.sealForTest(T, w.rows[0]!.handle, 'his:patient', w.rows[1]!.raw);
    const logs: Record<string, unknown>[] = [];
    const r = await backfillHandles({ source: w.source, keyring: w.keyring, openLegacy: (t, h, ns, s) => w.legacy.open(t, h, ns, s), handleOf: (t, ns, raw) => w.hmac.forTenant(t).handleOf(ns, raw), log: (e) => logs.push(e) });
    expect(r.exitCode).toBe(1);
    expect(w.rows.every((x) => x.enc === null)).toBe(true);
    expect(logs.map((l) => l.event)).toContain('handle.integrity-failed');
    expect(JSON.stringify(logs)).not.toContain('SYN');
    for (const row of w.rows) expect(JSON.stringify([logs, r.error])).not.toContain(row.handle);
  });

  it('a self-check difference after sealing aborts with exit 1; the log and the error name the namespace, never the handle', async () => {
    const w = world(2);
    const original = w.keyring.open.bind(w.keyring);
    w.keyring.open = async (...args: Parameters<typeof original>) => Buffer.concat([await original(...args), Buffer.from('x')]);
    const logs: Record<string, unknown>[] = [];
    const r = await backfillHandles({ source: w.source, keyring: w.keyring, openLegacy: (t, h, ns, s) => w.legacy.open(t, h, ns, s), handleOf: (t, ns, raw) => w.hmac.forTenant(t).handleOf(ns, raw), log: (e) => logs.push(e) });
    expect(r.exitCode).toBe(1);
    expect(r.error).toContain('entity_handles.sealed (his:patient)');
    expect(logs.map((l) => l.event)).toContain('handle.integrity-failed');
    for (const row of w.rows) expect(JSON.stringify([logs, r.error])).not.toContain(row.handle);
    expect(JSON.stringify(logs)).not.toContain('SYN');
  });
});
