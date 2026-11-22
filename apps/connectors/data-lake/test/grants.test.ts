// Spec 027 AC4: the grant self-check — every problem code; sources start disabled and follow the checks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LakeSource } from '../src/bindings.ts';
import { checkCatalog, expectedGrants } from '../src/catalog.ts';
import type { GrantFacts, LakeDriver, Role } from '../src/driver.ts';
import { grantProblems, SourceMonitor } from '../src/grants.ts';

const catalog = checkCatalog(JSON.parse(readFileSync(new URL('../catalog/synthetic.json', import.meta.url), 'utf8')));
const source: LakeSource = { name: 'synthetic-demo1', synthetic: true, host: 'h', port: 5432, database: 'lake_demo1', schema: 'svc_demo1', tls: null, roles: { L1: 'r1', L2: 'r2', L3: 'r3' } };

function clean(role: Role): GrantFacts {
  const columns = Object.entries(catalog.views).flatMap(([view, v]) => Object.keys(v.columns).map((column) => ({ view, column, select: expectedGrants(v)[role].includes(column) })));
  return { superuser: false, bypassRls: false, memberships: 0, dbCreate: false, dbTemp: false, writableViews: [], schemaCreate: false, otherSchemas: [], extensions: [], columns };
}

describe('NFR-SEC-003 授权自检发现成员关系、TEMP、扩展与列级越权即停用', () => {
  it('a consistent role has no problem', () => {
    for (const r of ['L1', 'L2', 'L3'] as const) expect(grantProblems(catalog, r, clean(r))).toEqual([]);
  });

  it.each([
    ['superuser', (f: GrantFacts) => (f.superuser = true)],
    ['superuser', (f: GrantFacts) => (f.bypassRls = true)],
    ['membership', (f: GrantFacts) => (f.memberships = 1)],
    ['database', (f: GrantFacts) => (f.dbTemp = true)],
    ['database', (f: GrantFacts) => (f.dbCreate = true)],
    ['write', (f: GrantFacts) => f.writableViews.push('encounters')],
    ['write', (f: GrantFacts) => (f.schemaCreate = true)],
    ['schema-usage', (f: GrantFacts) => f.otherSchemas.push('std')],
    ['extension', (f: GrantFacts) => f.extensions.push('dblink')],
    ['column-over', (f: GrantFacts) => (f.columns.find((c) => c.view === 'encounters' && c.column === 'name')!.select = true)],
    ['column-under', (f: GrantFacts) => (f.columns.find((c) => c.view === 'deid_encounters' && c.column === 'ward')!.select = false)],
    ['missing-column', (f: GrantFacts) => (f.columns = f.columns.filter((c) => c.column !== 'dx_code'))],
    ['column-over', (f: GrantFacts) => f.columns.push({ view: 'encounters', column: 'phone', select: true })],
  ])('%s', (problem, mutate) => {
    const f = clean('L1');
    mutate(f);
    expect(grantProblems(catalog, 'L1', f)).toContain(problem);
  });

  it('NFR-SEC-003 数据源在首次自检通过前不可用；不一致即停用，一致后恢复', async () => {
    let broken: Role | undefined;
    let unreachable = false;
    const driver: LakeDriver = {
      query: async () => [],
      grantFacts: async (_s, role) => {
        if (unreachable) throw Object.assign(new Error('x'), { reason: 'session-settings' });
        const f = clean(role);
        if (role === broken) f.memberships = 1;
        return f;
      },
    };
    const logs: Record<string, unknown>[] = [];
    const m = new SourceMonitor({ catalog, driver, sources: [source], log: (e) => void logs.push(e) });
    expect(m.isEnabled(source.name)).toBe(false);
    expect(await m.check(source)).toEqual([]);
    expect(m.isEnabled(source.name)).toBe(true);
    broken = 'L3';
    expect(await m.check(source)).toEqual(['membership']);
    expect(m.isEnabled(source.name)).toBe(false);
    expect(logs.at(-1)).toEqual({ level: 'alert', event: 'lake.source-check-failed', source: source.name, problems: ['membership'] });
    broken = undefined;
    await m.check(source);
    expect(m.isEnabled(source.name)).toBe(true);
    unreachable = true;
    expect(await m.check(source)).toEqual(['session-settings']);
    expect(m.isEnabled(source.name)).toBe(false);
  });

  it('an unconfigured L3 role is not checked', async () => {
    const seen: Role[] = [];
    const driver: LakeDriver = { query: async () => [], grantFacts: async (_s, role) => (seen.push(role), clean(role)) };
    await new SourceMonitor({ catalog, driver, sources: [] }).check({ ...source, roles: { L1: 'r1', L2: 'r2' } });
    expect(seen).toEqual(['L1', 'L2']);
  });
});
