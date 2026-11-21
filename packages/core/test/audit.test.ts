import { describe, expect, it } from 'vitest';
import { auditHash, auditOrAlert, auditPayload, canonicalJson, verifyAuditChain, type AuditRow } from '../src/index.ts';

const T = '00000000-0000-4000-8000-000000000001';

function chain(n: number, algOf: (i: number) => string = () => 'sha256', typeOf: (i: number) => string = () => 'test.event'): AuditRow[] {
  const rows: AuditRow[] = [];
  let prev = '0'.repeat(64);
  for (let i = 1; i <= n; i++) {
    const base = { seq: i, atMicros: String(1794557538661759 + i), type: typeOf(i), actor: 'system', target: `t-${i}`, payload: auditPayload({ after: { n: i } }), alg: algOf(i), prevHash: prev };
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

  it('REQ-AUD-003 按行 alg 校验、alg-switch-missing 与 alg-downgrade', () => {
    const SM_ALGS = new Set(['sha256', 'sm3']);
    // SM3 known answer of the same input format (the database computes it with guling_sm3).
    const sm3row = { seq: 1, atMicros: '1794557538661759', type: 'test.event', actor: 'system', target: 't-1', payload: '{"after":{"n":1},"before":null}', alg: 'sm3', prevHash: '0'.repeat(64) };
    expect(auditHash(T, sm3row)).toMatch(/^[0-9a-f]{64}$/);
    expect(auditHash(T, sm3row)).not.toBe('ab94cb06feec15641aae92763dcd7804c1ddca7d63929e65c2c82fa013618ecf');
    // a fresh sm tenant: sm3 from the first row
    const fresh = chain(3, () => 'sm3');
    expect(verifyAuditChain(T, fresh, SM_ALGS)).toEqual({ ok: true, count: 3, head: fresh[2]!.hash });
    // intl does not accept sm3 rows at all
    expect(verifyAuditChain(T, fresh)).toEqual({ ok: false, seq: 1, reason: 'unknown-alg' });
    // switched: sha256 rows, then audit.alg-switched (the first sm3 row), then sm3
    const switched = chain(5, (i) => (i <= 2 ? 'sha256' : 'sm3'), (i) => (i === 3 ? 'audit.alg-switched' : 'test.event'));
    expect(verifyAuditChain(T, switched, SM_ALGS)).toMatchObject({ ok: true, count: 5 });
    // the first sm3 row after sha256 rows is not alg-switched
    const missing = chain(4, (i) => (i <= 2 ? 'sha256' : 'sm3'));
    expect(verifyAuditChain(T, missing, SM_ALGS)).toEqual({ ok: false, seq: 3, reason: 'alg-switch-missing' });
    // a sha256 row after an sm3 row
    const downgrade = chain(5, (i) => (i === 4 ? 'sha256' : i <= 2 ? 'sha256' : 'sm3'), (i) => (i === 3 ? 'audit.alg-switched' : 'test.event'));
    expect(verifyAuditChain(T, downgrade, SM_ALGS)).toEqual({ ok: false, seq: 4, reason: 'alg-downgrade' });
    // tampering a row's alg: the hash is recomputed with the named algorithm only, and fails
    const tampered = chain(2, () => 'sm3');
    tampered[1] = { ...tampered[1]!, alg: 'sha256' };
    expect(verifyAuditChain(T, tampered, SM_ALGS)).toEqual({ ok: false, seq: 2, reason: 'alg-downgrade' });
    const relabel = chain(2, () => 'sm3');
    relabel[0] = { ...relabel[0]!, alg: 'sha256' };
    expect(verifyAuditChain(T, relabel, SM_ALGS)).toEqual({ ok: false, seq: 1, reason: 'hash-mismatch' });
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
