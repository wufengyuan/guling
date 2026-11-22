// Spec 027 T007: the synthetic lake's column grants (deploy/compose/lake/init/30-roles.sh) equal the catalog's expected
// grants, and its views have exactly the catalog's columns (20-views.sql). Static check; the live check is the isolation test.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { expectedGrants } from '../src/catalog.ts';
import { catalog } from './fake-lake.ts';

const root = new URL('../../../../deploy/compose/lake/init/', import.meta.url);
const roles = readFileSync(new URL('30-roles.sh', root), 'utf8');
const views = readFileSync(new URL('20-views.sql', root), 'utf8');

/** view → role suffix (r1 / r2 / r3) → granted columns, from the `grant select (…) on %I.<view> to …` lines. */
function granted(): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const m of roles.matchAll(/grant select \(([^)]+)\) on %I\.([a-z_]+) to ([^']+)'(.*)$/gm)) {
    const cols = m[1]!.split(',').map((c) => c.trim());
    const suffixes = [...m[4]!.matchAll(/'_r([123])'/g)].map((x) => `L${x[1]}`);
    const v = out.get(m[2]!) ?? new Map<string, string[]>();
    for (const s of suffixes) v.set(s, cols);
    out.set(m[2]!, v);
  }
  return out;
}

describe('NFR-SEC-003 合成数据湖的列级授权与目录的期望授权一致', () => {
  it('every view, every role: the granted columns are exactly expectedGrants', () => {
    const g = granted();
    for (const [name, view] of Object.entries(catalog.views)) {
      const e = expectedGrants(view);
      for (const role of ['L1', 'L2', 'L3'] as const) expect((g.get(name)?.get(role) ?? []).toSorted(), `${name} ${role}`).toEqual(e[role].toSorted());
    }
  });

  it('the views define exactly the catalog\'s columns', () => {
    for (const [name, view] of Object.entries(catalog.views)) {
      const m = new RegExp(`create view %I\\.${name} as\\s+select ([\\s\\S]+?)\\s+from `).exec(views);
      expect(m, name).not.toBeNull();
      const cols = m![1]!.split(/,(?![^(]*\))/).map((c) => c.trim().split(/\s+as\s+/).at(-1)!.split('.').at(-1)!.replace(/\s[\s\S]*$/, ''));
      expect(cols.toSorted(), name).toEqual(Object.keys(view.columns).toSorted());
    }
  });

  it('no role membership, no extension, no grant on ods / std / ref / public', () => {
    expect(roles).not.toMatch(/grant\s+lake_|grant\s+pg_|create extension/i);
    expect(roles).not.toMatch(/on schema (ods|std|ref|public)/);
    expect(roles).toMatch(/nosuperuser nobypassrls nocreatedb nocreaterole noinherit/);
  });
});
