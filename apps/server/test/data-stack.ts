// Spec 044 server isolation helpers: a stand-in data runner (in memory, implements the control port) and its supervisor,
// the market stack with that runner pinned to the test tenant, and helpers that publish, install, register, bind and
// confirm a synthetic data plugin. Synthetic data only; no credential value ever exists here (references only).
import { testSuite } from '@guling/crypto';
import { randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { DataRunnerError, dataPlugins } from '@guling/core';
import { archiveOf, marketStack, pkg, type BuiltPkg, type MarketStack } from './market-stack.ts';

/** Runner pins persist in the database (first tenant seen): each stack uses its own runner id. */
export const runnerId = () => `data-runner-${randomBytes(4).toString('hex')}`;
const uniq = () => randomBytes(4).toString('hex');

export interface FakeSandbox { key: string; spec: dataPlugins.SandboxSpec; state: 'starting' | 'ready' | 'exited'; credentialLeaks: number; restarts: number; exitReason?: 'process' | 'session-lost' | 'tunnel-abuse'; reportedTransport?: 'stdio' | 'http' | 'unknown' }

/** Stand-in runner: what server asked for is recorded; behaviour is driven by the test. */
export class FakeDataRunner implements dataPlugins.DataRunnerControl {
  tenantId = '';
  readonly id = runnerId();
  reportedTenant: string | undefined;
  readonly calls: string[] = [];
  readonly answers = new Map<string, { a: string[]; aaaa: string[] }>();
  readonly installed = new Set<string>();
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly pins = new Map<string, { index: number; pins: string[] }[]>();
  /** Per sandbox key: the tools/list the "running server" answers (default: the declaration's tools). */
  readonly listed = new Map<string, (dataPlugins.ObservedTool & { tooLarge?: boolean })[]>();
  toolsLeak = new Set<string>();
  failStart = 0;
  unavailable = false;
  supervisorInstance = 'inode-1';
  supervisorDown = false;
  decl = new Map<string, dataPlugins.DataServerDecl>();
  /** Spec 046: the transports reported in /v1/state (undefined = an older runner that reports none). */
  transports: ('stdio' | 'http')[] | undefined = ['stdio', 'http'];
  /** Spec 046: per state read, the transports to report (consumed first; then `transports`). */
  readonly transportsSequence: (('stdio' | 'http')[] | undefined)[] = [];

  async state(): Promise<dataPlugins.RunnerStateView> {
    this.calls.push('state');
    if (this.unavailable) throw new DataRunnerError('runner-unavailable');
    const transports = this.transportsSequence.length > 0 ? this.transportsSequence.shift() : this.transports;
    return {
      runnerId: this.id, tenantId: this.reportedTenant ?? this.tenantId, bootNonce: 'boot-1', interfaceAddresses: ['172.30.140.20', '172.30.141.20'], controlSubnets: ['172.30.140.0/24'],
      ...(transports === undefined ? {} : { transports }),
      sandboxes: [...this.sandboxes.values()].map((s) => ({ sandboxKey: s.key, state: s.state, restarts: s.restarts, credentialLeaks: s.credentialLeaks, transport: s.reportedTransport ?? s.spec.transport ?? 'stdio', ...(s.exitReason === undefined ? {} : { exitReason: s.exitReason }) })),
    };
  }
  async resolve(_r: string, hostname: string) {
    this.calls.push(`resolve ${hostname}`);
    if (this.unavailable) throw new DataRunnerError('runner-unavailable');
    return this.answers.get(hostname) ?? { a: [], aaaa: [] };
  }
  async install(_r: string, sha: string, bytes: Buffer) {
    this.calls.push(`install ${sha.slice(0, 8)} ${bytes.length}`);
    this.installed.add(sha);
  }
  async putSandbox(_r: string, key: string, spec: dataPlugins.SandboxSpec) {
    this.calls.push(`put ${key}`);
    if (this.failStart > 0) {
      this.failStart--;
      this.sandboxes.set(key, { key, spec, state: 'exited', credentialLeaks: this.sandboxes.get(key)?.credentialLeaks ?? 0, restarts: 0 });
      throw new DataRunnerError('start-failed');
    }
    const prev = this.sandboxes.get(key);
    this.sandboxes.set(key, { key, spec, state: 'ready', credentialLeaks: prev?.credentialLeaks ?? 0, restarts: (prev?.restarts ?? -1) + 1 });
    return { sandboxKey: key, state: 'ready' as const, restarts: 0, credentialLeaks: 0 };
  }
  async deleteSandbox(_r: string, key: string) {
    this.calls.push(`delete ${key}`);
    this.sandboxes.delete(key);
  }
  async putPins(_r: string, key: string, sources: { index: number; pins: string[] }[]) {
    this.calls.push(`pins ${key}`);
    this.pins.set(key, sources);
  }
  async tools(_r: string, key: string) {
    if (this.toolsLeak.has(key)) throw new DataRunnerError('credential-leak');
    const s = this.sandboxes.get(key);
    const listed: (dataPlugins.ObservedTool & { tooLarge?: boolean })[] = this.listed.get(key) ?? (s === undefined ? [] : (this.decl.get(s.spec.server)?.tools ?? []).map((t) => ({ name: t.name, description: `合成工具 ${t.name}`, inputSchema: { type: 'object', properties: {} } })));
    return listed.map((t) => ({ ...t, signatureSha256: dataPlugins.toolSignature(t, testSuite().hash), tooLarge: t.tooLarge === true }));
  }
  async recycle() {
    this.calls.push('recycle');
    this.sandboxes.clear();
  }
  supervisor() {
    return {
      verify: async (): Promise<dataPlugins.SupervisorVerdict> => {
        if (this.supervisorDown) throw new Error('supervisor down');
        return { clean: true, processCount: 1, residualCgroups: 0, limitsMatch: true, runnerInstance: this.supervisorInstance, sandboxCgroups: [...this.sandboxes.values()].filter((s) => s.state !== 'exited').map((s) => dataPlugins.dataSandboxIdOf(s.key)) };
      },
    };
  }
}

export const SYNTH_HOSTS = { pg: 'pg.synth-data.example', fhir: 'fhir.synth-data.example' };

/** The synthetic declaration (two sources, four tools, one of them L3) with a server name of the caller's choice. */
export function declaration(serverName = 'synth', claims = false, http = false): dataPlugins.DataDeclaration {
  return {
    format: 1,
    servers: [{
      row: `${serverName}-mcp`, serverName, transport: http ? 'http' : 'stdio', ...(http ? { http: { port: 3000, path: '/mcp' } } : {}),
      launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' },
      env: { PGHOST: '${source:pg:host}', PGPORT: '${source:pg:port}', FHIR_BASE_URL: 'https://${source:fhir:host}:${source:fhir:port}/fhir' },
      sources: [{ name: 'pg', protocol: 'postgresql', host: 'pg.example', port: 5432 }, { name: 'fhir', protocol: 'https', host: 'fhir.example', port: 443 }],
      credentials: [{ source: 'pg', env: 'PGPASSWORD' }, { source: 'fhir', env: 'FHIR_TOKEN' }],
      tools: [
        { name: 'count_by_ward', kind: 'read', level: 'L1', purposes: ['clinical', 'qc_audit', 'research'], scopeSupport: 'none', resultFormat: 'json-text' },
        { name: 'list_ward_patients', kind: 'read', level: 'L2', purposes: ['clinical'], identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' },
        { name: 'export_cohort', kind: 'read', level: 'L3', purposes: ['research'], scopeSupport: 'none', resultFormat: 'structured' },
        { name: 'write_note', kind: 'write', level: 'L2', purposes: ['clinical'], scopeSupport: 'none', resultFormat: 'structured' },
        ...(claims ? [{ name: 'my_notes', kind: 'read', level: 'L1', purposes: ['clinical'], scopeSupport: 'claims', resultFormat: 'structured' }] : []),
      ],
    }],
  } as dataPlugins.DataDeclaration;
}

const BUNDLE = { dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
export function dataArchive(name: string, version = '1.0.0', serverName = 'synth', claims = false, http = false): { pkgs: BuiltPkg[]; bytes: Buffer } {
  const pkgs = [pkg({ name, version, pj: BUNDLE, files: { 'cordis.patch.yml': '- insert: []\n', 'server/main.mjs': 'export {};\n', 'guling-data.json': JSON.stringify(declaration(serverName, claims, http)) } })];
  return { pkgs, bytes: archiveOf(pkgs) };
}

export interface DataStack extends MarketStack {
  runner: FakeDataRunner;
  /** Credential references that "exist" in OpenBao (metadata only). */
  refs: Set<string>;
  reconcile(): Promise<void>;
  publishData(o?: { name?: string; version?: string; serverName?: string; entryId?: string; claims?: boolean; http?: boolean }): Promise<{ entryId: string; versionId: string; sha: string; name: string }>;
  /** The claims public keys the server distributes (mutable: a rotation replaces the entries). */
  claimsKeys: Record<string, string>;
  installData(p: { entryId: string; versionId: string }, scope?: 'tenant' | 'space', spaceId?: string): Promise<string>;
  /** Allowlist (/32 per synthetic source), registration, bindings and confirmation of every read tool ≤ L2. */
  ready(installId: string, o?: { refs?: [string, string]; confirm?: boolean; server?: string }): Promise<{ pg: string; fhir: string }>;
  sources: Map<string, string>;
}

export async function dataStack(label: string): Promise<DataStack> {
  const runner = new FakeDataRunner();
  const claimsKeys: Record<string, string> = { 'data-claims': 'synthetic-public-key' };
  const refs = new Set<string>();
  const s = await marketStack(label, {
    data: (clock) => ({
      runners: [{ runnerId: runner.id, tenantId: '00000000-0000-4000-8000-000000000000', url: 'https://unused:8443' }],
      keys: {}, supervisors: new Map([[runner.id, runner.supervisor()]]), credentialExists: async (_t, ref) => refs.has(ref),
      claimsKeys: async () => ({ ...claimsKeys }), deploymentDenied: ['172.30.20.0/24'], refreshMinutes: 10, drainMinutes: 30, control: runner, clock,
    }),
  });
  // The runner is pinned to this suite's tenant (configured before the stack knew the id): patch the service's view.
  runner.tenantId = s.tenantId;
  const svc = s.deps.dataPlugins as unknown as { d: { runners: { runnerId: string; tenantId: string }[] } };
  svc.d.runners = [{ runnerId: runner.id, tenantId: s.tenantId }];
  await s.vulndb();
  // The stand-in host reports each data package's MCP client row (as the reference preparation recorded it).
  s.prep.packageRows = (name) => (s.intake.mcpRows.get(name) ?? []).map((m) => ({ id: m.id, bundle: name, enabled: true, mcp: { serverName: m.serverName, transport: m.transport, ...(m.url === undefined ? {} : { url: m.url }) } }) as never);
  const sources = new Map<string, string>();
  const publishData: DataStack['publishData'] = async (o = {}) => {
    const name = o.name ?? `@dp/synth-${uniq()}`;
    const version = o.version ?? '1.0.0';
    s.intake.mcpRows.set(name, [{ id: `${o.serverName ?? 'synth'}-mcp`, serverName: o.serverName ?? 'synth', ...(o.http === true ? { transport: 'http', url: 'http://127.0.0.1:3000/mcp' } : { transport: 'stdio' }) }]);
    const entryId = o.entryId ?? (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成数据插件', description: '合成说明', kind: 'data' })).json().entryId as string;
    const a = dataArchive(name, version, o.serverName, o.claims === true, o.http === true);
    const r = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, a.bytes);
    expect(r.statusCode, r.body).toBe(201);
    await s.intakeAll();
    const meta = r.json() as { versionId: string; sha256: string };
    const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(d.statusCode, d.body).toBe(204);
    runner.decl.set(o.serverName ?? 'synth', declaration(o.serverName, o.claims === true, o.http === true).servers[0]!);
    return { entryId, versionId: meta.versionId, sha: meta.sha256, name };
  };
  const installData: DataStack['installData'] = async (p, scope = 'tenant', spaceId) => {
    const r = await s.req('POST', '/api/market/installs', s.cookies.ta1!, { scope, source: 'tenant', entryId: p.entryId, versionId: p.versionId, ...(spaceId === undefined ? {} : { spaceId }) });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().installId as string;
  };
  const ensureSource = async (key: 'pg' | 'fhir'): Promise<string> => {
    const have = sources.get(key);
    if (have !== undefined) return have;
    const ip = key === 'pg' ? '10.77.0.30' : '10.77.0.31';
    const port = key === 'pg' ? 5432 : 443;
    runner.answers.set(SYNTH_HOSTS[key], { a: [ip], aaaa: [] });
    const al = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: `${ip}/32`, ports: [port] });
    expect(al.statusCode, al.body).toBe(201);
    const reg = await s.req('POST', '/api/admin/data-sources', s.cookies.ta1!, { name: `合成-${key}`, protocol: key === 'pg' ? 'postgresql' : 'https', hostname: SYNTH_HOSTS[key], port });
    expect(reg.statusCode, reg.body).toBe(201);
    sources.set(key, reg.json().sourceId as string);
    return reg.json().sourceId as string;
  };
  const reconcile = async () => {
    await s.deps.runtime.data!.reconcile();
  };
  const ready: DataStack['ready'] = async (installId, o = {}) => {
    const pg = await ensureSource('pg');
    const fhir = await ensureSource('fhir');
    const [r1, r2] = o.refs ?? [`pg-ro-${uniq()}`, `fhir-ro-${uniq()}`];
    refs.add(r1);
    refs.add(r2);
    const b = await s.req('PUT', `/api/admin/data-plugins/${installId}/bindings`, s.cookies.ta1!, { bindings: [
      { server: o.server ?? 'synth', source: 'pg', dataSourceId: pg, credentialRef: r1, accountAck: true },
      { server: o.server ?? 'synth', source: 'fhir', dataSourceId: fhir, credentialRef: r2, accountAck: true },
    ] });
    expect(b.statusCode, b.body).toBe(200);
    await reconcile();
    if (o.confirm !== false) {
      const d = (await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { toolList: { server: string; tool: string; state: string; declared: dataPlugins.DataToolDecl; observedSignatureSha256?: string }[] };
      for (const t of d.toolList.filter((x) => x.declared.kind === 'read' && x.declared.level !== 'L3' && x.observedSignatureSha256 !== undefined)) {
        const c = await s.req('PUT', `/api/admin/data-plugins/${installId}/tools/${t.server}/${t.tool}`, s.cookies.ta1!, { signatureSha256: t.observedSignatureSha256, level: t.declared.level, purposes: t.declared.purposes, scopeSupport: 'none', ...(t.declared.identifiers ? { identifiers: t.declared.identifiers } : {}) });
        expect(c.statusCode, c.body).toBe(200);
      }
    }
    return { pg, fhir };
  };
  return Object.assign(s, { runner, refs, reconcile, publishData, installData, ready, sources, claimsKeys });
}
