import { connect } from 'node:net';
import pg from 'pg';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CheckContext {
  /** Runs a command inside a compose service; returns { code, stdout }. */
  exec(service: string, args: string[]): { code: number; stdout: string };
}

export type Check = (env: Record<string, string>, ctx: CheckContext) => Promise<CheckResult>;

const nodeEval = (code: string) => ['node', '-e', code];

export const runtimeHealthCheck: Check = async (_env, ctx) => {
  const r = ctx.exec('runtime-dsh', nodeEval("fetch('http://127.0.0.1:7070/healthz').then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(j.ok?0:1)}).catch(()=>process.exit(1))"));
  return { name: 'runtime-dsh：健康检查', ok: r.code === 0, detail: r.stdout.trim() || `exit ${r.code}` };
};

export const runtimeNonRootCheck: Check = async (_env, ctx) => {
  const r = ctx.exec('runtime-dsh', nodeEval('console.log(process.getuid())'));
  const uid = r.stdout.trim();
  return { name: 'runtime-dsh：以非 root 运行', ok: r.code === 0 && uid !== '' && uid !== '0', detail: `uid=${uid}` };
};

export const runtimeNoEgressCheck: Check = async (_env, ctx) => {
  // ADR-0006 / NFR-PRIV-002: the kernel network has no route out.
  const r = ctx.exec('runtime-dsh', nodeEval("fetch('https://registry.npmmirror.com',{signal:AbortSignal.timeout(4000)}).then(()=>{console.log('reachable');process.exit(0)}).catch(e=>{console.log('blocked:'+(e.cause?.code??e.name));process.exit(3)})"));
  return { name: 'runtime-dsh：无法访问外网', ok: r.code === 3, detail: r.stdout.trim() };
};

async function httpCheck(name: string, url: string, accept: (status: number, body: string) => boolean): Promise<CheckResult> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.text();
    const ok = accept(res.status, body);
    return { name, ok, detail: `HTTP ${res.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
}

export const postgresCheck: Check = async (env) => {
  const client = new pg.Client({ host: '127.0.0.1', port: Number(env.PG_PORT), user: 'guling_app', password: env.PG_APP_PASSWORD, database: 'guling' });
  try {
    await client.connect();
    const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>('select rolsuper, rolbypassrls from pg_roles where rolname = current_user');
    const role = rows[0];
    const ok = role !== undefined && !role.rolsuper && !role.rolbypassrls;
    return { name: 'postgres：应用角色不能绕过 RLS', ok, detail: JSON.stringify(role) };
  } catch (error) {
    return { name: 'postgres：应用角色不能绕过 RLS', ok: false, detail: String(error) };
  } finally {
    await client.end().catch(() => undefined);
  }
};

export const valkeyCheck: Check = (env) =>
  new Promise((resolve) => {
    const name = 'valkey：认证与 PING';
    const socket = connect(Number(env.VALKEY_PORT), '127.0.0.1');
    let buffer = '';
    const done = (ok: boolean, detail: string) => {
      socket.destroy();
      resolve({ name, ok, detail });
    };
    socket.setTimeout(5000, () => done(false, 'timeout'));
    socket.on('error', (error) => done(false, String(error)));
    socket.on('connect', () => socket.write(`AUTH ${env.VALKEY_PASSWORD}\r\nPING\r\n`));
    socket.on('data', (data) => {
      buffer += data.toString();
      if (buffer.includes('+PONG')) done(buffer.startsWith('+OK'), buffer.trim().replace(/\r\n/g, ' '));
      else if (buffer.startsWith('-')) done(false, buffer.trim());
    });
  });

export const openbaoCheck: Check = (env) =>
  httpCheck('openbao：已初始化且未封存', `http://127.0.0.1:${env.BAO_PORT}/v1/sys/health`, (status, body) => {
    if (status !== 200) return false;
    const health = JSON.parse(body) as { initialized?: boolean; sealed?: boolean };
    return health.initialized === true && health.sealed === false;
  });

export const s3Check: Check = (env) =>
  // Unauthenticated request must be rejected: proves the endpoint is up and auth is enforced.
  httpCheck('seaweedfs S3：在线且要求认证', `http://127.0.0.1:${env.S3_PORT}/`, (status) => status === 403);

export const edgeCheck: Check = (env) =>
  httpCheck('edge：健康检查与首页', `http://127.0.0.1:${env.EDGE_PORT}/healthz`, (status, body) => status === 200 && body.trim() === 'ok');

export const loginCheck: Check = async (env) => {
  const name = 'server：经 edge 登录并读取当前用户';
  try {
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: 'admin', password: env.DEMO_ADMIN_PASSWORD }),
      signal: AbortSignal.timeout(10000),
    });
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const me = await fetch(`${base}/api/me`, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
    const body = (await me.json()) as { member?: { login?: string } };
    return { name, ok: res.status === 200 && me.status === 200 && body.member?.login === 'admin', detail: `login ${res.status}, me ${me.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

export const CHECKS: Check[] = [loginCheck, postgresCheck, valkeyCheck, openbaoCheck, s3Check, edgeCheck, runtimeHealthCheck, runtimeNonRootCheck, runtimeNoEgressCheck];

export async function runChecks(env: Record<string, string>, ctx: CheckContext, checks: Check[] = CHECKS): Promise<CheckResult[]> {
  return Promise.all(checks.map((check) => check(env, ctx)));
}
