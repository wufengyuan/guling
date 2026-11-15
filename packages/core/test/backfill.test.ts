// Spec 020 AC8 (REQ-OPS-004): the backfill service over an in-memory source that mirrors the database functions —
// self-check, current-version lease, per-page apply with its audit (all or nothing), changed → re-read, not-terminal
// and covered left for later, resumable, exit code 3 with counts, then 0 after draining; the allow-covered rule.
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { allowCoveredBackfill, BackfillService, COLUMNS, rowKeys, TenantKeyring, type BackfillOutcome, type BackfillRow, type BackfillSource, type EncryptedColumn } from '../src/index.ts';
import { MemoryDekStore, MemoryDekWrapper } from './envelope-fakes.ts';

const T = '00000000-0000-4000-8000-00000000bf01';
const sha = (b: Buffer) => createHash('sha256').update(b).digest();

interface Stored {
  key: string[];
  rowKey: string;
  sessionId: string | null;
  plain: Buffer | null;
  enc: Buffer | null;
  terminal: boolean;
  covered: boolean;
}

class MemorySource implements BackfillSource {
  rows = new Map<string, Stored[]>();
  audits: { table: string; column: string; rows: number; outcomes: Record<string, number> }[] = [];
  failAudit = false;
  /** Changes a row's plaintext right after the page was read (a concurrent writer). */
  mutateOnce: string | undefined;
  private readonly tenant = T;
  add(col: EncryptedColumn, n: number, opts: Partial<Stored> = {}) {
    const list = this.rows.get(`${col.table}.${col.column}`) ?? [];
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      list.push({ key: [id], rowKey: rowKeys.id(id), sessionId: col.scope === 'tenant' ? null : randomUUID(), plain: Buffer.from(`合成内容-${list.length}`), enc: null, terminal: true, covered: false, ...opts });
    }
    this.rows.set(`${col.table}.${col.column}`, list.toSorted((a, b) => a.key[0]!.localeCompare(b.key[0]!)));
  }
  of(col: EncryptedColumn) {
    return this.rows.get(`${col.table}.${col.column}`) ?? [];
  }
  private view(r: Stored): BackfillRow {
    return { key: r.key, rowKey: r.rowKey, sessionId: r.sessionId, plaintext: r.plain!, expected: sha(r.plain!) };
  }
  async tenants() {
    return [{ id: this.tenant, code: 'synth' }];
  }
  async page(_t: string, col: EncryptedColumn, after: string[] | undefined, limit: number) {
    const out = this.of(col)
      .filter((r) => r.plain !== null && r.enc === null && (after === undefined || r.key[0]! > after[0]!))
      .slice(0, limit)
      .map((r) => this.view(r));
    if (this.mutateOnce !== undefined) {
      const r = this.of(col).find((x) => x.key[0] === this.mutateOnce);
      if (r) r.plain = Buffer.from('并发改写（合成）');
      this.mutateOnce = undefined;
    }
    return out;
  }
  async reread(_t: string, col: EncryptedColumn, key: string[]) {
    const r = this.of(col).find((x) => x.key[0] === key[0]);
    return r && r.plain !== null && r.enc === null ? this.view(r) : undefined;
  }
  async apply(_t: string, col: EncryptedColumn, items: { row: BackfillRow; enc: Buffer }[], allowCovered: boolean): Promise<BackfillOutcome[]> {
    const writes: [Stored, Buffer][] = [];
    const outcomes = items.map(({ row, enc }): BackfillOutcome => {
      const r = this.of(col).find((x) => x.key[0] === row.key[0]);
      if (!r) return 'missing';
      if (r.plain === null || r.enc !== null) return 'already';
      if (!r.terminal) return 'not-terminal';
      if (r.covered && !allowCovered) return 'covered';
      if (!sha(r.plain).equals(row.expected)) return 'changed';
      writes.push([r, enc]);
      return 'done';
    });
    if (this.failAudit) throw new Error('synthetic audit failure');
    for (const [r, enc] of writes) [r.plain, r.enc] = [null, enc];
    const counts: Record<string, number> = {};
    for (const o of outcomes) counts[o] = (counts[o] ?? 0) + 1;
    this.audits.push({ table: col.table, column: col.column, rows: items.length, outcomes: counts });
    return outcomes;
  }
}

function setup() {
  const store = new MemoryDekStore();
  const wrapper = new MemoryDekWrapper('columns');
  const creator = new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: true, checkTenantStatus: true });
  const keyring = new TenantKeyring({ purpose: 'columns', store, wrapper, canCreate: false, checkTenantStatus: false });
  const source = new MemorySource();
  const logs: Record<string, unknown>[] = [];
  const service = new BackfillService({ source, keyring, log: (e) => logs.push(e), batch: 3 });
  return { store, wrapper, creator, keyring, source, logs, service };
}

describe('REQ-OPS-004 回填服务（规格 020 AC8）', () => {
  it('pages of at most the batch size, each sealed with the current version, audited per page; the ciphertext opens to the original', async () => {
    const s = setup();
    await s.creator.prepare(T, 1);
    s.source.add(COLUMNS.sessionTitle, 7);
    s.source.add(COLUMNS.grantReason, 2);
    const originals = s.source.of(COLUMNS.sessionTitle).map((r) => Buffer.from(r.plain!));
    const r = await s.service.run({ allowCovered: false });
    expect(r.exitCode).toBe(0);
    expect(s.source.audits.filter((a) => a.table === 'sessions').map((a) => a.rows)).toEqual([3, 3, 1]);
    const rows = s.source.of(COLUMNS.sessionTitle);
    expect(rows.every((x) => x.plain === null && x.enc !== null && x.enc.readUInt32BE(2) === 1)).toBe(true);
    for (const [i, x] of rows.entries()) expect(await s.keyring.open(T, COLUMNS.sessionTitle, x.rowKey, x.sessionId, x.enc!)).toEqual(originals[i]);
    expect(r.counts.find((c) => c.table === 'space_grants')!.outcomes).toEqual({ done: 2 });
    // Resumable: nothing left, a second run writes nothing.
    const again = await s.service.run({ allowCovered: false });
    expect(again.exitCode).toBe(0);
    expect(again.counts.every((c) => Object.keys(c.outcomes).length === 0)).toBe(true);
  });

  it('the self-check decrypts and compares before writing: a difference aborts the whole run (exit 1), nothing written', async () => {
    const s = setup();
    await s.creator.prepare(T, 1);
    s.source.add(COLUMNS.sessionTitle, 2);
    const open = s.keyring.open.bind(s.keyring);
    s.keyring.open = async (...a: Parameters<typeof open>) => Buffer.concat([await open(...a), Buffer.from('!')]);
    const r = await s.service.run({ allowCovered: false });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/^backfill.self-check-failed/);
    expect(s.source.of(COLUMNS.sessionTitle).every((x) => x.enc === null)).toBe(true);
    expect(s.logs.map((l) => l.event)).toContain('backfill.self-check-failed');
    expect(JSON.stringify(s.logs)).not.toContain('合成内容');
  });

  it('an audit failure rolls the page back (exit 1); no current version → the tenant is skipped (backfill.dek-unavailable)', async () => {
    const s = setup();
    await s.creator.prepare(T, 1);
    s.source.add(COLUMNS.sessionTitle, 2);
    s.source.failAudit = true;
    expect((await s.service.run({ allowCovered: false })).exitCode).toBe(1);
    expect(s.source.of(COLUMNS.sessionTitle).every((x) => x.plain !== null && x.enc === null)).toBe(true);
    // A tenant whose only version is retired: the backfill keyring cannot create (L13).
    const t = setup();
    await t.creator.prepare(T, 1);
    t.store.rowsOf(T)[0]!.retiredAt = new Date();
    t.source.add(COLUMNS.sessionTitle, 1);
    const r = await t.service.run({ allowCovered: false });
    expect(r.exitCode).toBe(1);
    expect(r.skippedTenants).toEqual([{ tenantId: T, code: 'synth', reason: 'backfill.dek-unavailable' }]);
  });

  it('changed rows are re-read and retried once; not-terminal and covered rows stay → exit 3 with per-table counts; drained → 0', async () => {
    const s = setup();
    await s.creator.prepare(T, 1);
    s.source.add(COLUMNS.sessionTitle, 2);
    s.source.add(COLUMNS.approvalTitle, 2, { terminal: false });
    s.source.add(COLUMNS.approvalQuestion, 1);
    s.source.add(COLUMNS.eventPayload, 2, { covered: true });
    s.source.mutateOnce = s.source.of(COLUMNS.sessionTitle)[0]!.key[0];
    const r = await s.service.run({ allowCovered: false });
    expect(r.counts.find((c) => c.table === 'sessions')!.outcomes).toEqual({ done: 2 });
    expect(r.exitCode).toBe(3);
    expect(r.pending).toEqual([{ tenantId: T, code: 'synth', table: 'approvals', rows: 2 }]);
    expect(r.covered).toEqual([{ tenantId: T, code: 'synth', table: 'session_events', rows: 2 }]);
    // Drain: the to-dos reach a terminal state; covered rows only with the acknowledged override.
    for (const x of s.source.of(COLUMNS.approvalTitle)) x.terminal = true;
    const r2 = await s.service.run({ allowCovered: false });
    expect(r2.exitCode).toBe(0);
    expect(r2.covered).toHaveLength(1);
    const r3 = await s.service.run({ allowCovered: true });
    expect(r3.counts.find((c) => c.table === 'session_events')!.outcomes).toEqual({ done: 2 });
  });

  it('--allow-covered needs NODE_ENV development / test, GULING_ALLOW_COVERED_BACKFILL=1 and a ticket (NODE_ENV unset = production)', () => {
    expect(allowCoveredBackfill({}, false, undefined)).toEqual({ ok: true, allow: false });
    expect(allowCoveredBackfill({ GULING_ALLOW_COVERED_BACKFILL: '1' }, true, 'OPS-1')).toMatchObject({ ok: false });
    expect(allowCoveredBackfill({ NODE_ENV: 'production', GULING_ALLOW_COVERED_BACKFILL: '1' }, true, 'OPS-1')).toMatchObject({ ok: false });
    expect(allowCoveredBackfill({ NODE_ENV: 'development' }, true, 'OPS-1')).toMatchObject({ ok: false });
    expect(allowCoveredBackfill({ NODE_ENV: 'development', GULING_ALLOW_COVERED_BACKFILL: '1' }, true, undefined)).toMatchObject({ ok: false });
    expect(allowCoveredBackfill({ NODE_ENV: 'test', GULING_ALLOW_COVERED_BACKFILL: '1' }, true, 'OPS-1')).toEqual({ ok: true, allow: true });
  });
});
