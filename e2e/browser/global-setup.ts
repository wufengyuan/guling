// Spec 008 AC1: a fresh synthetic tenant per run — bootstrap CLI for the tenant, then /api for the rest.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { openRun, remember, setCurrentBrowserRun, sweepStale } from '../run-record.ts';
import { BOOTSTRAP_SCRIPT, FIXTURE_FILE, ROOT, baseURL, type Account, type Fixture } from './paths.ts';

const secret = () => `E2e-${randomBytes(12).toString('base64url')}`;

async function api(method: string, path: string, cookie: string, body?: unknown): Promise<{ status: number; json: unknown; cookie: string }> {
  const send = () => fetch(`${baseURL()}${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // A kept-alive connection the edge closed during a long step (sweep, bootstrap) fails once: retried on a new one.
  const res = await send().catch(() => send());
  const text = await res.text();
  if (res.status >= 400) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return { status: res.status, json: text === '' ? undefined : JSON.parse(text), cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '' };
}

export default async function globalSetup(): Promise<void> {
  try {
    const health = await fetch(`${baseURL()}/healthz`);
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch (error) {
    throw new Error(`本地栈不可达（${baseURL()}/healthz：${String(error)}）。请先运行 pnpm stack:up`, { cause: error });
  }

  const tenantCode = `e2e-${randomBytes(4).toString('hex')}`;
  // Spec 045 AC16: the run record exists before any platform admin is granted (the bootstrap admin is one); interrupted
  // runs are swept first. global-teardown clears this run's grants and disables its tenant.
  const run = openRun('browser', true);
  remember(run, { tenantCode });
  setCurrentBrowserRun(run);
  const owner = new Database(localDbConfig());
  try {
    await sweepStale(owner, run);
  } finally {
    await owner.close();
  }
  const rootPassword = secret();
  execFileSync(process.execPath, [BOOTSTRAP_SCRIPT, '--tenant-code', tenantCode, '--tenant-name', '端到端', '--admin', 'root', '--password-env', 'E2E_ROOT_PASSWORD'], {
    cwd: ROOT,
    env: { ...process.env, E2E_ROOT_PASSWORD: rootPassword },
    stdio: 'pipe',
  });
  // Spec 020: a tenant created by the bootstrap CLI needs its two Transit KEKs before anything is encrypted.
  execFileSync(process.execPath, [resolve(ROOT, 'tools/stack/src/secrets-cli.ts'), 'tenant-keys'], { cwd: ROOT, stdio: 'pipe' });

  const root = (await api('POST', '/api/auth/login', '', { tenantCode, login: 'root', password: rootPassword })).cookie;
  const account = async (login: string, displayName: string, tenantRoles: string[]): Promise<Account & { id: string }> => {
    const password = secret();
    const m = (await api('POST', '/api/admin/members', root, { login, displayName, password, tenantRoles })).json as { id: string };
    return { id: m.id, login, password, displayName };
  };
  const admin = await account('e2e-admin', '端到端管理员', ['tenant_admin']);
  // Spec 042: a second tenant admin reviews the workbench suite's market version (a reviewer is never the submitter).
  const admin2 = await account('e2e-admin2', '端到端审核人', ['tenant_admin']);
  const doctor = await account('e2e-doctor', '端到端医生', []);
  const auditor = await account('e2e-auditor', '端到端审计员', ['auditor']);
  // Spec 042: the workbench suite's own member — its plugin installs and restarts never touch the doctor's instances.
  const wbuser = await account('e2e-wb', '端到端插件用户', []);
  // Spec 045: the space owner and a second platform admin (recorded before the grant, through the owner connection).
  const spaceOwner = await account('e2e-owner', '端到端空间负责人', []);
  const padmin2 = await account('e2e-padmin2', '端到端平台管理员乙', []);
  remember(run, { memberId: padmin2.id });
  const db = new Database(localDbConfig());
  try {
    await db.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [padmin2.id]));
  } finally {
    await db.close();
  }
  const rootId = ((await api('GET', '/api/me', root)).json as { member: { id: string } }).member.id;
  remember(run, { memberId: rootId });
  const spaceName = '端到端内科';
  const space = (await api('POST', '/api/admin/spaces', root, { name: spaceName })).json as { id: string };
  await api('PUT', `/api/admin/spaces/${space.id}/members/${doctor.id}`, root, { roles: ['member'] });
  await api('PUT', `/api/admin/spaces/${space.id}/members/${wbuser.id}`, root, { roles: ['member'] });
  await api('PUT', `/api/admin/spaces/${space.id}/members/${spaceOwner.id}`, root, { roles: ['member', 'space_owner'] });

  const fixture: Fixture = {
    tenantCode,
    spaceName,
    admin: { login: admin.login, password: admin.password, displayName: admin.displayName },
    doctor: { login: doctor.login, password: doctor.password, displayName: doctor.displayName },
    auditor: { login: auditor.login, password: auditor.password, displayName: auditor.displayName },
    admin2: { login: admin2.login, password: admin2.password, displayName: admin2.displayName, id: admin2.id },
    root: { login: 'root', password: rootPassword, displayName: 'root' },
    wbuser: { login: wbuser.login, password: wbuser.password, displayName: wbuser.displayName },
    owner: spaceOwner,
    padmin2,
    spaceId: space.id,
    rootId,
    admin2Id: admin2.id,
    adminId: admin.id,
  };
  mkdirSync(dirname(FIXTURE_FILE), { recursive: true });
  writeFileSync(FIXTURE_FILE, JSON.stringify(fixture, null, 2), { mode: 0o600 });
}
