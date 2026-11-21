// Spec 021 AC1 (NFR-CMP-001, NFR-SEC-003): the platform crypto record. Migration 0032 inserts intl only when tenants
// exist; crypto_suite_init on new volumes; only intl → sm; no delete / truncate; a missing record refuses every path.
import { afterAll, describe, expect, it } from 'vitest';
import { suiteDb, type SuiteDb } from './crypto-fixtures.ts';

const opened: SuiteDb[] = [];
const open = async (o: Parameters<typeof suiteDb>[0]) => {
  const d = await suiteDb(o);
  opened.push(d);
  return d;
};
afterAll(async () => {
  await Promise.all(opened.map((d) => d.drop()));
});

describe('NFR-CMP-001 平台记录：有租户时迁移插入 intl、已有租户时不能初始化为 sm、只能 intl → sm、删除与截断被拒、记录缺失时各触发器与租户插入拒绝', () => {
  it('a volume with tenants: 0032 inserts intl, finalized; init(intl) is a no-op, init(sm) is refused', async () => {
    const d = await open({ before: 1 });
    const [row] = await d.q<{ suite: string; finalized: boolean; switched_at: Date | null }>('select suite, finalized_at is not null as finalized, switched_at from platform_crypto_suite');
    expect(row).toEqual({ suite: 'intl', finalized: true, switched_at: null });
    expect((await d.q<{ r: string }>("select crypto_suite_init('intl') as r"))[0]!.r).toBe('unchanged');
    await expect(d.q("select crypto_suite_init('sm')")).rejects.toThrow(/platform suite is intl/);
  });

  it('a new volume: no record and no tenant can be created; init(sm) writes sm finalized; init(intl) after it raises; unknown values raise', async () => {
    const d = await open({});
    expect(await d.q('select * from platform_crypto_suite')).toEqual([]);
    await expect(d.tenant()).rejects.toThrow(/platform_crypto_suite is missing/);
    await expect(d.q("select crypto_suite_init('aes')")).rejects.toThrow(/unknown suite/);
    expect((await d.q<{ r: string }>("select crypto_suite_init('sm') as r"))[0]!.r).toBe('initialised');
    expect((await d.q<{ suite: string; f: boolean }>('select suite, finalized_at is not null as f from platform_crypto_suite'))[0]).toEqual({ suite: 'sm', f: true });
    await expect(d.q("select crypto_suite_init('intl')")).rejects.toThrow(/platform suite is sm/);
    await d.tenant();
  });

  it('init(sm) is refused once a tenant exists (record removed by the owner with the guard disabled)', async () => {
    const d = await open({ before: 1 });
    await d.q('alter table platform_crypto_suite disable trigger platform_crypto_suite_guard');
    await d.q('delete from platform_crypto_suite');
    await d.q('alter table platform_crypto_suite enable trigger platform_crypto_suite_guard');
    await expect(d.q("select crypto_suite_init('sm')")).rejects.toThrow(/tenants exist/);
  });

  it('only intl → sm: sm → intl, delete, truncate and immutable columns are refused; finalized_at is written once', async () => {
    const d = await open({ before: 1 });
    await expect(d.q("update platform_crypto_suite set installed_at = now() - interval '1 day'")).rejects.toThrow(/immutable/);
    await expect(d.q('update platform_crypto_suite set switched_at = now()')).rejects.toThrow(/only by the switch/);
    await expect(d.q('delete from platform_crypto_suite')).rejects.toThrow(/DELETE is not allowed/);
    await expect(d.q('truncate platform_crypto_suite')).rejects.toThrow(/TRUNCATE is not allowed/);
    await d.q("update platform_crypto_suite set suite = 'sm'");
    const [r] = await d.q<{ switched: boolean; finalized: boolean }>('select switched_at is not null as switched, finalized_at is not null as finalized from platform_crypto_suite');
    expect(r).toEqual({ switched: true, finalized: false });
    await expect(d.q("update platform_crypto_suite set suite = 'intl'")).rejects.toThrow(/only intl -> sm/);
    expect((await d.q<{ ok: boolean }>('select crypto_suite_finalize() as ok'))[0]!.ok).toBe(true);
    expect((await d.q<{ ok: boolean }>('select crypto_suite_finalize() as ok'))[0]!.ok).toBe(false);
    await expect(d.q('update platform_crypto_suite set finalized_at = now()')).rejects.toThrow(/written once/);
  });

  it('a missing record refuses the audit trigger, dek_insert, handle_scheme_pin, checkpoints, acknowledgements and tenant inserts', async () => {
    const d = await open({ before: 1 });
    const id = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    await d.q('alter table platform_crypto_suite disable trigger platform_crypto_suite_guard');
    await d.q('delete from platform_crypto_suite');
    const missing = /platform_crypto_suite is missing/;
    await expect(d.q("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'member.updated', 'system', 'x', '{}')", [id])).rejects.toThrow(missing);
    await expect(d.tenant()).rejects.toThrow(missing);
    const app = d.as('guling_app');
    await expect(app.withTenant(id, (tx) => tx.query("select dek_insert('columns', 1, 1::smallint, 'vault:v1:AAAA', 1, decode(repeat('ab', 32), 'hex'))"))).rejects.toThrow(missing);
    const dp = d.as('guling_dataplane');
    await expect(dp.withTenant(id, (tx) => tx.query('select handle_scheme_pin()'))).rejects.toThrow(missing);
    const body = JSON.stringify({ audit: { alg: 'sha256', head: '0'.repeat(64), seq: 0 }, sig: { alg: 'Ed25519', kid: '0'.repeat(16) }, v: 2 });
    await expect(
      d.q(
        `insert into audit_checkpoints (tenant_id, seq, cutoff, status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, prev_hash, body, hash, kid, signature)
         values ($1, 1, now() - interval '1 minute', 'ok', 0, repeat('0', 64), repeat('0', 64), 0, 0, 0, repeat('0', 64), $2, encode(sha256(convert_to($2, 'UTF8')), 'hex'), repeat('0', 16), repeat('A', 86))`,
        [id, body],
      ),
    ).rejects.toThrow(missing);
    await expect(d.q("insert into audit_break_acks (tenant_id, id, seq, kind, code, ticket, body, hash, checkpoint_seq) values ($1, gen_random_uuid(), 0, 'archive', 'x-code', 'T-1', 'b', encode(sha256('b'), 'hex'), 1)", [id])).rejects.toThrow(missing);
  });
});
