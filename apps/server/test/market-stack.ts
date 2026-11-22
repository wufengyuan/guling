// Spec 041 server isolation stack: the compose PostgreSQL, the fake kernel in personal mode, stand-in personal hosts and
// a stand-in intake host that runs the real intake script (`apps/runtime-host/sandbox/intake.ts`) with Node on a temp
// job directory (no gVisor here — the image check covers the sandbox), answers `vuln` from a per-test table and
// `reference` from the fake kernel's row format. Synthetic data only.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { IntakeHostError, RateLimiter, readArchive, tar, untar, type IntakeHost } from '@guling/core';
import { FakeKernelAdapter, fakeBaseRows, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices, databaseAuditSink, envelopeFor, type DataRuntime } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import type { AuthoringLimits } from '../src/config.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localPersonalHosts, localTestLauncher, type StandInPreparation } from './local-launcher.ts';

export const KERNEL = '1.0.0';
const ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'apps/runtime-host/sandbox/intake.ts');
export const FORMATS = [{ name: 'mrn', pattern: 'ZY\\d{8}' }];
const integrityOf = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;
export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export interface PkgSpec {
  name: string;
  version?: string;
  pj?: Record<string, unknown>;
  files?: Record<string, string | Buffer>;
}
export interface BuiltPkg {
  name: string;
  version: string;
  bytes: Buffer;
  file: string;
  integrity: string;
}
export function pkg(s: PkgSpec): BuiltPkg {
  const version = s.version ?? '1.0.0';
  const pj = JSON.stringify({ name: s.name, version, license: 'UNLICENSED', ...s.pj });
  const bytes = gzipSync(tar([{ path: 'package/package.json', data: Buffer.from(pj) }, ...Object.entries(s.files ?? {}).map(([p, d]) => ({ path: `package/${p}`, data: Buffer.from(d) }))]));
  return { name: s.name, version, bytes, file: `${s.name.split('/').pop()}-${version}.tgz`, integrity: integrityOf(bytes) };
}
/** An ADR-0047 archive of the packages (the first is the root unless `root` names another). */
export function archiveOf(pkgs: BuiltPkg[], root?: string): Buffer {
  const lockfile = ["lockfileVersion: '9.0'", 'packages:', ...pkgs.map((p) => `  '${p.name}@${p.version}':\n    resolution: {integrity: ${p.integrity}}`)].join('\n');
  const doc = { format: 1, root: root ?? `${pkgs[0]!.name}@${pkgs[0]!.version}`, packages: pkgs.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })), bundled: [], lockfile };
  return tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, ...pkgs.map((p) => ({ path: `packages/${p.file}`, data: p.bytes }))]);
}
const BUNDLE = { dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
/** A synthetic skill-only plugin (not executable) with one registry dependency. */
export function skillPlugin(name: string, version = '1.0.0', o: { dep?: BuiltPkg; readme?: string; files?: Record<string, string> } = {}): BuiltPkg[] {
  const root = pkg({ name, version, pj: { ...BUNDLE, ...(o.dep ? { dependencies: { [o.dep.name]: o.dep.version } } : {}) }, files: { 'cordis.patch.yml': '- insert: []\n', 'README.md': o.readme ?? '# 合成插件\n说明', 'skills/s1/SKILL.md': '---\nname: s1\ndescription: 合成技能\n---\n正文', ...o.files } });
  return o.dep ? [root, o.dep] : [root];
}

/** Stand-in intake host. `vulns`: name@version → Trivy vulnerabilities; `incompatible`: root names refused by the "engine". */
export class StandInIntake implements IntakeHost {
  readonly calls: string[] = [];
  readonly vulns = new Map<string, { VulnerabilityID: string; Severity: string }[]>();
  readonly incompatible = new Set<string>();
  readonly scanOverride = new Map<string, (report: Record<string, unknown>) => unknown>();
  /** Spec 044: extra rows of a root's verify output carrying the fake kernel's `mcp` attribute (MCP definitions). */
  readonly mcpRows = new Map<string, { id: string; bundle?: string; serverName: string | null; transport: string; url?: string }[]>();
  failNext: string | undefined;
  hostList = [{ hostId: 'intake-test-1', kernelVersion: KERNEL }];
  private readonly jobs = new Map<string, Buffer>();
  private readonly dirs: string[] = [];

  hosts() {
    return this.hostList;
  }
  async scan(hostId: string, r: { job: string; archive: Buffer; formats: unknown[]; pathHmacKey: Buffer }) {
    this.calls.push(`scan ${hostId}`);
    if (this.failNext !== undefined) {
      const c = this.failNext;
      this.failNext = undefined;
      throw new IntakeHostError(c);
    }
    this.jobs.set(r.job, r.archive);
    const dir = mkdtempSync(join(tmpdir(), 'guling-intake-'));
    this.dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'archive'), r.archive);
    writeFileSync(join(dir, 'formats.json'), JSON.stringify(r.formats));
    writeFileSync(join(dir, 'path-hmac.key'), r.pathHmacKey);
    const out = spawnSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, GULING_CORE_DIR: join(ROOT, 'packages/core/src'), GULING_INTAKE_DIR: dir, GULING_INTAKE_HMAC_ALG: 'sha256' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
    if (out.status !== 0) throw new IntakeHostError(out.stdout.trim() || 'intake-crash');
    const report = JSON.parse(out.stdout) as Record<string, unknown>;
    const name = (report.root as { name?: string } | null)?.name ?? '';
    return this.scanOverride.get(name)?.(report) ?? report;
  }
  async vuln(_hostId: string, r: { job: string; sbom: unknown }) {
    this.calls.push(`vuln ${JSON.stringify(r.sbom).length}`);
    const comps = (r.sbom as { components: { name: string; version: string }[] }).components;
    return { result: { Results: [{ Vulnerabilities: comps.flatMap((c) => (this.vulns.get(`${c.name}@${c.version}`) ?? []).map((v) => ({ ...v, PkgName: c.name, InstalledVersion: c.version }))) }] }, vulndbSha256: this.vulndbSha256 };
  }
  async reference(_hostId: string, r: { job: string; runs: { args: string[] }[]; env: Record<string, string>; verify: { policy: string }[] }) {
    const add = r.runs.find((x) => x.args[0] === 'add')!.args[1]!;
    const name = add.slice(0, add.lastIndexOf('@'));
    this.calls.push(`reference ${name}`);
    if (this.incompatible.has(name)) return { code: 1, tail: `fake-engine-incompatible ADD-TAIL-${name}`, verify: [] };
    const mcp = (this.mcpRows.get(name) ?? []).map((m) => ({ id: m.id, bundle: m.bundle ?? name, enabled: true, mcp: { serverName: m.serverName, transport: m.transport, ...(m.url === undefined ? {} : { url: m.url }) } }));
    return { code: 0, tail: '', verify: r.verify.map((v) => ({ policy: v.policy, code: 0, stdout: JSON.stringify([...fakeBaseRows(v.policy as never), { id: `fx-${name.split('/').pop()}`, bundle: name, enabled: true }, ...mcp]) })) };
  }
  async readFile(_hostId: string, r: { job: string; archive: Buffer; package: { name: string; version: string }; path: string }) {
    this.calls.push(`read-file ${r.path}`);
    const { doc, files } = readArchive(r.archive);
    const p = doc.packages.find((x) => x.name === r.package.name && x.version === r.package.version);
    const f = p && untar(Buffer.from(spawnSync('gunzip', ['-c'], { input: files.get(`packages/${p.file}`) }).stdout)).find((e) => e.path === `package/${r.path}`);
    if (f === undefined) throw new IntakeHostError('file-not-found');
    return f.data;
  }
  async done(_hostId: string, job: string) {
    this.jobs.delete(job);
  }
  boots = 1;
  recycleFails = false;
  async recycle(hostId: string) {
    this.calls.push(`recycle ${hostId}`);
    if (!this.recycleFails) this.boots += 1;
  }
  healthFails = false;
  async health(_hostId: string) {
    if (this.healthFails) throw new IntakeHostError('intake-unavailable');
    return { bootNonce: `boot-${this.boots}`, vulndbSha256: this.vulndbSha256 };
  }
  vulndbSha256: string | undefined;
  cleanup() {
    for (const d of this.dirs) rmSync(d, { recursive: true, force: true });
  }
}

export interface MarketStack {
  app: FastifyInstance;
  deps: ServerDeps;
  owner: Database;
  intake: StandInIntake;
  cookies: Record<string, string>;
  members: Record<string, string>;
  tenantId: string;
  tenantU: string;
  spaceId: string;
  clock: { now(): Date; advance(ms: number): void };
  formatsDigest: { value: string | undefined };
  /** Audit event types whose write fails (REQ-AUD-001). */
  failAudit: Set<string>;
  /** Spec 021 T024: true = the tenant HMAC fails (Transit unavailable). */
  hmacDown: { value: boolean };
  /** Spec 042: the stand-in hosts' preparation behaviour (`readSkill`, `ops`). */
  prep: StandInPreparation;
  /** Spec 043: the stand-in personal hosts (`packs`, `pluginDirs`, `calls`). */
  hosts: ReturnType<typeof localPersonalHosts>;
  req(method: string, url: string, cookie: string, payload?: unknown): Promise<Awaited<ReturnType<FastifyInstance['inject']>>>;
  upload(url: string, cookie: string, bytes: Buffer): Promise<Awaited<ReturnType<FastifyInstance['inject']>>>;
  /** Runs the intake worker until no version is waiting. */
  intakeAll(): Promise<void>;
  /** Registers a fresh vulnerability database import (platform admin). */
  vulndb(updatedAt?: Date): Promise<void>;
  /**
   * Spec 045: the fallback reviewer is chosen by the database among all platform admins; a test that continues with a
   * given platform admin's session pins it through the owner connection (setup only) after asserting the assignment.
   */
  pinFallbackReviewer(tenantId: string, versionId: string, memberId: string): Promise<void>;
  close(): Promise<void>;
}

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;

/**
 * The running compose stack's server has an intake worker of its own that would claim this suite's versions from the
 * shared database (its real intake host gives other answers than the stand-in). It is paused for the suite and started
 * again (healthy) afterwards; nothing else of the stack is touched.
 */
const STACK_SERVER = 'guling-server-1';
function pauseStackServer(): boolean {
  const running = spawnSync('docker', ['inspect', STACK_SERVER, '--format', '{{.State.Running}}'], { encoding: 'utf8' }).stdout.trim() === 'true';
  if (running) spawnSync('docker', ['stop', '-t', '10', STACK_SERVER], { stdio: 'ignore' });
  return running;
}
async function resumeStackServer(): Promise<void> {
  spawnSync('docker', ['start', STACK_SERVER], { stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    if (spawnSync('docker', ['inspect', STACK_SERVER, '--format', '{{.State.Health.Status}}'], { encoding: 'utf8' }).stdout.trim() === 'healthy') return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function marketStack(label: string, o: { gatewayFormats?: boolean; authoring?: boolean; authoringLimits?: Partial<AuthoringLimits>; data?: (clock: { now(): Date }) => DataRuntime; personalHosts?: number } = {}): Promise<MarketStack> {
  const paused = pauseStackServer();
  try {
    return await buildMarketStack(label, o, paused);
  } catch (error) {
    // Setup failed after the pause: the stack's server must not stay stopped.
    if (paused) await resumeStackServer();
    throw error;
  }
}

async function buildMarketStack(label: string, o: { gatewayFormats?: boolean; authoring?: boolean; authoringLimits?: Partial<AuthoringLimits>; data?: (clock: { now(): Date }) => DataRuntime; personalHosts?: number }, paused: boolean): Promise<MarketStack> {
  const suffix = randomUUID().slice(0, 8);
  const tenantCode = `${label}-${suffix}`;
  const sim: SimModelServer = await startSimModel();
  const tools: ContractToolServer = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode, tenantName: label, admin: 'root', password: 'root-password-C1' });
  await bootstrap(config, { tenantCode, tenantName: label, admin: 'root2', password: 'root-password-C2' });
  await bootstrap(config, { tenantCode: `${tenantCode}-u`, tenantName: `${label}-u`, admin: 'uroot', password: 'root-password-C3' });
  let offset = 0;
  const clock = { now: () => new Date(Date.now() + offset), advance: (ms: number) => void (offset += ms) };
  const intake = new StandInIntake();
  const formatsDigest = { value: undefined as string | undefined };
  const failAudit = new Set<string>();
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-personal-'));
  // Spec 043: with `authoring`, a second, non-production personal host carries the authoring instances.
  const PN = o.authoring === true ? [`pn-${suffix}-1`] : [];
  // One production personal host unless the suite needs instances in two tenants at once (hosts are pinned per tenant).
  const H = [...Array.from({ length: o.personalHosts ?? 1 }, (_, i) => `pm-${suffix}-${i + 1}`), ...PN];
  const prep: StandInPreparation = { baseRows: fakeBaseRows, verifyRows: () => undefined as never, skills: () => [], ops: [] };
  const hosts = localPersonalHosts(rootDir, H, prep, { nonprod: PN });
  // Spec 021 T024: the tenant HMAC can be switched off (Transit down) to check that keyed-digest call sites refuse.
  const hmacDown = { value: false };
  const base = envelopeFor({});
  const envelope = { columns: base.columns, hmac: { hmac: (t: string, d: Uint8Array) => (hmacDown.value ? Promise.reject(new Error('transit down (test)')) : base.hmac.hmac(t, d)) } };
  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      envelope,
      hosts: { [KERNEL]: 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter({ personal: true, authoring: o.authoring === true }),
      personal: {
        hosts: H.map((hostId) => ({ hostId, kernelVersion: KERNEL, url: 'http://unused', secret: 'unused-secret-0123', supervisor: { verify: () => Promise.reject(new Error('unused')) }, ...(PN.includes(hostId) ? { hostClass: 'personal-nonprod' as const } : {}) })),
        ...(o.authoringLimits === undefined ? {} : { authoring: o.authoringLimits }),
        startTimeoutMs: 20_000, tenantMaxDefault: 16, diskQuotaDefaultMiB: 2048, allowDevForm: true, client: hosts, loopback: { modelGatewayUrl: sim.url, toolBusUrl: tools.url }, prepareTimeoutMs: 30_000,
      },
      market: {
        intakeHosts: [], identifierFormats: FORMATS, pathHmacKey: randomBytes(32), intake, clock, intakeConcurrency: 2, revokeSweepS: 5, recycleConfirmMs: 1500,
        ...(o.gatewayFormats === true ? { gatewayFormatsSha256: async () => formatsDigest.value } : {}),
      },
      ...(o.data === undefined ? {} : { data: o.data(clock) }),
    },
    (e) => {
      if (process.env.DEBUG_MARKET === '1' && (e.level === 'alert' || e.level === 'warn' || e.level === 'error' || String(e.event).includes('fail'))) console.log(JSON.stringify(e).slice(0, 600));
    },
    localTestLauncher(rootDir),
    {
      audit: (db) => {
        const real = databaseAuditSink(db, () => undefined);
        return { record: (e) => (failAudit.has(e.type) ? Promise.reject(new Error('audit down (test)')) : real.record(e)) };
      },
    },
  );
  const deps = composed.deps;
  deps.loginLimiter = new RateLimiter(1000);
  const app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  const owner = new Database(localDbConfig());
  const login = async (code: string, l: string, password: string) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: code, login: l, password } }));
  const req = (method: string, url: string, cookie: string, payload?: unknown) => app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const upload = (url: string, cookie: string, bytes: Buffer) => app.inject({ method: 'POST', url, headers: { cookie, 'content-type': 'application/octet-stream' }, payload: bytes });
  const cookies: Record<string, string> = { p1: await login(tenantCode, 'root', 'root-password-C1'), p2: await login(tenantCode, 'root2', 'root-password-C2'), u0: await login(`${tenantCode}-u`, 'uroot', 'root-password-C3') };
  const me = async (c: string) => (await req('GET', '/api/me', c)).json() as { tenantId: string; member: { id: string } };
  const tenantId = (await me(cookies.p1!)).tenantId;
  const tenantU = (await me(cookies.u0!)).tenantId;
  const members: Record<string, string> = {};
  for (const k of ['p1', 'p2', 'u0']) members[k] = (await me(cookies[k]!)).member.id;
  const spaceId = (await req('POST', '/api/admin/spaces', cookies.p1!, { name: '心内科（合成）' })).json().id as string;
  await req('PUT', `/api/admin/spaces/${spaceId}/kernel`, cookies.p1!, { kernelVersion: KERNEL });
  for (const [name, roles, tenantRoles] of [['ta1', [], ['tenant_admin']], ['ta2', [], ['tenant_admin']], ['a', ['member', 'doctor'], []], ['b', ['member', 'doctor'], []], ['owner', ['member', 'space_owner'], []]] as const) {
    const m = (await req('POST', '/api/admin/members', cookies.p1!, { login: `mk-${name}`, displayName: `mk-${name}`, password: 'market-password-1', tenantRoles })).json();
    members[name] = m.id as string;
    if (roles.length > 0) await req('PUT', `/api/admin/spaces/${spaceId}/members/${m.id}`, cookies.p1!, { roles });
    cookies[name] = await login(tenantCode, `mk-${name}`, 'market-password-1');
  }
  // Tenant U: one tenant admin (ua1) besides uroot, whose tenant admin role is then removed (single-admin tenant, AC12).
  const ua1 = (await req('POST', '/api/admin/members', cookies.u0!, { login: 'mk-ua1', displayName: 'mk-ua1', password: 'market-password-1', tenantRoles: ['tenant_admin'] })).json();
  members.ua1 = ua1.id as string;
  cookies.ua1 = await login(`${tenantCode}-u`, 'mk-ua1', 'market-password-1');
  // uroot becomes a platform admin without tenant roles (spec 048: a platform role never implies a tenant role); the
  // test owner connection demotes it (synthetic setup only).
  await owner.withOwner((tx) => tx.query("update members set tenant_roles = '{}' where id = $1", [members.u0]));
  // Until two passes in a row find nothing (a recycling host re-queues jobs for a moment).
  const intakeAll = async () => {
    let idle = 0;
    for (let i = 0; i < 200 && idle < 2; i++) {
      const n = await deps.runtime.market!.intake();
      idle = n === 0 ? idle + 1 : 0;
      await new Promise((r) => setTimeout(r, idle > 0 ? 250 : 20));
    }
  };
  // The intake refuses a record whose UpdatedAt is after its import time (database clock); the default is a minute in the
  // past so a host clock slightly ahead of the database container's never makes a fresh record look future-dated.
  const vulndb = async (updatedAt = new Date(clock.now().getTime() - 60_000)) => {
    const digest = sha256(randomBytes(8));
    intake.vulndbSha256 = digest;
    const r = await req('POST', '/api/platform/market/vulndb-imports', cookies.p1!, { digest, updatedAt: updatedAt.toISOString() });
    if (r.statusCode !== 201) throw new Error(`vulndb import: ${r.statusCode} ${r.body}`);
  };
  return {
    app, deps, owner, intake, cookies, members, tenantId, tenantU, spaceId, clock, formatsDigest, failAudit, hmacDown, req, upload, intakeAll, vulndb, prep, hosts,
    pinFallbackReviewer: async (t, versionId, memberId) => {
      const r = await owner.withOwner((tx) => tx.query<{ reviewer_id: string; ok: boolean }>(
        "select v.reviewer_id, (v.fallback_review and m.platform_admin and m.status = 'active' and m.id <> v.submitted_by) as ok from market_versions v join members m on m.id = v.reviewer_id where v.tenant_id = $1 and v.id = $2", [t, versionId]));
      if (r.rows[0]?.ok !== true) throw new Error('not a fallback assignment to an active, non-submitter platform admin');
      await owner.withOwner((tx) => tx.query('update market_versions set reviewer_id = $3 where tenant_id = $1 and id = $2', [t, versionId, memberId]));
    },
    close: async () => {
      if (paused) await resumeStackServer();
      intake.cleanup();
      await app.close();
      await deps.runtime.pool.shutdown();
      await composed.db.close();
      await owner.close();
      await sim.close();
      await tools.close();
    },
  };
}
