// Spec 027 AC3: lake passwords only from OpenBao (the connector's own prefix); a read failure keeps the source disabled;
// no password in the environment or in files. A fake secret source and fake pools stand in for OpenBao and PostgreSQL.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ClientLike, Row } from '../src/driver.ts';
import { startLake } from '../src/start.ts';
import { catalog, SOURCES } from './fake-lake.ts';
import { expectedGrants } from '../src/catalog.ts';

const CATALOG = new URL('../catalog/synthetic.json', import.meta.url).pathname;
const env = { LAKE_CATALOG_FILE: CATALOG, LAKE_SOURCES: JSON.stringify(SOURCES), LAKE_TENANTS: JSON.stringify([{ tenant: '*', source: 'synthetic-demo1', rowScope: 'synthetic-team' }]), LAKE_ALLOW_SYNTHETIC: '1' };

/** A client that answers the session read-back and the grant self-check as a consistent role. */
function consistentClient(user: string): ClientLike {
  const role = user.endsWith('r1') ? 'L1' : user.endsWith('r2') ? 'L2' : 'L3';
  return {
    async query(sql): Promise<{ rows: Row[] }> {
      if (sql.startsWith('select current_setting')) return { rows: [{ st: '5s', ro: 'on', sp: 'pg_catalog', it: '10s' }] };
      if (sql.includes('rolsuper')) return { rows: [{ rolsuper: false, rolbypassrls: false }] };
      if (sql.includes('pg_auth_members')) return { rows: [{ n: 0 }] };
      if (sql.includes('has_database_privilege')) return { rows: [{ c: false, t: false }] };
      if (sql.includes('has_schema_privilege($1::text')) return { rows: [{ c: false }] };
      if (sql.includes('pg_attribute')) return { rows: Object.entries(catalog.views).flatMap(([view, v]) => Object.keys(v.columns).map((column) => ({ view, column, select: expectedGrants(v)[role].includes(column) }))) };
      return { rows: [] };
    },
    release: () => undefined,
  };
}

describe('REQ-OPS-004 数据湖口令只从 OpenBao 读取，失败即停用数据源', () => {
  it('reads each role\'s password from platform/connector-lake/sources/<source>; enabled after the first clean check', async () => {
    const reads: string[] = [];
    const users: string[] = [];
    const lake = await startLake({
      env,
      readFile: (p) => readFileSync(p, 'utf8'),
      passwords: async (source, role) => {
        reads.push(`${source}/${role}`);
        if (source === 'synthetic-demo2') throw new Error('sealed');
        return `pw-${role}`;
      },
      newPool: (config) => {
        users.push(String(config.user));
        expect(config.password).toMatch(/^pw-L[123]$/);
        return { connect: async () => consistentClient(String(config.user)) };
      },
      log: () => undefined,
    });
    lake.stop();
    expect(reads).toEqual(expect.arrayContaining(['synthetic-demo1/L1', 'synthetic-demo1/L2', 'synthetic-demo1/L3', 'synthetic-demo2/L1']));
    expect(lake.monitor.isEnabled('synthetic-demo1')).toBe(true);
    // The secret store refused: that source stays disabled.
    expect(lake.monitor.isEnabled('synthetic-demo2')).toBe(false);
    expect(users).toEqual(['lake_demo1_r1', 'lake_demo1_r2', 'lake_demo1_r3']);
  });

  it('a password-looking LAKE_* variable refuses to start; synthetic sources without LAKE_ALLOW_SYNTHETIC refuse', async () => {
    const base = { readFile: (p: string) => readFileSync(p, 'utf8'), passwords: async () => 'x', newPool: () => ({ connect: async () => consistentClient('r1') }), log: () => undefined };
    await expect(startLake({ ...base, env: { ...env, LAKE_DEMO1_PASSWORD: 'x' } })).rejects.toThrow(/OpenBao only/);
    await expect(startLake({ ...base, env: { ...env, LAKE_ALLOW_SYNTHETIC: undefined } })).rejects.toThrow(/LAKE_ALLOW_SYNTHETIC/);
    await expect(startLake({ ...base, env: { ...env, LAKE_CATALOG_FILE: '' } })).rejects.toThrow(/LAKE_CATALOG_FILE/);
  });

  it('the connector source never reads a password from the environment or a file', () => {
    for (const f of ['main.ts', 'start.ts', 'driver.ts']) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
      expect(src, f).not.toMatch(/env\.[A-Z_]*PASSWORD|PASSWORD_FILE|\/run\/secrets/);
    }
  });
});
