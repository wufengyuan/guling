// Spec 020 AC8 / AC14 (REQ-OPS-004): the one-time identity's lifecycle and the KEK follow-ups over a fake OpenBao and a
// recording owner connection — a failed prepare deletes the bootstrap files, destroys the secret_id and undoes every
// step; finish refuses while plaintext remains and afterwards leaves the role NOLOGIN and out of allowed_roles; extend
// re-issues the secret_id; rewrap compare-and-swaps; retire refuses while rows are below N or unverified.
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { dekWrapAad, kekUnwrap, kekWrap, parseWrapped } from '@guling/crypto';
import { httpsTransport } from '../../../packages/secrets/src/index.ts';
import { startFakeOpenBao } from '../../../packages/secrets/test/fake-openbao.ts';
import { BACKFILL, extend, finish, legacyReport, prepare, retireTenantKek, rewrap, rewrapSoft, sqlInt, sqlLiteral, verifyProgress, WRAPPED, type CryptoDeps } from '../src/crypto-cli.ts';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

function fake(opts: { failAt?: string; plaintext?: number; rows?: string } = {}) {
  const sql: string[] = [];
  const bao = { allowed: ['guling-app'], approle: false, static: false, policy: false, secretIds: [] as string[], writes: [] as [string, Record<string, unknown>][] };
  const d: CryptoDeps = {
    paths: { composeDir: '', secrets: mkdtempSync(join(tmpdir(), 'guling-bf-')), openbao: '', seaweed: '' },
    policyText: 'path "x" {}',
    log: () => undefined,
    sql: (s) => {
      sql.push(s);
      if (opts.failAt !== undefined && s.includes(opts.failAt)) throw new Error(`synthetic failure: ${opts.failAt}`);
      if (s.includes('ops_crypto_plaintext_counts')) return `sessions|title|${opts.plaintext ?? 0}\n`;
      if (s.includes("ops_backfill_window('extend'")) return '2026-11-17 00:00:00+00\n';
      if (s.includes('from tenants')) return '00000000-0000-4000-8000-0000000000aa|synth\n';
      if (s.includes('select version, wrapped')) return opts.rows ?? '';
      if (s.includes('ops_dek_rewrap')) return s.includes('stale') ? 'f\n' : 't\n';
      if (s.includes('count(*) from tenant_data_keys')) return `${opts.plaintext ?? 0}\n`;
      if (s.includes('group by purpose')) return 'columns|2|1\n';
      return '';
    },
    bao: {
      run: (args: string[]) => {
        if (args[0] === 'list') return ok(JSON.stringify(bao.secretIds.map((_, i) => `acc-${i}`)));
        if (args[0] === 'write' && String(args[2]).endsWith('secret-id-accessor/destroy')) bao.secretIds = [];
        if (args[0] === 'delete' && String(args[1]).startsWith('database/static-roles')) bao.static = false;
        if (args[0] === 'delete' && String(args[1]).startsWith('auth/approle/role')) bao.approle = false;
        if (args[0] === 'policy' && args[1] === 'delete') bao.policy = false;
        return ok();
      },
      must: (args: string[]) => {
        if (args[0] === 'policy') bao.policy = true;
        return ok();
      },
      json: <T,>(args: string[]) => {
        if (args.includes('database/config/guling')) return { data: { allowed_roles: [...bao.allowed] } } as T;
        if (String(args.at(-1)).endsWith('/role-id')) return { data: { role_id: 'role-1' } } as T;
        if (String(args.at(-1)).endsWith('secret-id')) {
          bao.secretIds.push('sid');
          return { data: { secret_id: `sid-${bao.secretIds.length}` } } as T;
        }
        if (String(args.at(-1)).startsWith('transit/keys/')) return { data: { latest_version: 2 } } as T;
        return {} as T;
      },
      write: <T,>(path: string, body: Record<string, unknown>) => {
        bao.writes.push([path, body]);
        if (path === 'database/config/guling') bao.allowed = body.allowed_roles as string[];
        if (path.startsWith('auth/approle/role/')) bao.approle = true;
        if (path.startsWith('database/static-roles/')) {
          if (opts.failAt === 'static-role') throw new Error('synthetic failure: static role');
          bao.static = true;
        }
        if (path.startsWith('transit/rewrap/')) return { data: { ciphertext: 'vault:v2:bmV3' } } as T;
        return {} as T;
      },
    },
  };
  const files = () => ['backfill_approle_role_id', 'backfill_approle_secret_id'].map((f) => join(d.paths.secrets, f)).filter((f) => existsSync(f));
  return { d, sql, bao, files };
}

describe('REQ-OPS-004 回填身份的生命周期（规格 020 AC8、M3）', () => {
  it('prepare: window, LOGIN, pg_hba line, policy, AppRole with the documented limits, static role, 0400 files', () => {
    const f = fake();
    prepare(f.d, { until: new Date('2026-11-16T00:00:00Z'), ticket: 'OPS-1' });
    expect(f.sql[0]).toContain("ops_backfill_window('open', '2026-11-16T00:00:00.000Z'::timestamptz, 'OPS-1')");
    expect(f.sql.some((s) => s.includes('alter role guling_backfill login'))).toBe(true);
    expect(f.sql.some((s) => s.includes(`host guling guling_backfill ${BACKFILL.ip}/32 scram-sha-256`) && s.includes('pg_reload_conf'))).toBe(true);
    const role = f.bao.writes.find(([p]) => p === `auth/approle/role/${BACKFILL.role}`)![1];
    expect(role).toMatchObject({ secret_id_ttl: '24h', secret_id_num_uses: 3, token_ttl: '1h', token_max_ttl: '24h', secret_id_bound_cidrs: ['172.30.10.16/32'], token_bound_cidrs: ['172.30.10.16/32'], token_no_default_policy: true });
    expect(f.bao.allowed).toContain('guling-backfill');
    expect(f.files().map((p) => statSync(p).mode & 0o777)).toEqual([0o400, 0o400]);
  });

  it('a failed prepare deletes the files, destroys the secret_id, undoes every step and closes the window', () => {
    const f = fake({ failAt: 'static-role' });
    expect(() => prepare(f.d, { until: new Date(Date.now() + 3_600_000), ticket: 'OPS-2' })).toThrow(/static role/);
    expect(f.files()).toEqual([]);
    expect(f.bao).toMatchObject({ approle: false, static: false, policy: false, secretIds: [] });
    expect(f.bao.allowed).not.toContain('guling-backfill');
    expect(f.sql.some((s) => s.includes('alter role guling_backfill nologin'))).toBe(true);
    expect(f.sql.at(-1)).toContain("ops_backfill_window('close'");
    expect(() => prepare(fake().d, { until: new Date(), ticket: 'bad ticket' })).toThrow(/工单号/);
  });

  it('finish refuses while plaintext remains; afterwards the role is NOLOGIN, out of allowed_roles, files gone, window closed; abort skips the count', () => {
    const left = fake({ plaintext: 2 });
    prepare(left.d, { until: new Date(Date.now() + 3_600_000), ticket: 'OPS-3' });
    expect(() => finish(left.d, { abort: false, ticket: 'OPS-3' })).toThrow(/sessions\.title=2/);
    finish(left.d, { abort: true, ticket: 'OPS-3' });
    expect(left.files()).toEqual([]);
    const f = fake();
    prepare(f.d, { until: new Date(Date.now() + 3_600_000), ticket: 'OPS-4' });
    finish(f.d, { abort: false, ticket: 'OPS-4' });
    expect(f.bao).toMatchObject({ approle: false, static: false, policy: false, secretIds: [] });
    expect(f.bao.allowed).toEqual(['guling-app']);
    expect(f.sql.some((s) => s.includes('alter role guling_backfill nologin'))).toBe(true);
    expect(f.sql.some((s) => s.includes('no backfill window') && s.includes('pg_reload_conf'))).toBe(true);
    expect(f.sql.at(-1)).toContain("ops_backfill_window('close', null, 'OPS-4')");
  });

  it('extend: the database moves the deadline (7-day cap there); the old secret_id is destroyed and a new one issued', () => {
    const f = fake();
    prepare(f.d, { until: new Date(Date.now() + 3_600_000), ticket: 'OPS-5' });
    expect(extend(f.d, 'OPS-5')).toBe('2026-11-17 00:00:00+00');
    expect(f.bao.secretIds).toHaveLength(1);
    expect(f.files()).toHaveLength(2);
  });
});

const seconds = (d: unknown) => {
  const m = /^(\d+)([smh])$/.exec(String(d));
  if (m === null) throw new Error(`duration ${String(d)}`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as 's' | 'm' | 'h'];
};

describe('REQ-OPS-004 回填 AppRole 的期限（规格 020 AC8，假 OpenBao）', () => {

  it('with the limits prepare writes, a secret_id past 24 h or out of its 3 uses fails to log in', async () => {
    const f = fake();
    prepare(f.d, { until: new Date(Date.now() + 3_600_000), ticket: 'OPS-AC8' });
    const body = f.bao.writes.find(([p]) => p === `auth/approle/role/${BACKFILL.role}`)![1];
    const bao = await startFakeOpenBao();
    let now = 1_000_000;
    bao.state.now = () => now;
    try {
      const role = bao.addAppRole(BACKFILL.role, { secretIdTtl: seconds(body.secret_id_ttl), secretIdNumUses: Number(body.secret_id_num_uses), tokenTtl: seconds(body.token_ttl), tokenMaxTtl: seconds(body.token_max_ttl) });
      const t = httpsTransport(bao.url, bao.pki.ca.certPem);
      const login = async (sid: string) => (await t.request('POST', 'auth/approle/login', undefined, { role_id: role.roleId, secret_id: sid })).status;
      // Out of uses: three logins, then refused.
      expect([await login(role.secretId), await login(role.secretId), await login(role.secretId)]).toEqual([200, 200, 200]);
      expect(await login(role.secretId)).toBe(400);
      // Past 24 h: refused even if never used; just inside 24 h it still works.
      const late = bao.issueSecretId(BACKFILL.role);
      const inside = bao.issueSecretId(BACKFILL.role);
      now += 24 * 3_600_000 - 1_000;
      expect(await login(inside.secretId)).toBe(200);
      now += 2_000;
      expect(await login(late.secretId)).toBe(400);
      expect(await login(inside.secretId)).toBe(400);
    } finally {
      await bao.close();
    }
  });
});

describe('REQ-OPS-004 运维 SQL 只用带引号的字面量（规格 020 AC14）', () => {
  it('sqlLiteral doubles quotes and refuses NUL and line breaks; sqlInt refuses non-integers', () => {
    expect(sqlLiteral("vault:v1:QUJD'); drop table x; --")).toBe("'vault:v1:QUJD''); drop table x; --'");
    for (const bad of ['a\nb', 'a\rb', 'a\0b']) expect(() => sqlLiteral(bad)).toThrow(/不允许的字符/);
    expect(sqlInt(7)).toBe('7');
    for (const bad of [1.5, Number.NaN, 2 ** 60]) expect(() => sqlInt(bad)).toThrow(/整数/);
  });

  it('rewrap refuses a stored or returned wrapping that is not the full Transit format; values reach SQL only quoted', () => {
    const stored = fake({ rows: "1|vault:v1:b2xk'); select 1; --\n" });
    expect(() => rewrap(stored.d, stored.d.bao, 'synth', ['columns'])).toThrow(/stored wrapping/);
    expect(stored.sql.some((s) => s.includes('ops_dek_rewrap'))).toBe(false);
    const f = fake({ rows: '1|vault:v1:b2xk\n' });
    const write = f.d.bao.write;
    f.d.bao.write = <T,>(path: string, body: Record<string, unknown>) => (path.startsWith('transit/rewrap/') ? ({ data: { ciphertext: "vault:v2:bmV3'); --" } } as T) : write<T>(path, body));
    expect(() => rewrap(f.d, f.d.bao, 'synth', ['columns'])).toThrow(/unexpected format/);
    expect(f.sql.some((s) => s.includes('ops_dek_rewrap'))).toBe(false);
    const good = fake({ rows: '1|vault:v1:b2xk\n' });
    rewrap(good.d, good.d.bao, 'synth', ['columns']);
    expect(good.sql.find((s) => s.includes('ops_dek_rewrap'))).toBe("select ops_dek_rewrap('00000000-0000-4000-8000-0000000000aa', 'columns', 1, 'vault:v1:b2xk', 'vault:v2:bmV3', 2);\n");
    expect(WRAPPED.test('vault:v1:QUJD')).toBe(true);
    for (const bad of ['vault:v0:QUJD', 'vault:v1:', 'vault:v1:QU JD', 'vault:v1234567:QUJD']) expect(WRAPPED.test(bad), bad).toBe(false);
  });
});

describe('REQ-OPS-004 KEK 轮换后续（规格 020 AC14）', () => {
  it('rewrap compare-and-swaps through ops_dek_rewrap and reports concurrent changes as skipped', () => {
    const f = fake({ rows: '1|vault:v1:b2xk\n2|vault:v1:stale\n' });
    expect(rewrap(f.d, f.d.bao, 'synth', ['columns'])).toEqual({ rewrapped: 1, skipped: 1 });
    expect(f.bao.writes.filter(([p]) => p.startsWith('transit/rewrap/guling-tenant-'))).toHaveLength(2);
  });

  it('retire refuses while a row is below N (wrapped or verified); verify-keys reports progress', () => {
    const blocked = fake({ plaintext: 1 });
    expect(() => retireTenantKek(blocked.d, blocked.d.bao, 'synth', 'columns', 2)).toThrow(/先 crypto:rewrap/);
    const clear = fake({ plaintext: 0 });
    retireTenantKek(clear.d, clear.d.bao, 'synth', 'columns', 2);
    expect(clear.bao.writes.at(-1)).toEqual(['transit/keys/guling-tenant-00000000-0000-4000-8000-0000000000aa/config', { min_decryption_version: 2 }]);
    expect(verifyProgress(clear.d, 'synth')).toEqual([{ tenant: 'synth', purpose: 'columns', rows: 2, verified: 1 }]);
  });
});

describe('REQ-OPS-004 crypto:rewrap 软件路径（规格 021）', () => {
  it('re-wraps alg 2 smkek rows below the current KEK version with the current KEK; the DEK is unchanged; CAS through ops_dek_rewrap', () => {
    const t = '00000000-0000-4000-8000-0000000000aa';
    const k1 = randomBytes(16);
    const k2 = randomBytes(16);
    const dek = randomBytes(32);
    const w1 = kekWrap(k1, 'smkek:', 1, dekWrapAad(t, 'columns'), dek);
    const entries: Record<string, Record<string, string>> = { [`server/kek-sm/columns/${t}/state`]: { current: '2', minDecryptionVersion: '1', active: '1,2' }, [`server/kek-sm/columns/${t}/v1`]: { key: k1.toString('base64') }, [`server/kek-sm/columns/${t}/v2`]: { key: k2.toString('base64') } };
    const kv = { get: (p: string) => entries[p] ?? null, create: () => false, put: () => undefined, destroyAll: () => undefined };
    const f = fake({ rows: `3|${w1}\n` });
    expect(rewrapSoft(f.d, kv, 'synth', ['columns'])).toEqual({ rewrapped: 1, skipped: 0 });
    expect(f.sql.find((q) => q.includes('select version, wrapped'))).toContain("alg = 2 and wrapped like 'smkek:%' and kek_version < 2");
    const call = f.sql.find((q) => q.includes('ops_dek_rewrap'))!;
    const fresh = /'(smkek:v2:[^']+)', 2\);/.exec(call)![1]!;
    expect(kekUnwrap(k2, dekWrapAad(t, 'columns'), parseWrapped('smkek:', fresh).blob).equals(dek)).toBe(true);
    // The Transit path never touches alg 2 rows.
    const transit = fake({ rows: '' });
    rewrap(transit.d, transit.d.bao, 'synth', ['columns']);
    expect(transit.sql.find((q) => q.includes('select version, wrapped'))).toContain('and alg = 1 and');
  });
});

describe('NFR-SEC-002 crypto:legacy-report（规格 021 AC11）', () => {
  it('reports the four counts from one owner query (counts only)', () => {
    const sql: string[] = [];
    const r = legacyReport({ sql: (q) => (sql.push(q), '3|1|2|1\n') });
    expect(r).toEqual({ scryptPasswords: 3, sha256Subjects: 1, alg1Deks: 2, scheme1Tenants: 1 });
    expect(sql[0]).toContain("password_hash like 'scrypt$%'");
    expect(sql[0]).toContain("idp_subject_alg = 'sha256'");
  });
});
