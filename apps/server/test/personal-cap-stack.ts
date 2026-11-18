// Spec 040 server isolation stack: the compose PostgreSQL, the fake kernel in personal mode (profile preparation through
// a fake CLI, permission forwarding through its native `fake_write` tool), stand-in personal hosts that "prepare" and
// "verify" generations, and the development fixture plugin set backed by temporary files. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '@guling/core';
import { FakeKernelAdapter, fakeBaseRows, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localPersonalHosts, localTestLauncher, type StandInPreparation } from './local-launcher.ts';

export const KERNEL = '1.0.0';
const sha = (s: string) => s.padEnd(64, '0').slice(0, 64);
const rowsOf = (name: string) => [{ id: `fx-${name.split('/').pop()}`, bundle: name, enabled: true }];
const fixture = (label: string, o: { executable: boolean; skills?: { name: string; description: string }[]; installScript?: boolean }) => {
  const name = `@guling-fixture/${label}`;
  return {
    sha256: sha(Buffer.from(label).toString('hex')),
    root: { name, version: '1.0.0' },
    packages: [{ name, version: '1.0.0', integrity: `sha512-${label}`, file: `${label}-1.0.0.tgz`, hasInstallScript: o.installScript === true }],
    bundled: [],
    executableStatic: o.executable,
    hasSkills: (o.skills ?? []).length > 0,
    skills: o.skills ?? [],
    profiles: ['default'],
    referenceRows: { [KERNEL]: { baseline: rowsOf(name), personal: rowsOf(name), 'personal-no-local-tools': rowsOf(name) } },
  };
};
/** Synthetic fixtures: a skill-only archive, an executable one and one with an install script. */
export const MANIFEST = {
  format: 1,
  fixtures: {
    notes: fixture('notes', { executable: false, skills: [{ name: 'note-skill', description: '合成 skill 描述‮（含双向控制字符）' }] }),
    tool: fixture('tool', { executable: true }),
    built: fixture('built', { executable: true, installScript: true }),
  },
};

export interface CapStack {
  app: FastifyInstance;
  deps: ServerDeps;
  owner: Database;
  sim: SimModelServer;
  hosts: ReturnType<typeof localPersonalHosts>;
  prep: StandInPreparation & { skillsOf: Map<string, { name: string; description: string; source: 'workspace' | 'personal' }[]>; verifyOverride: Map<string, (gen: number, installed: string[]) => unknown[] | undefined> };
  cookies: Record<string, string>;
  members: Record<string, string>;
  tenantId: string;
  spaceId: string;
  tenantCode: string;
  /** Replace the fixture assignments (bumps the file time so the source re-reads it). */
  assign(entries: { memberId?: string; spaceId?: string; purpose?: string; fixtures: string[] }[]): void;
  /** Make the assignments file unparsable (AC13 source error). */
  breakAssignments(): void;
  req(method: string, url: string, cookie: string, payload?: unknown): Promise<Awaited<ReturnType<FastifyInstance['inject']>>>;
  close(): Promise<void>;
}

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;

export async function capStack(label: string, o: { kernelPermissionTimeoutS?: number } = {}): Promise<CapStack> {
  const suffix = randomUUID().slice(0, 8);
  const tenantCode = `${label}-${suffix}`;
  const sim = await startSimModel();
  const tools: ContractToolServer = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode, tenantName: label, admin: 'root', password: 'root-password-C1' });
  const files = mkdtempSync(join(tmpdir(), 'guling-fixtures-'));
  const assignmentsPath = join(files, 'assignments.json');
  const manifestPath = join(files, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(MANIFEST));
  let stamp = Date.now() / 1000 - 1000;
  const write = (text: string) => {
    writeFileSync(assignmentsPath, text);
    stamp += 1;
    utimesSync(assignmentsPath, stamp, stamp);
  };
  write('[]');
  const skillsOf = new Map<string, { name: string; description: string; source: 'workspace' | 'personal' }[]>();
  const verifyOverride = new Map<string, (gen: number, installed: string[]) => unknown[] | undefined>();
  const prep = {
    baseRows: fakeBaseRows,
    verifyRows: (id: string, gen: number, installed: string[]) => (verifyOverride.get(id) ?? verifyOverride.get('*'))?.(gen, installed) as never,
    skills: (id: string) => skillsOf.get(id) ?? [],
    ops: [] as string[],
    skillsOf,
    verifyOverride,
  };
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-personal-'));
  const H = [`pc-${suffix}-1`, `pc-${suffix}-2`];
  const hosts = localPersonalHosts(rootDir, H, prep);
  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { [KERNEL]: 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter({ personal: true }),
      personal: {
        hosts: H.map((hostId) => ({ hostId, kernelVersion: KERNEL, url: 'http://unused', secret: 'unused-secret-0123', supervisor: { verify: () => Promise.reject(new Error('unused')) } })),
        startTimeoutMs: 20_000, tenantMaxDefault: 16, diskQuotaDefaultMiB: 2048, allowDevForm: true, client: hosts, loopback: { modelGatewayUrl: sim.url, toolBusUrl: tools.url },
        pluginFixtures: { assignmentsPath, manifestPath }, prepareTimeoutMs: 30_000, ...(o.kernelPermissionTimeoutS === undefined ? {} : { kernelPermissionTimeoutS: o.kernelPermissionTimeoutS }),
      },
    },
    (e) => {
      if (process.env.DEBUG_PERSONAL === '1' && (e.level === 'alert' || e.level === 'warn' || String(e.event).includes('fail'))) console.log(JSON.stringify(e).slice(0, 400));
    },
    localTestLauncher(rootDir),
  );
  const deps = composed.deps;
  deps.loginLimiter = new RateLimiter(1000);
  const app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  const owner = new Database(localDbConfig());
  const login = async (l: string, password: string) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } }));
  const req = (method: string, url: string, cookie: string, payload?: unknown) => app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const cookies: Record<string, string> = { admin: await login('root', 'root-password-C1') };
  const tenantId = (await req('GET', '/api/me', cookies.admin!)).json().tenantId as string;
  const spaceId = (await req('POST', '/api/admin/spaces', cookies.admin!, { name: '心内科（合成）' })).json().id as string;
  await req('PUT', `/api/admin/spaces/${spaceId}/kernel`, cookies.admin!, { kernelVersion: KERNEL });
  const members: Record<string, string> = {};
  for (const [name, roles] of [['a', ['member', 'doctor', 'developer']], ['b', ['member', 'doctor']]] as const) {
    const m = (await req('POST', '/api/admin/members', cookies.admin!, { login: `dr-${name}`, displayName: `dr-${name}`, password: 'doctor-password-1' })).json();
    members[name] = m.id as string;
    await req('PUT', `/api/admin/spaces/${spaceId}/members/${m.id}`, cookies.admin!, { roles });
    cookies[name] = await login(`dr-${name}`, 'doctor-password-1');
  }
  return {
    app, deps, owner, sim, hosts, prep, cookies, members, tenantId, spaceId, tenantCode, req,
    assign: (entries) => write(JSON.stringify(entries.map((e) => ({ tenantId, ...e })))),
    breakAssignments: () => write('{ not json'),
    close: async () => {
      await app.close();
      await deps.runtime.pool.shutdown();
      await composed.db.close();
      await owner.close();
      await sim.close();
      await tools.close();
    },
  };
}

/** Waits until `check` returns a value (polling), or fails after `ms`. */
export async function until<T>(check: () => Promise<T | undefined>, ms = 15_000, what = 'condition'): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
