// Spec 008 AC1: a fresh synthetic tenant per run — bootstrap CLI for the tenant, then /api for the rest.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BOOTSTRAP_SCRIPT, FIXTURE_FILE, ROOT, baseURL, type Account, type Fixture } from './paths.ts';

const secret = () => `E2e-${randomBytes(12).toString('base64url')}`;

async function api(method: string, path: string, cookie: string, body?: unknown): Promise<{ status: number; json: unknown; cookie: string }> {
  const res = await fetch(`${baseURL()}${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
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
  const spaceName = '端到端内科';
  const space = (await api('POST', '/api/admin/spaces', root, { name: spaceName })).json as { id: string };
  await api('PUT', `/api/admin/spaces/${space.id}/members/${doctor.id}`, root, { roles: ['member'] });
  await api('PUT', `/api/admin/spaces/${space.id}/members/${wbuser.id}`, root, { roles: ['member'] });

  const fixture: Fixture = {
    tenantCode,
    spaceName,
    admin: { login: admin.login, password: admin.password, displayName: admin.displayName },
    doctor: { login: doctor.login, password: doctor.password, displayName: doctor.displayName },
    auditor: { login: auditor.login, password: auditor.password, displayName: auditor.displayName },
    admin2: { login: admin2.login, password: admin2.password, displayName: admin2.displayName, id: admin2.id },
    root: { login: 'root', password: rootPassword, displayName: 'root' },
    wbuser: { login: wbuser.login, password: wbuser.password, displayName: wbuser.displayName },
  };
  mkdirSync(dirname(FIXTURE_FILE), { recursive: true });
  writeFileSync(FIXTURE_FILE, JSON.stringify(fixture, null, 2), { mode: 0o600 });
}
