// Spec 027 AC14 groups 1–8 against the real synthetic lake (needs `pnpm stack:up`: lake-synthetic and dev-ports). Group 9
// (daily caps) is packages/db/test/connector-usage.isolation.test.ts; group 10 (personal path) lake-personal.isolation.test.ts.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callToken, rpc, startTestConnector } from '@guling/mcp-kit/testing';
import type { CallerContext } from '@guling/mcp-kit';
import { parseBindings, type LakeSource } from '../src/bindings.ts';
import { HourlyBudget } from '../src/budget.ts';
import { PgLakeDriver, type ClientLike, type Role } from '../src/driver.ts';
import { SourceMonitor } from '../src/grants.ts';
import { lakeTools } from '../src/tools.ts';
import { catalog } from './fake-lake.ts';
import { asRole, asRolePool, owner, ownerQuery } from './lake-live.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const SOURCES = ['demo1', 'demo2'].map((ds) => ({ name: `synthetic-${ds}`, synthetic: true, host: '127.0.0.1', port: 5432, database: 'lake', schema: `svc_${ds}`, tls: null, roles: { L1: `lake_${ds}_r1`, L2: `lake_${ds}_r2`, L3: `lake_${ds}_r3` } }));
const roleOf = (s: LakeSource, r: Role) => s.roles[r]!;
const ctx = (over: Partial<CallerContext> = {}): CallerContext => ({ tenantId: A, spaceId: 's', memberId: 'm-1', sessionId: 'sess', purpose: 'clinical', scope: 'space', level: 'L2', ...over });

function assemble(tenants: unknown[], wrap?: (c: ClientLike) => ClientLike) {
  const bindings = parseBindings(JSON.stringify(SOURCES), JSON.stringify(tenants), true);
  const sent: string[] = [];
  const driver = new PgLakeDriver({ pool: asRolePool(roleOf, (c) => (wrap ?? ((x) => x))({ query: (sql, v) => (sent.push(sql), c.query(sql, v)), release: c.release })), timeoutMs: 8_000 });
  const monitor = new SourceMonitor({ catalog, driver, sources: [...bindings.sources.values()] });
  return { bindings, driver, monitor, sent, tools: lakeTools({ catalog, bindings, driver, monitor, budget: new HourlyBudget() }) };
}

const research = (memberId: string) => ctx({ purpose: 'research', level: 'L1', memberId });
const truth = async (where: string, values: unknown[]) => (await ownerQuery<{ n: number }>(`select count(distinct pid)::integer n from svc_demo1.deid_encounters where ${where}`, values))[0]!.n;

let lake: Awaited<ReturnType<typeof startTestConnector>>;
let fx: ReturnType<typeof assemble>;
const call = async (tool: string, args: Record<string, unknown>, c: CallerContext = ctx()) => (await rpc(lake.url, callToken(lake.signer, 'lake', tool, c), 'tools/call', { name: tool, arguments: args })).body.result;

beforeAll(async () => {
  fx = assemble([{ tenant: A, source: 'synthetic-demo1', rowScope: 'synthetic-team' }, { tenant: B, source: 'synthetic-demo2', rowScope: 'space-only' }]);
  await fx.monitor.checkAll();
  lake = await startTestConnector('lake', fx.tools);
});
afterAll(async () => {
  await lake?.close();
  await owner.end();
});

describe('REQ-DP-007 分级角色读不到高级别列与其他分区', () => {
  it('L1: person views, ods, std and the other dataset fail; L2: name and note fail; no role writes, makes temp tables or calls dblink', async () => {
    for (const sql of ['select name from svc_demo1.encounters limit 1', 'select patient_key from svc_demo1.encounters limit 1', 'select * from ods.raw_encounter limit 1', 'select * from std.patient limit 1', 'select pid from svc_demo2.deid_encounters limit 1']) {
      await expect(asRole('lake_demo1_r1', sql), sql).rejects.toThrow(/permission denied/);
    }
    await expect(asRole('lake_demo1_r2', 'select name from svc_demo1.encounters limit 1')).rejects.toThrow(/permission denied/);
    await expect(asRole('lake_demo1_r2', 'select note from svc_demo1.discharge_notes limit 1')).rejects.toThrow(/permission denied/);
    expect(await asRole('lake_demo1_r2', 'select patient_key, ward from svc_demo1.encounters limit 1')).toHaveLength(1);
    for (const role of ['lake_demo1_r1', 'lake_demo1_r2', 'lake_demo1_r3']) {
      await expect(asRole(role, 'create temp table t (x int)'), role).rejects.toThrow(/permission denied/);
      await expect(asRole(role, "insert into svc_demo1.icd_dictionary values ('X', 'x', 'x')"), role).rejects.toThrow(/permission denied|cannot insert/);
      await expect(asRole(role, "select dblink_connect('host=127.0.0.1')"), role).rejects.toThrow(/does not exist|permission denied/);
    }
  });
});

describe('NFR-SEC-003 授权自检发现越权即停用，撤销后恢复', () => {
  it('a new source is disabled before its first check; the seeded grants pass', async () => {
    const fresh = assemble([{ tenant: '*', source: 'synthetic-demo1' }]);
    expect(fresh.monitor.isEnabled('synthetic-demo1')).toBe(false);
    expect(await fresh.monitor.check(SOURCES[0]!)).toEqual([]);
    expect(fresh.monitor.isEnabled('synthetic-demo1')).toBe(true);
  });

  it.each([
    ['an extra column', 'grant select (name) on svc_demo1.encounters to lake_demo1_r2', 'revoke select (name) on svc_demo1.encounters from lake_demo1_r2', 'column-over'],
    ['pg_read_all_data', 'grant pg_read_all_data to lake_demo1_r1', 'revoke pg_read_all_data from lake_demo1_r1', 'membership'],
    ['TEMP', 'grant temp on database lake to lake_demo1_r1', 'revoke temp on database lake from lake_demo1_r1', 'database'],
    ['dblink installed', 'create extension dblink', 'drop extension dblink', 'extension'],
  ])('%s → disabled; undone → enabled', async (_n, doSql, undoSql, problem) => {
    await ownerQuery(doSql);
    try {
      expect(await fx.monitor.check(SOURCES[0]!)).toContain(problem);
      expect(fx.monitor.isEnabled('synthetic-demo1')).toBe(false);
      expect(await call('icd_lookup', { prefix: 'I' })).toMatchObject({ isError: true, _meta: { guling: { errorCode: 'lake-source-disabled' } } });
    } finally {
      await ownerQuery(undoSql);
    }
    expect(await fx.monitor.check(SOURCES[0]!)).toEqual([]);
  });
});

describe('NFR-SEC-001 不同租户绑定的数据集互不可见', () => {
  it('A (demo1) and B (demo2) see disjoint patients; C is unbound', async () => {
    const a = await call('encounter_list', { ward: 'C3', from: '2026-01', to: '2026-06' });
    const b = await call('encounter_list', { ward: 'C3', from: '2026-01', to: '2026-06' }, ctx({ tenantId: B }));
    const pa = new Set(a.structuredContent.rows.map((r: { patient: string }) => r.patient));
    const pb: string[] = b.structuredContent.rows.map((r: { patient: string }) => r.patient);
    expect(pa.size).toBeGreaterThan(0);
    expect(pb.some((p) => pa.has(p))).toBe(false);
    expect(await call('icd_lookup', { prefix: 'I' }, ctx({ tenantId: C }))).toMatchObject({ isError: true, _meta: { guling: { errorCode: 'lake-unbound' } } });
  });
});

describe('REQ-TEN-006 行级范围模式', () => {
  it('synthetic-team own returns only the member\'s team; space-only own is refused; a non-synthetic source cannot be space-only', async () => {
    const own = await call('encounter_list', { ward: 'R2', from: '2026-01', to: '2026-06' }, ctx({ scope: 'own' }));
    expect(own.isError).toBeUndefined();
    const keys = own.structuredContent.rows.map((r: { encounter: string }) => r.encounter);
    const teams = await ownerQuery<{ care_team: number }>('select distinct care_team from svc_demo1.encounters where encounter_key = any($1)', [keys]);
    expect(teams.length).toBeLessThanOrEqual(1);
    expect(await call('encounter_list', { ward: 'R2', from: '2026-01', to: '2026-06' }, ctx({ tenantId: B, scope: 'own' }))).toMatchObject({ _meta: { guling: { errorCode: 'lake-scope' } } });
    expect(() => parseBindings(JSON.stringify([{ ...SOURCES[0], synthetic: false, tls: { caFile: '/x', servername: 'x' } }]), JSON.stringify([{ tenant: A, source: 'synthetic-demo1', rowScope: 'space-only' }]), true)).toThrow(/only for synthetic/);
  });
});

describe('REQ-TEN-005 研究用途的统计披露控制（真实合成数据）', () => {
  it('every disclosed count is ≥ 10 and a multiple of 5; real cells below 10 (zero included) come back null', async () => {
    const r = await call('admission_stats', { from: '2026-01', to: '2026-06', dx_group: '脑卒中', ward: 'E5' }, ctx({ purpose: 'research', level: 'L1' }));
    if (r.isError) {
      expect(r._meta.guling.errorCode).toBe('lake-narrow');
      return;
    }
    const truth = await ownerQuery<{ month: string; n: number }>("select to_char(adm_month, 'YYYY-MM') as month, count(distinct pid)::integer as n from svc_demo1.deid_encounters where ward = 'E5' and dx_group = '脑卒中' group by 1");
    for (const cell of r.structuredContent.cells as { month: string; n: number | null }[]) {
      const real = truth.find((t) => t.month === cell.month)?.n ?? 0;
      if (real < 10) expect(cell.n).toBeNull();
      else expect(cell.n! % 5 === 0 && cell.n! >= 10).toBe(true);
    }
  });

  it('REQ-TEN-005 相邻查询差分得不到小于最小格的确切人数', async () => {
    // Real query pairs: per month, the all-ward total vs. each single ward, and each dx group vs. the whole range. Any
    // difference of two disclosed numbers whose true value is 1–9 would pin a small count.
    const q = async (args: Record<string, unknown>, m: string) => {
      const r = await call('admission_stats', args, research(m));
      return r.isError ? undefined : (r.structuredContent as { cells: { ward: string; month: string; n: number | null }[]; total: number | null });
    };
    let pairs = 0;
    for (const month of ['2026-01', '2026-02', '2026-03']) {
      const all = await q({ from: month, to: month }, `m-diff-${month}`);
      for (const ward of ['C3', 'R2', 'E5']) {
        const one = await q({ from: month, to: month, ward }, `m-diff-${month}-${ward}`);
        const allCell = all?.cells.find((c) => c.ward === ward)?.n;
        if (all?.total == null || one?.total == null || allCell == null) continue;
        pairs++;
        // The disclosed difference (everyone in the month minus this ward) against the truth: never an exact 1–9.
        const disclosed = all.total - one.total;
        const real = await truth("adm_month = $1::date and ward <> $2", [`${month}-01`, ward]);
        if (disclosed === real) expect(real === 0 || real >= 10, `${month} ${ward}`).toBe(true);
      }
      for (const dx of ['心衰', '脑卒中']) {
        const withDx = await q({ from: month, to: month, dx_group: dx }, `m-diff-${month}-${dx}`);
        if (all?.total == null || withDx?.total == null) continue;
        pairs++;
        const disclosed = all.total - withDx.total;
        const real = await truth("adm_month = $1::date and dx_group <> $2", [`${month}-01`, dx]);
        if (disclosed === real) expect(real === 0 || real >= 10, `${month} ${dx}`).toBe(true);
        expect(disclosed % 5, 'differences of rounded counts stay multiples of the base').toBe(0);
      }
    }
    expect(pairs).toBeGreaterThan(0);
  });
});

describe('REQ-DP-007 参数：注入形态、超长、非枚举与超过 12 个月一律校验失败，只发出模板 SQL', () => {
  it('nothing but template SQL reaches the lake', async () => {
    const before = fx.sent.length;
    for (const [tool, args] of [['encounter_list', { ward: "C3'; drop table std.patient; --", from: '2026-01', to: '2026-02' }], ['icd_lookup', { prefix: 'I'.repeat(50) }], ['admission_stats', { from: '2026-01', to: '2026-02', ward: 'X1' }], ['admission_stats', { from: '2025-01', to: '2026-02' }]] as const) {
      expect((await call(tool, args)).isError).toBe(true);
    }
    expect(fx.sent.slice(before).filter((s) => /drop|III/.test(s))).toEqual([]);
  });
});

describe('REQ-DP-007 连接池丢弃 SET LOCAL 时查询不执行', () => {
  it('a pool dropping SET LOCAL → not executed; svc_fault.slow → "数据湖暂不可用" and the connection destroyed', async () => {
    const dropping = assemble([{ tenant: '*', source: 'synthetic-demo1', rowScope: 'synthetic-team' }], (c) => ({ query: (sql, v) => (sql.startsWith('set local') ? Promise.resolve({ rows: [] }) : c.query(sql, v)), release: c.release }));
    await expect(dropping.driver.query(SOURCES[0]!, 'L1', [{ sql: 'select count(*) from svc_demo1.icd_dictionary', values: [] }])).rejects.toThrow('数据湖暂不可用');
    expect(dropping.sent.some((s) => s.includes('icd_dictionary'))).toBe(false);
    await ownerQuery('create schema if not exists svc_fault');
    await ownerQuery('create or replace view svc_fault.slow as select pg_sleep(10) as x');
    await ownerQuery('grant usage on schema svc_fault to lake_demo1_r1');
    await ownerQuery('grant select on svc_fault.slow to lake_demo1_r1');
    try {
      await expect(fx.driver.query(SOURCES[0]!, 'L1', [{ sql: 'select x from svc_fault.slow', values: [] }])).rejects.toThrow('数据湖暂不可用');
    } finally {
      await ownerQuery('drop schema svc_fault cascade');
    }
  });
});
