// Spec 019 AC8 against the local stack's OpenBao: static-role passwords (rotation under load without failures, retired
// passwords refused), pg_hba by source (IPv4, IPv6 rule, local socket), no password in postgres' environment.
// Needs the 4.3a stack (`pnpm stack:up`); it reads OpenBao with the local root token, never printing a value.
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { Database, PgTenantLock } from '../src/index.ts';
import { localEnvValue } from '../src/local.ts';
import { stackPaths, stackRunner } from '../../../tools/stack/src/compose.ts';
import { legacyArchiverPassword } from '../../../tools/stack/src/env.ts';
import { Bao, ownerSql, rootToken } from '../../../tools/stack/src/openbao.ts';
import { staticPassword } from '../../../tools/stack/src/openbao-checks.ts';

const runner = stackRunner();
const port = Number(localEnvValue('PG_PORT') ?? '15432');
const dbs: Database[] = [];
afterAll(async () => {
  for (const d of dbs) await d.close();
});

async function tryLogin(user: string, password: string): Promise<string> {
  const c = new pg.Client({ host: '127.0.0.1', port, user, password, database: 'guling', connectionTimeoutMillis: 5000 });
  try {
    await c.connect();
    await c.query('select 1');
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  } finally {
    await c.end().catch(() => undefined);
  }
}

describe('REQ-OPS-004 静态角色口令（规格 019 AC8）', () => {
  it('the current OpenBao password works; the retired .env PG_APP_PASSWORD and the spec 018 archiver password do not', async () => {
    expect(await tryLogin('guling_app', staticPassword('guling-app'))).toBe('ok');
    const old = localEnvValue('PG_APP_PASSWORD');
    if (old !== undefined) expect(await tryLogin('guling_app', old)).toBe('28P01');
    const archiver = legacyArchiverPassword(stackPaths().secrets);
    // guling_archiver may only connect from the archiver's address: from dev-ports even a valid password is refused by
    // pg_hba (28000); the retired value must not be the current one either.
    if (archiver !== undefined) expect(archiver).not.toBe(staticPassword('guling-archiver'));
  });

  it('a forced rotation under continuous requests fails none (cached password, one re-read on 28P01)', async () => {
    let cached = staticPassword('guling-app');
    let rereads = 0;
    const db = new Database({
      appUrl: `postgres://guling_app@127.0.0.1:${port}/guling`,
      maxConnections: 8,
      password: async () => cached,
      onAuthFailure: async () => {
        rereads++;
        cached = staticPassword('guling-app');
      },
    });
    dbs.push(db);
    const burst = (n: number) => Promise.allSettled(Array.from({ length: n }, () => db.platformQuery('select pg_sleep(0.05)', [])));
    const results = [...(await burst(2))];
    new Bao(runner, rootToken(stackPaths())).must(['write', '-f', 'database/rotate-role/guling-app']);
    // Old connections keep working; new ones (8 at once) authenticate with the stale cache, re-read once and retry.
    results.push(...(await burst(8)), ...(await burst(8)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(rereads).toBeGreaterThanOrEqual(1);
    expect(await tryLogin('guling_app', cached)).toBe('ok');
  });
});

describe('REQ-OPS-004 专用连接同样在 28P01 时重读口令（安全审查 L3）', () => {
  it('PgTenantLock takes its dedicated connection through the password re-read', async () => {
    let cached = 'stale-synthetic-password-0123456789';
    let rereads = 0;
    const db = new Database({
      appUrl: `postgres://guling_app@127.0.0.1:${port}/guling`,
      maxConnections: 2,
      password: async () => cached,
      onAuthFailure: async () => {
        rereads++;
        cached = staticPassword('guling-app');
      },
    });
    dbs.push(db);
    const release = await new PgTenantLock(db).tryLock(randomUUID());
    expect(release).toBeDefined();
    await release!();
    expect(rereads).toBe(1);
  });
});

describe('REQ-OPS-004 pg_hba 来源限制（规格 019 AC8）', () => {
  it('service roles other than guling_app and guling_bao are refused from dev-ports even with the right password', async () => {
    for (const role of ['guling-dataplane', 'guling-gateway', 'guling-archiver'] as const) {
      expect(await tryLogin(role.replace('-', '_'), staticPassword(role)), role).toBe('28000');
    }
    expect(await tryLogin('guling_bao', 'x'.repeat(24))).toBe('28000');
  });

  it('the loaded rules reject every other IPv4 / IPv6 source and local socket logins other than the owner', () => {
    const rules = ownerSql(runner, "select type || ' ' || array_to_string(database, ',') || ' ' || array_to_string(user_name, ',') || ' ' || coalesce(address, '-') || ' ' || auth_method from pg_hba_file_rules order by rule_number;\n")
      .trim()
      .split('\n');
    expect(rules).toContain('host all all 0.0.0.0 reject');
    expect(rules).toContain('host all all :: reject');
    expect(rules).toContain('local all all - reject');
    expect(rules.filter((r) => r.endsWith(' trust'))).toEqual(['local all guling_owner - trust']);
    expect(rules.filter((r) => / (md5|password|trust)$/.test(r) && r.startsWith('host'))).toEqual([]);
    const socket = runner.exec('postgres', ['psql', '-U', 'guling_app', '-d', 'guling', '-Atc', 'select 1']);
    expect(socket.code).not.toBe(0);
  });

  it('postgres runs with SCRAM and has no password in its environment', () => {
    expect(ownerSql(runner, 'show password_encryption;\n').trim()).toBe('scram-sha-256');
    const env = runner.docker(['inspect', '-f', '{{json .Config.Env}}', `${runner.project()}-postgres-1`]).stdout;
    expect(env).not.toMatch(/POSTGRES_PASSWORD=|GULING_APP_PASSWORD=/);
    expect(env).toContain('POSTGRES_PASSWORD_FILE=');
  });
});
