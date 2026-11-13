import { describe, expect, it } from 'vitest';
import { auditHash, auditOrAlert, auditPayload, canonicalJson, verifyAuditChain, type AuditRow } from '../src/index.ts';

const T = '00000000-0000-4000-8000-000000000001';

function chain(n: number): AuditRow[] {
  const rows: AuditRow[] = [];
  let prev = '0'.repeat(64);
  for (let i = 1; i <= n; i++) {
    const base = { seq: i, atMicros: String(1794557538661759 + i), type: 'test.event', actor: 'system', target: `t-${i}`, payload: auditPayload({ after: { n: i } }), alg: 'sha256', prevHash: prev };
    const row = { ...base, hash: auditHash(T, base) };
    rows.push(row);
    prev = row.hash;
  }
  return rows;
}

describe('REQ-AUD-001 / NFR-SEC-005 审计链', () => {
  it('matches the known-answer vector of hash input v1 (spec 005 design)', () => {
    expect(
      auditHash(T, { seq: 1, atMicros: '1794557538661759', type: 'test.event', actor: 'system', target: 't-1', payload: '{"after":{"n":1},"before":null}', alg: 'sha256', prevHash: '0'.repeat(64) }),
    ).toBe('ab94cb06feec15641aae92763dcd7804c1ddca7d63929e65c2c82fa013618ecf');
  });

  it('payloads are canonical: sorted keys, no undefined, no newlines', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
    expect(auditPayload({ before: { x: 'a\nb' }, after: undefined })).toBe('{"before":{"x":"a\\nb"}}');
  });

  it('accepts an intact chain and reports its head', () => {
    const rows = chain(4);
    expect(verifyAuditChain(T, rows)).toEqual({ ok: true, count: 4, head: rows[3]!.hash });
    expect(verifyAuditChain(T, [])).toEqual({ ok: true, count: 0, head: '0'.repeat(64) });
  });

  it('locates a modified row, a deleted first or middle row, an inserted row and an unknown algorithm', () => {
    const modified = chain(4);
    modified[2] = { ...modified[2]!, target: 'changed' };
    expect(verifyAuditChain(T, modified)).toEqual({ ok: false, seq: 3, reason: 'hash-mismatch' });

    expect(verifyAuditChain(T, chain(4).slice(1))).toEqual({ ok: false, seq: 1, reason: 'gap' });
    const middle = chain(4);
    middle.splice(1, 1);
    expect(verifyAuditChain(T, middle)).toEqual({ ok: false, seq: 2, reason: 'gap' });

    const rows = chain(3);
    const forgedBase = { seq: 2, atMicros: '1', type: 'test.forged', actor: 'system', target: 'x', payload: '{}', alg: 'sha256', prevHash: rows[0]!.hash };
    const inserted = [rows[0]!, { ...forgedBase, hash: auditHash(T, forgedBase) }, ...rows.slice(1).map((r) => ({ ...r, seq: r.seq + 1 }))];
    expect(verifyAuditChain(T, inserted)).toEqual({ ok: false, seq: 3, reason: 'prev-mismatch' });

    const alg = chain(2);
    alg[1] = { ...alg[1]!, alg: 'md5' };
    expect(verifyAuditChain(T, alg)).toEqual({ ok: false, seq: 2, reason: 'unknown-alg' });
    // The algorithm is part of the hash input: relabelling it is a hash mismatch, not a silent change.
    const relabelled = chain(2);
    expect(auditHash(T, { ...relabelled[1]!, alg: 'sm3' })).not.toBe(relabelled[1]!.hash);
  });

  it('auditOrAlert logs instead of throwing, including synchronous throws', async () => {
    const logs: Record<string, unknown>[] = [];
    await auditOrAlert({ record: () => { throw new Error('sync'); } }, { type: 'x.y', tenantId: T, actor: 'system', target: 't' }, (e) => void logs.push(e));
    await auditOrAlert({ record: async () => { throw new Error('async'); } }, { type: 'x.y', tenantId: T, actor: 'system', target: 't' }, (e) => void logs.push(e));
    expect(logs.map((l) => [l.level, l.event])).toEqual([
      ['alert', 'audit.write-failed'],
      ['alert', 'audit.write-failed'],
    ]);
  });
});
