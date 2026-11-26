// Prototype period: the smoke run works in the demo tenant (its data runner, OpenBao entries and archive are bound to
// it), so it cleans up after itself instead: spaces named `冒烟…` are disabled (their data plugin installs removed
// first) and synthetic `smoke-…` members disabled — through the console API, like an administrator would. Disabled
// spaces leave every member's workspace list; nothing is deleted (audit history stays). Called at the end of
// `pnpm stack:smoke` and by demo-showcase.ts. Usage: node tools/stack/src/smoke-cleanup.ts
import { ENV_PATH } from './compose.ts';
import { ensureEnv } from './env.ts';

type Call = (method: string, path: string, body?: unknown) => Promise<Response>;

export const SMOKE_SPACE = /^冒烟/;
export const SMOKE_MEMBER = /^smoke-/;

const call = (base: string, cookie: string): Call => (method, path, body) =>
  fetch(`${base}${path}`, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });

/** Disables the smoke spaces and members of the caller's tenant (tenant admin); returns what it changed. */
export async function cleanSmokeLeftovers(admin: Call): Promise<{ spaces: number; members: number; installs: number }> {
  const spaces = ((await (await admin('GET', '/api/admin/spaces')).json()) as { id: string; name: string; status: string }[]).filter((s) => SMOKE_SPACE.test(s.name) && s.status === 'active');
  const ids = new Set(spaces.map((s) => s.id));
  let installs = 0;
  const dps = (await (await admin('GET', '/api/admin/data-plugins')).json().catch(() => [])) as { installId: string; spaceId?: string }[];
  for (const d of Array.isArray(dps) ? dps : []) {
    if (d.spaceId === undefined || !ids.has(d.spaceId)) continue;
    const r = await admin('DELETE', `/api/market/installs/${d.installId}`);
    if (r.status === 200) installs++;
  }
  let disabled = 0;
  for (const s of spaces) if ((await admin('PUT', `/api/admin/spaces/${s.id}/status`, { status: 'disabled' })).status === 200) disabled++;
  const members = ((await (await admin('GET', '/api/admin/members')).json()) as { id: string; login: string; status: string }[]).filter((m) => SMOKE_MEMBER.test(m.login) && m.status === 'active');
  let off = 0;
  for (const m of members) if ((await admin('PUT', `/api/admin/members/${m.id}/status`, { status: 'disabled' })).status === 200) off++;
  return { spaces: disabled, members: off, installs };
}

/** Same, logging in as the demo tenant's `admin` (password from the local env file, never printed). */
export async function cleanDemoTenant(env: Record<string, string>): Promise<{ spaces: number; members: number; installs: number }> {
  const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE ?? 'demo-hospital', login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('guling_session='))?.split(';')[0];
  if (cookie === undefined) throw new Error(`登录 admin 失败（${r.status}）`);
  return cleanSmokeLeftovers(call(base, cookie));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = await cleanDemoTenant(ensureEnv(ENV_PATH));
  console.log(`冒烟清理：停用空间 ${n.spaces} 个、成员 ${n.members} 个，卸载数据插件 ${n.installs} 个`);
}
