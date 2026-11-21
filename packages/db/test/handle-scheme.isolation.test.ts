// Spec 021 AC10 (REQ-OPS-004): the handle scheme is fixed per tenant at first use by the database from the platform suite,
// never changes, only the data plane pins it, and every mapping row carries the tenant's scheme.
import { afterAll, describe, expect, it } from 'vitest';
import { suiteDb, type SuiteDb } from './crypto-fixtures.ts';
import { scratchDb } from './scratch-db.ts';

const opened: SuiteDb[] = [];
const open = async (o: Parameters<typeof suiteDb>[0]) => {
  const d = await suiteDb(o);
  opened.push(d);
  return d;
};
afterAll(async () => {
  await Promise.all(opened.map((d) => d.drop()));
});

const insertHandle = (d: SuiteDb, t: string, scheme: number) =>
  d.as('guling_dataplane').withTenant(t, (tx) => tx.query("insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc) values ($1, 'h_aaaaaaaaaaaaaaaaaaaa', 'synth:patient', $2, $3)", [t, scheme, Buffer.alloc(60, 1)]));

describe('REQ-OPS-004 首次使用时固定、不可改、server 不能调用', () => {
  it('intl pins 1, sm pins 2; repeated calls return the pinned value; the scheme cannot change', async () => {
    for (const [suite, expected] of [['intl', 1], ['sm', 2]] as const) {
      const d = await open({ init: suite });
      const t = await d.tenant();
      const dp = d.as('guling_dataplane');
      const pin = () => dp.withTenant(t, (tx) => tx.query<{ s: number }>('select handle_scheme_pin() as s')).then((r) => r.rows[0]!.s);
      expect(await pin()).toBe(expected);
      expect(await pin()).toBe(expected);
      await expect(d.q('update tenants set handle_scheme = $2 where id = $1', [t, 3 - expected])).rejects.toThrow(/fixed once set/);
    }
  });

  it('the server cannot pin; a mapping row must carry the tenant\'s scheme (unpinned tenants have none)', async () => {
    const d = await open({ init: 'sm' });
    const t = await d.tenant();
    await expect(d.as('guling_app').withTenant(t, (tx) => tx.query('select handle_scheme_pin()'))).rejects.toThrow(/permission denied/);
    await expect(insertHandle(d, t, 2)).rejects.toThrow(/scheme must equal/);
    await d.as('guling_dataplane').withTenant(t, (tx) => tx.query('select handle_scheme_pin()'));
    await expect(insertHandle(d, t, 1)).rejects.toThrow(/scheme must equal/);
    await insertHandle(d, t, 2);
  });

  it('tenants with mappings before 0032 are pinned to scheme 1 by the migration', async () => {
    const d = await open({ before: 1 });
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    expect((await d.q<{ s: number | null }>('select handle_scheme as s from tenants where id = $1', [t]))[0]!.s).toBe(null);
    // A mapping inserted at 0031 (before the scheme column), then 0032.
    const s = await scratchDb('0031');
    try {
      const id = (await s.owner.withOwner((tx) => tx.query<{ id: string }>("insert into tenants (code, name) values ('hs-old', 'hs-old') returning id"))).rows[0]!.id;
      await s.owner.withOwner((tx) => tx.query("insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc) values ($1, 'h_bbbbbbbbbbbbbbbbbbbb', 'synth:patient', 1, $2)", [id, Buffer.alloc(60, 1)]));
      await s.migrateTo();
      expect((await s.owner.withOwner((tx) => tx.query<{ s: number }>('select handle_scheme as s from tenants where id = $1', [id]))).rows[0]!.s).toBe(1);
    } finally {
      await s.drop();
    }
  });
});
