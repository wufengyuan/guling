// Spec 018 server tests: the real server over the compose PostgreSQL plus the archiver (as guling_archiver, fake S3).
import { mkdtempSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DomainError, RateLimiter, type AuditSink } from '@guling/core';
import { PgAuditSink, PgCheckpointStore } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { FakeS3 } from '../../../packages/core/test/archive-fakes.ts';
import { archiver, archiverDb, db as ownerDb, keys } from '../../../packages/db/test/archive-fixtures.ts';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import { localTestLauncher } from './local-launcher.ts';
import { busPorts, busRuntime, testKeys } from './tool-bus-stack.ts';

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
type Res = { statusCode: number; headers: Record<string, unknown>; rawPayload: Buffer; json(): any };

export async function archiveStack(prefix: string, opts: { maxPlaintext?: number } = {}) {
  const code = `${prefix}-${randomUUID().slice(0, 8)}`;
  const password = 'root-password-A1';
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: code, tenantName: '合成医院', admin: 'root', password });
  const auditKeys = keys();
  const failing = new Set<string>();
  const logLines: string[] = [];
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: 'http://127.0.0.1:9/v1', workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), ...busRuntime(testKeys(), await busPorts()), adapterFor: () => new FakeKernelAdapter(), audit: { publicKeysPem: auditKeys.pub, maxLagDays: 3 } },
    () => undefined,
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-fake-instances-'))),
    {
      audit: (database): AuditSink => {
        const real = new PgAuditSink(database);
        return { record: async (e) => (failing.has(e.type) ? Promise.reject(new DomainError('unavailable', '审计暂不可用，操作未生效，请稍后再试')) : real.record(e)) };
      },
    },
  );
  const { deps, db } = composed;
  deps.loginLimiter = new RateLimiter(1000);
  if (opts.maxPlaintext !== undefined) (deps.archive.forensic as unknown as { maxPlaintext: number }).maxPlaintext = opts.maxPlaintext;
  const app: FastifyInstance = await buildApp(deps, { cookieSecure: false, logLevel: 'info', logStream: { write: (l: string) => void logLines.push(l) } as unknown as NodeJS.WritableStream });
  const tenantId = (await db.withPlatform((tx) => tx.query<{ id: string }>('select id::text from tenants where code = $1', [code]))).rows[0]!.id;
  const login = async (l: string, p: string) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: code, login: l, password: p } }));
  const req = (method: 'GET' | 'PUT' | 'POST', url: string, cookie: string, payload?: unknown): Promise<Res> =>
    app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) }) as unknown as Promise<Res>;
  const admin = await login('root', password);
  const member = async (l: string, tenantRoles: string[] = []) => {
    const m = (await req('POST', '/api/admin/members', admin, { login: l, displayName: `${l}（合成）`, password: 'member-password-1', tenantRoles })).json();
    return { id: m.id as string, cookie: await login(l, 'member-password-1') };
  };
  const adb = archiverDb();
  const s3 = new FakeS3();
  /** One archiver round whose instant cutoff is about now (not now − 1 min): the database clock is moved 59.5 s ahead. */
  const archive = async () => {
    await new Promise((r) => setTimeout(r, 1100));
    const a = archiver(adb, s3, [tenantId], auditKeys);
    const store = (a.service as unknown as { checkpoints: PgCheckpointStore }).checkpoints;
    const realNow = store.now.bind(store);
    store.now = async () => new Date((await realNow()).getTime() + 59_500);
    return a.service.runOnce({ cutoffNow: true });
  };
  return {
    app, deps, db, owner: ownerDb, code, tenantId, admin, member, req, login, failing, logLines, auditKeys, s3, archive,
    close: async () => {
      await app.close();
      await deps.runtime.pool.shutdown();
      await adb.close();
      await db.close();
    },
  };
}
