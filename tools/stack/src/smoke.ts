import { connect } from 'node:net';
import pg from 'pg';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export type Check = (env: Record<string, string>) => Promise<CheckResult>;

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

export const CHECKS: Check[] = [postgresCheck, valkeyCheck, openbaoCheck, s3Check, edgeCheck];

export async function runChecks(env: Record<string, string>, checks: Check[] = CHECKS): Promise<CheckResult[]> {
  return Promise.all(checks.map((check) => check(env)));
}
