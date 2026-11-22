// A fake LakeDriver for unit tests (spec 027 design "判定正确"的装配): answers the compiled SQL from fixed synthetic rows
// generated per the catalog — rows templates project exactly what the SQL projects (`null as …` stays null), aggregate
// statements return per-cell counts — and records the role and SQL of every call. Synthetic data only.
import { readFileSync } from 'node:fs';
import { parseBindings, type LakeSource } from '../src/bindings.ts';
import { HourlyBudget } from '../src/budget.ts';
import { checkCatalog, type Catalog } from '../src/catalog.ts';
import type { GrantFacts, LakeDriver, Role, Row, Statement } from '../src/driver.ts';
import { lakeTools, type LakeDeps } from '../src/tools.ts';

export const catalog: Catalog = checkCatalog(JSON.parse(readFileSync(new URL('../catalog/synthetic.json', import.meta.url), 'utf8')));
const STEMS = '甲乙丙丁戊己庚辛壬癸';
const WARDS = ['C3', 'R2', 'E5'];

/** Fixed person-level rows (`encounters` / `discharge_notes` columns). The longest values the catalog allows. */
export function personRows(n = 40): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    patient_key: `SYN${String(10_000_000 + i).slice(-8)}`,
    encounter_key: `SYE${String(20_000_000 + i).slice(-8)}`,
    name: `测试${STEMS[i % 10]}${String(i % 100).padStart(2, '0')}`,
    sex: i % 2 === 0 ? '男' : '女',
    age_band: ['18-39', '40-59', '60-79', '80+'][i % 4],
    ward: WARDS[i % 3],
    admitted_on: `2026-0${(i % 6) + 1}-1${i % 10}`,
    los_days: 3 + (i % 40),
    dx_code: `I50.${i % 10}`,
    discharged_on: `2026-0${(i % 6) + 1}-2${i % 10}`,
    note: `测试${STEMS[i % 10]}${String(i % 100).padStart(2, '0')}因心衰入院，经治疗好转出院。`.padEnd(320, '。'),
    care_team: i % 3,
  }));
}

export interface Recorded {
  source: string;
  role: Role;
  sql: string[];
  values: unknown[][];
}

export class FakeLake implements LakeDriver {
  calls: Recorded[] = [];
  /** Per-cell count for aggregates (default 25); population / universe defaults. */
  cell: (d: unknown[]) => number = () => 25;
  population = 500;
  universe = 2000;
  rows: Row[] = personRows();
  fail: Error | undefined;

  async query(source: LakeSource, role: Role, statements: Statement[]): Promise<Row[][]> {
    this.calls.push({ source: source.name, role, sql: statements.map((s) => s.sql), values: statements.map((s) => s.values) });
    if (this.fail) throw this.fail;
    return statements.map((s) => this.answer(s));
  }

  private answer(s: Statement): Row[] {
    if (s.sql.includes('"icd_dictionary"')) return Array.from({ length: 21 }, (_, i) => ({ code: `I${String(i).padStart(2, '0')}.${i % 10}`, title: `测试编码名称${i}`.padEnd(30, '名') }));
    if (s.sql.includes('group by')) {
      const t = s.sql.includes('"m0"') ? catalog.templates.los_stats! : catalog.templates.admission_stats!;
      const view = catalog.views['deid_encounters']!;
      const months = s.values.filter((v): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v));
      const domains = (t as { dims: { column: string; months?: unknown }[] }).dims.map((d) => {
        if (d.months !== undefined) {
          const [from, to] = months.map((m) => m.slice(0, 7));
          const out: string[] = [];
          for (let y = Number(from!.slice(0, 4)), m = Number(from!.slice(5)); `${y}-${String(m).padStart(2, '0')}` <= to!; m === 12 ? ((m = 1), y++) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`);
          return out;
        }
        const eq = s.values.find((v) => typeof v === 'string' && view.columns[d.column]!.values!.includes(v));
        return typeof eq === 'string' ? [eq] : view.columns[d.column]!.values!;
      });
      const combos = domains.reduce<string[][]>((acc, vs) => acc.flatMap((p) => vs.map((v) => [...p, v])), [[]]);
      return combos.map((c) => ({ ...Object.fromEntries(c.map((v, i) => [`d${i}`, v])), n: this.cell(c), ...(s.sql.includes('"m0"') ? { m0: 12.34 } : {}) }));
    }
    // The universe counts the month range only; the population carries the other filters too.
    if (s.sql.startsWith('select count(distinct')) return [{ n: /" = \$\d/.test(s.sql) ? this.population : this.universe }];
    // Rows templates: project the aliases of the SQL.
    const aliases = [...s.sql.slice(7, s.sql.indexOf(' from ')).matchAll(/(null|"([a-z_]+)") as "([a-z_]+)"/g)].map((m) => ({ column: m[2], alias: m[3]! }));
    const limit = Number(/limit (\d+)$/.exec(s.sql)![1]);
    let data = this.rows;
    if (s.sql.includes('"patient_key" = $1')) data = data.filter((r) => r.patient_key === s.values[0]);
    if (s.sql.includes('"care_team" = $')) data = data.filter((r) => r.care_team === s.values.at(-1));
    return data.slice(0, limit).map((r) => Object.fromEntries(aliases.map((a) => [a.alias, a.column === undefined ? null : r[a.column]])));
  }

  async grantFacts(): Promise<GrantFacts> {
    throw new Error('not used');
  }
}

export const SOURCES = [
  { name: 'synthetic-demo1', synthetic: true, host: '172.30.70.10', port: 5432, database: 'lake_demo1', schema: 'svc_demo1', tls: null, roles: { L1: 'lake_demo1_r1', L2: 'lake_demo1_r2', L3: 'lake_demo1_r3' } },
  { name: 'synthetic-demo2', synthetic: true, host: '172.30.70.10', port: 5432, database: 'lake_demo2', schema: 'svc_demo2', tls: null, roles: { L1: 'lake_demo2_r1', L2: 'lake_demo2_r2' } },
];

export function lakeFixture(over: { tenants?: unknown[]; enabled?: boolean; driver?: FakeLake; now?: () => number } = {}) {
  const driver = over.driver ?? new FakeLake();
  const bindings = parseBindings(JSON.stringify(SOURCES), JSON.stringify(over.tenants ?? [{ tenant: '*', source: 'synthetic-demo1', rowScope: 'synthetic-team' }]), true);
  const logs: Record<string, unknown>[] = [];
  const budget = new HourlyBudget(over.now);
  const deps: LakeDeps = { catalog, bindings, driver, monitor: { isEnabled: () => over.enabled ?? true }, budget, log: (e) => void logs.push(e), ...(over.now ? { now: over.now } : {}) };
  return { tools: lakeTools(deps), driver, logs, budget, bindings };
}
