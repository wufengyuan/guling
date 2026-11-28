// Prototype P0-2 (spec 044 revision 2026-11-23): demo data of the local compose stack, never fatal.
// - The second demo tenant (DEMO2_TENANT_CODE, default demo-clinic) with a pure tenant administrator `admin` (password
//   DEMO2_ADMIN_PASSWORD in deploy/compose/.env); it gets its own data runner data-runner-t2 (data-stack.ts).
// - The platform allowlist of the second tenant's synthetic sources (/32 each).
// Synthetic data only; no secret is ever printed. `pnpm stack:demo` re-runs the seed on a running stack.
import { Bao, ensureTenantKeys, rootToken, type Paths, type Runner } from './openbao.ts';
import { DATA_ALLOWLIST_SEED_D2 } from './data-stack.ts';
import { seedKnowledgeDemo } from './demo-seed-knowledge.ts';

/** The second demo tenant (idempotent): the migrate image's bootstrap, a pure tenant administrator, then its KEKs. */
export function bootstrapDemo2(r: Runner, p: Paths, env: Record<string, string>, compose: (args: string[]) => number): void {
  const code = env.DEMO2_TENANT_CODE ?? 'demo-clinic';
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(code) || code === (env.DEMO_TENANT_CODE ?? 'demo-hospital')) throw new Error('DEMO2_TENANT_CODE is invalid');
  const rc = compose(['run', '--rm', '--no-deps', '-e', 'DEMO_SSO_MEMBER=', '-e', 'DEMO2_ADMIN_PASSWORD_FILE=/run/secrets/demo2_admin_password', 'migrate', 'node', 'src/bootstrap.ts', '--tenant-code', code, '--tenant-name', '演示诊所', '--admin', 'admin', '--password-env', 'DEMO2_ADMIN_PASSWORD', '--tenant-admin-only']);
  if (rc !== 0) throw new Error('第二个演示租户引导失败');
  ensureTenantKeys(r, new Bao(r, rootToken(p)));
}

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown; text: string }>;
async function session(base: string, tenantCode: string, login: string, password: string): Promise<Call> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login, password }) });
  const cookie = r.headers.getSetCookie().find((x) => x.startsWith('guling_session='))?.split(';')[0];
  if (cookie === undefined) throw new Error(`登录 ${tenantCode}/${login} 失败（${r.status}）`);
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  };
}

async function seedAllowlist(env: Record<string, string>, log: (s: string) => void): Promise<void> {
  const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
  const code2 = env.DEMO2_TENANT_CODE ?? 'demo-clinic';
  // The first demo tenant's administrator is the platform administrator of the development stack.
  const platform = await session(base, env.DEMO_TENANT_CODE ?? 'demo-hospital', 'admin', env.DEMO_ADMIN_PASSWORD!);
  const tenants = (await platform('GET', '/api/admin/tenants')).json as { id: string; code: string }[];
  const t2 = tenants.find((t) => t.code === code2);
  if (t2 === undefined) return log(`演示数据：没有租户 ${code2}，跳过允许清单`);
  const have = (await platform('GET', `/api/platform/data-allowlists?tenantId=${t2.id}`)).json as { cidr: string }[];
  for (const e of DATA_ALLOWLIST_SEED_D2) {
    if (have.some((a) => a.cidr === e.cidr)) continue;
    const r = await platform('POST', '/api/platform/data-allowlists', { tenantId: t2.id, cidr: e.cidr, ports: e.ports, note: '演示诊所的合成数据源（开发栈）' });
    if (r.status !== 201) throw new Error(`允许清单：${r.status} ${r.text.slice(0, 160)}`);
  }
  log(`演示数据：${code2} 的合成数据源已在允许清单中`);
}

export async function seedDemo(env: Record<string, string>, log: (s: string) => void = console.log): Promise<void> {
  await seedAllowlist(env, log);
  // Spec 056 package B: the demo knowledge base (never fatal).
  await seedKnowledgeDemo(env, log).catch((error: unknown) => log(`演示知识库：跳过（${String(error).slice(0, 160)}）`));
}
