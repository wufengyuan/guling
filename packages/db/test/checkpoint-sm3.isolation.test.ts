// Spec 021 AC5 / AC7 (NFR-SEC-005): checkpoint hash_alg, the v 3 combination, the sm suite refusing v ≤ 2 / sha256,
// the coverage rule (audit.alg equals every covered row's alg; with no new rows, the head row's), acknowledgements.
import { afterAll, describe, expect, it } from 'vitest';
import { audit, insertCheckpoint, suiteDb, type SuiteDb } from './crypto-fixtures.ts';

const opened: SuiteDb[] = [];
const open = async (o: Parameters<typeof suiteDb>[0]) => {
  const d = await suiteDb(o);
  opened.push(d);
  return d;
};
afterAll(async () => {
  await Promise.all(opened.map((d) => d.drop()));
});

describe('NFR-SEC-005 hash_alg 触发器、sm 下拒绝 v2 与 sha256、覆盖 sm3 行的 v2 检查点被拒', () => {
  it('intl: v 2 sha256 accepted; v 3 refused under intl rows (coverage); a v 2 body with sm3 hash_alg is refused', async () => {
    const d = await open({ init: 'intl' });
    const t = await d.tenant();
    await audit(d, t);
    await expect(insertCheckpoint(d, t, { v: 2, auditAlg: 'sha256', hashAlg: 'sm3' })).rejects.toThrow(/v ≤ 2 requires sha256/);
    await expect(insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3' })).rejects.toThrow(/does not match a covered row/);
    await insertCheckpoint(d, t, { v: 2, auditAlg: 'sha256' });
  });

  it('sm: v 2 and sha256 refused; v 3 must be sm3 / SM2 throughout; v 3 over sm3 rows accepted with an SM3 root', async () => {
    const d = await open({ init: 'sm' });
    const t = await d.tenant();
    await audit(d, t);
    await expect(insertCheckpoint(d, t, { v: 2, auditAlg: 'sha256' })).rejects.toThrow(/covered row|only v 3/);
    await expect(insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3', sigAlg: 'Ed25519' })).rejects.toThrow(/v 3 requires/);
    await expect(insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3', hashAlg: 'sha256' })).rejects.toThrow(/v 3 requires/);
    await insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3' });
    // No new rows since: the head row's alg (sm3) still holds.
    await insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3' });
    const [r] = await d.q<{ hash_alg: string; ok: boolean }>("select hash_alg, hash = encode(guling_sm3(convert_to(body, 'UTF8')), 'hex') as ok from audit_checkpoints where tenant_id = $1 and seq = 1", [t]);
    expect(r).toEqual({ hash_alg: 'sm3', ok: true });
  });

  it('across the switch: the last v 2 must cover all sha256 rows; a v 2 over sm3 rows and a v 3 over sha256 rows are refused', async () => {
    const d = await open({ before: 1 });
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    await audit(d, t);
    await audit(d, t);
    await insertCheckpoint(d, t, { v: 2, auditAlg: 'sha256', auditSeq: 1 });
    await d.q("update platform_crypto_suite set suite = 'sm'");
    await audit(d, t, 'audit.alg-switched');
    // Row 2 (sha256) is not covered yet: a v 3 checkpoint over rows 2..3 mixes algorithms.
    await expect(insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3' })).rejects.toThrow(/does not match a covered row/);
    // A forged v 2 (Ed25519) over the sm3 row: refused by the suite and the coverage rule.
    await expect(insertCheckpoint(d, t, { v: 2, auditAlg: 'sha256' })).rejects.toThrow(/covered row|only v 3/);
  });

  it('acknowledgements: hash by hash_alg; sm refuses sha256', async () => {
    const d = await open({ init: 'sm' });
    const t = await d.tenant();
    await audit(d, t);
    await insertCheckpoint(d, t, { v: 3, auditAlg: 'sm3' });
    const ack = (alg: string) =>
      d.q(
        "insert into audit_break_acks (tenant_id, id, seq, kind, code, ticket, body, hash, hash_alg, dek_purpose, dek_version) values ($1, gen_random_uuid(), 0, 'dek', 'x-code', 'T-1', 'b', encode(guling_digest($2, 'b'::bytea), 'hex'), $2, 'columns', 1)",
        [t, alg],
      );
    await expect(ack('sha256')).rejects.toThrow(/only sm3 acknowledgements/);
    await ack('sm3');
  });
});
