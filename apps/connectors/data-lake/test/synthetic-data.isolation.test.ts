// Spec 027 T007: the synthetic lake's data (needs `pnpm stack:up`): deterministic, disjoint datasets, synthetic identifier
// shapes only, enough people per cell for the aggregate templates, no dblink / postgres_fdw / file_fdw.
import { afterAll, describe, expect, it } from 'vitest';
import { owner, ownerQuery } from './lake-live.ts';

afterAll(async () => owner.end());

describe('NFR-PRIV-001 合成数据湖不含证件号与手机号模式', () => {
  it('names start with 测试, record numbers SYN + 8 digits, encounters SYE + 8 digits; no ID-card or mobile shapes anywhere', async () => {
    expect(await ownerQuery("select count(*)::integer n from std.patient where name not like '测试%' or patient_key !~ '^SYN[0-9]{8}$'")).toEqual([{ n: 0 }]);
    expect(await ownerQuery("select count(*)::integer n from std.encounter where encounter_key !~ '^SYE[0-9]{8}$'")).toEqual([{ n: 0 }]);
    const shapes = await ownerQuery<{ n: number }>("select count(*)::integer n from std.discharge_note where note ~ '[1-9][0-9]{16}[0-9Xx]' or note ~ '1[3-9][0-9]{9}'");
    expect(shapes).toEqual([{ n: 0 }]);
  });

  it('datasets are disjoint and about the designed size', async () => {
    const counts = await ownerQuery<{ dataset: string; n: number }>('select dataset, count(*)::integer n from std.patient group by 1 order by 1');
    expect(counts).toEqual([{ dataset: 'demo1', n: 2000 }, { dataset: 'demo2', n: 2000 }]);
    // The pseudonyms are the ranks 1..2000 of each dataset's permutation (no placeholder left behind).
    expect(await ownerQuery('select dataset, min(pid)::integer lo, max(pid)::integer hi, count(distinct pid)::integer n from std.patient group by 1 order by 1')).toEqual([{ dataset: 'demo1', lo: 1, hi: 2000, n: 2000 }, { dataset: 'demo2', lo: 1, hi: 2000, n: 2000 }]);
    expect(await ownerQuery('select count(*)::integer n from svc_demo1.encounters a join svc_demo2.encounters b on a.patient_key = b.patient_key')).toEqual([{ n: 0 }]);
  });

  it('the aggregate templates find cells of at least 10 people', async () => {
    const big = await ownerQuery<{ n: number }>("select max(n)::integer n from (select count(distinct pid) n from svc_demo1.deid_encounters group by ward, adm_month) s");
    expect(big[0]!.n).toBeGreaterThanOrEqual(10);
  });

  it('NFR-CMP-001 合成数据湖的假名不使用杂凑', async () => {
    // pid is a rank in a seeded permutation: a small integer, unique per dataset, unrelated to the record number.
    const r = await ownerQuery<{ min: number; max: number; distinct: number }>("select min(pid) min, max(pid) max, count(distinct pid)::integer distinct from std.patient where dataset = 'demo1'");
    expect(r[0]).toEqual({ min: 1, max: 2000, distinct: 2000 });
  });

  it('no dblink, postgres_fdw or file_fdw is installed', async () => {
    expect(await ownerQuery("select extname from pg_extension where extname in ('dblink', 'postgres_fdw', 'file_fdw')")).toEqual([]);
  });
});
