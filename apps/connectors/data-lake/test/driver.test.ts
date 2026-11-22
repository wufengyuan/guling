// Spec 027 AC1 (security review M6): read-only transactions with checked session settings, timeouts that destroy the
// connection, no database error text, TLS 1.3 for non-synthetic sources. A fake pg client records the statements.
import { describe, expect, it } from 'vitest';
import type { LakeSource } from '../src/bindings.ts';
import { PgLakeDriver, poolConfig, SESSION_SETTINGS, type ClientLike, type Row } from '../src/driver.ts';

const source: LakeSource = { name: 'synthetic-demo1', synthetic: true, host: '172.30.70.10', port: 5432, database: 'lake_demo1', schema: 'svc_demo1', tls: null, roles: { L1: 'lake_demo1_r1', L2: 'lake_demo1_r2' } };
const GOOD = { st: '5s', ro: 'on', sp: 'pg_catalog', it: '10s' };

function fake(over: { settings?: Row; failOn?: RegExp; hang?: RegExp; connectHang?: boolean } = {}) {
  const sql: string[] = [];
  const released: (boolean | undefined)[] = [];
  const client: ClientLike = {
    async query(text) {
      sql.push(text);
      if (over.hang?.test(text)) await new Promise(() => undefined);
      if (over.failOn?.test(text)) throw new Error('relation "secret_table" does not exist — password=x');
      if (text.startsWith('select current_setting')) return { rows: [over.settings ?? GOOD] };
      return { rows: [{ ok: 1 }] };
    },
    release: (d) => void released.push(d),
  };
  const logs: Record<string, unknown>[] = [];
  const driver = new PgLakeDriver({ pool: () => ({ connect: () => (over.connectHang ? new Promise(() => undefined) : Promise.resolve(client)) }), log: (e) => void logs.push(e), timeoutMs: 50 });
  return { driver, sql, released, logs };
}

describe('REQ-DP-007 每次查询在只读事务内设置并核对会话参数，不符即不执行', () => {
  it('begin read only → SET LOCAL × 4 → read back → query → commit; the connection is kept', async () => {
    const f = fake();
    expect(await f.driver.query(source, 'L1', [{ sql: 'select 1', values: [] }])).toEqual([[{ ok: 1 }]]);
    expect(f.sql).toEqual(['begin read only', ...SESSION_SETTINGS, expect.stringMatching(/^select current_setting/), 'select 1', 'commit']);
    expect(f.released).toEqual([false]);
  });

  it.each([
    ['statement_timeout dropped', { ...GOOD, st: '0' }],
    ['read-only dropped', { ...GOOD, ro: 'off' }],
    ['search_path dropped', { ...GOOD, sp: '"$user", public' }],
    ['idle timeout dropped', { ...GOOD, it: '0' }],
  ])('%s → rollback, the query never runs, the connection is destroyed', async (_n, settings) => {
    const f = fake({ settings });
    await expect(f.driver.query(source, 'L1', [{ sql: 'select secret', values: [] }])).rejects.toThrow('数据湖暂不可用');
    expect(f.sql).not.toContain('select secret');
    expect(f.sql.at(-1)).toBe('rollback');
    expect(f.released).toEqual([true]);
    expect(f.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'lake.session-settings' }));
  });

  it('a database error is not echoed; a timeout (query or connect) destroys the connection', async () => {
    const e = fake({ failOn: /secret/ });
    const err = await e.driver.query(source, 'L1', [{ sql: 'select secret', values: [] }]).catch((x: Error) => x);
    expect(err).toMatchObject({ message: '数据湖暂不可用', code: 'lake-unavailable' });
    expect(JSON.stringify(e.logs)).not.toContain('password');
    const slow = fake({ hang: /pg_sleep/ });
    await expect(slow.driver.query(source, 'L1', [{ sql: 'select pg_sleep(10)', values: [] }])).rejects.toThrow('数据湖暂不可用');
    expect(slow.released).toEqual([true]);
    expect(slow.sql).not.toContain('commit');
    await expect(fake({ connectHang: true }).driver.query(source, 'L1', [])).rejects.toThrow('数据湖暂不可用');
  });
});

describe('REQ-DP-007 非合成数据源缺 TLS 1.3 即不启用', () => {
  it('NFR-CMP-001 数据湖 TLS 下限为 1.3', () => {
    const real: LakeSource = { ...source, name: 'hosp-lake', synthetic: false, tls: { caFile: '/ca.pem', servername: 'lake.internal' } };
    expect(poolConfig(real, 'r1', 'pw', () => 'CA')).toMatchObject({ max: 2, connectionTimeoutMillis: 2000, application_name: 'guling-lake', ssl: { ca: 'CA', servername: 'lake.internal', rejectUnauthorized: true, minVersion: 'TLSv1.3' } });
    expect(() => poolConfig({ ...real, tls: null }, 'r1', 'pw', () => 'CA')).toThrow(/TLS/);
    expect(poolConfig(source, 'r1', 'pw', () => 'CA').ssl).toBeUndefined();
  });
});
