// Spec 045 AC16 (security M3): clears the run's platform admins (root of the run's tenant and e2e-padmin2) and disables the
// run's synthetic tenant, then removes the run record. A failing cleanup fails the run (no silent residue).
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { clearRun, closeRunFile, currentBrowserRun, setCurrentBrowserRun } from '../run-record.ts';
import { baseURL, readFixture } from './paths.ts';

/** Stops an instance of the browser suite's tenant through its administrator (other tenants' instances: 404, ignored). */
async function suiteStopper(): Promise<(id: string) => Promise<unknown>> {
  const fx = readFixture();
  const base = baseURL();
  const auth = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode: fx.tenantCode, login: fx.admin.login, password: fx.admin.password }) });
  const cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (id) => fetch(`${base}/api/admin/instances/${encodeURIComponent(id)}/stop`, { method: 'POST', headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin' } });
}

export default async function globalTeardown(): Promise<void> {
  const run = currentBrowserRun();
  if (run === undefined) throw new Error('端到端运行记录缺失，无法清理本次运行授予的平台管理员');
  const owner = new Database(localDbConfig());
  try {
    // The run's tenants are disabled below: their personal and authoring instances are dropped first, so they never keep
    // personal host capacity (a disabled tenant's instances are not reaped by the idle sweep). Security review L2: the
    // revoke always runs after it, so a failing instance clean-up can never skip it (the failure still fails the run).
    let dropFailure: unknown;
    try {
      const members = (await owner.withOwner((tx) => tx.query<{ id: string }>('select m.id from members m join tenants t on t.id = m.tenant_id where t.code = any($1::text[])', [run.tenantCodes]))).rows.map((r) => r.id);
      if (members.length > 0) await dropMemberInstances(owner, members, await suiteStopper());
    } catch (error) {
      dropFailure = error;
    }
    await clearRun(owner, run);
    const left = (await owner.withOwner((tx) => tx.query<{ n: number }>(
      'select count(*)::int as n from members where platform_admin and (id = any($1::uuid[]) or tenant_id in (select id from tenants where code = any($2::text[])))', [run.memberIds, run.tenantCodes]))).rows[0]!.n;
    if (left !== 0) throw new Error(`本次运行仍有 ${left} 个平台管理员未清除`);
    if (dropFailure !== undefined) throw dropFailure;
  } finally {
    await owner.close();
  }
  closeRunFile(run);
  setCurrentBrowserRun(undefined);
}
