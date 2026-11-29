#!/usr/bin/env node
// NFR-PERF-002 / spec 010 AC9: PEP decision latency at 500 calls/s against the real database, single tenant
// (worst case: audit writes serialise per tenant). Measures credential check, context lookups, PDP and the audit
// write; the connector answers in-process and its (zero) time is not counted. Exits non-zero when P95 ≥ 20 ms.
// BENCH_SCENARIO=handles (spec 012 AC9): each result carries 10 identifiers (5 known, 5 new) and one handle is resolved.
// BENCH_SCENARIO=data (spec 044 E8): the data gateway's overhead on a data mount (see below).
// BENCH_SCENARIO=statistical (spec 027 AC16): a statistical connector's aggregate tool — the daily-cap statement in the
// real database (connector_usage), the source-role bound and the aggregate grid review on top of the plain path.
// Spec 027 AC20 (T018): since 9.1 a member session lands in a personal instance and cannot be created without DSH, so
// plain / handles / statistical drive the PEP directly on a personal-instance context (listenerContexts 'personal', the
// cached auth_tool_context answer as a stand-in, an in-memory credential); the PDP, the audit chain, the handle store and
// the daily counts are the real database ones. break-glass keeps its shared-session fixture.
// BENCH_SCENARIO=reveal (spec 023 AC13): the data plane's reveal of 20 disclosed handles of a root session in a production
// space instance — context query, disclosure query, PDP re-judgement, the persisted budget (counted once), mapping read with
// decryption and HMAC check, and the `handle.revealed` audit row, all in the real database. The in-memory request-rate
// bucket is bypassed (its cost is a map lookup; 500 calls/s would exceed it by design). Fails at P95 ≥ 50 ms.
// BENCH_SCENARIO=executor (spec 024 AC20): an executor credential through the real auth_tool_context (executor gate,
// catalog row, epoch), an in-domain execution model, an L3 field marked and put in the ledger, the argument check, and
// `markServed` on the first L3 call. Fails at P95 ≥ 20 ms. (The per-executor fetch limit is lifted for the run.)
// BENCH_SCENARIO=break-glass (spec 017 AC20): the session is in break-glass access and the member holds a valid grant in
// another space; calls alternate with a plain session in the same run, and the run fails when the two P95 differ by
// more than 3 ms (a criterion independent of host load) or either P95 ≥ 20 ms.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFormats, ExecutorLedger, newLedgerEpoch, CredentialService, MemoryConnectorUsageStore, dataPlugins, HandleService, RevealLimiter, RevealService, TenantKeyring, RateLimiter, TenancyService, ToolBusService, WebSessionService, type ConnectorInvoker, type RuntimeLauncher, type ToolDescriptor } from '@guling/core';
import { Ed25519TokenSigner, HandleKeyring, testSuite } from '@guling/crypto';
import { ColumnCrypto, Database, PgAuditSink, PgConnectorUsageStore, PgDekStore, PgCredentialStore, PgDataPlaneSessionReader, PgHandleStore, PgHumanTurnSource, PgPendingWriteSource, PgRevealBudgetStore, PgRevealContextSource, PgSpaceConfigStore, PgTenancyRepo, PgToolContextSource, PgToolWriteStore, PgWebSessionStore, PgExecutorLedgerStore } from '@guling/db';
import { localDbConfig, localHandleMasterKey, localKekDir } from '@guling/db/local';
import { FileDekWrapper, FileTenantHmac } from '@guling/secrets';
import { FakeKernelAdapter, startToolServer } from '@guling/kernel-contract';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { bootstrap } from '@guling/server/bootstrap';
import { composeServices } from '@guling/server/composition';
import { startSimModel } from '@guling/sim-model';

const RATE = Number(process.env.BENCH_RATE ?? 500);
const WARMUP = 500;
const CALLS = 5000;
const LIMIT_MS = process.env.BENCH_SCENARIO === 'reveal' ? 50 : 20;
const MAX_DIFF_MS = 3;
const SCENARIO = process.env.BENCH_SCENARIO ?? 'plain';
const BREAK_GLASS = SCENARIO === 'break-glass';
const EXECUTOR = SCENARIO === 'executor';
/** Scenarios that use the real auth_tool_context and server-issued credentials. */
const REAL_CONTEXT = BREAK_GLASS || EXECUTOR;

const sim = await startSimModel();
// The fake kernel mounts the tool bus at session creation; any MCP endpoint will do for the benchmark fixture.
const tools = await startToolServer();
const config = localDbConfig();
const TENANTS = Number(process.env.BENCH_TENANTS ?? 1);
const rootDir = mkdtempSync(join(tmpdir(), 'guling-bench-'));
const opts = (plan: { args: string[] }) => ({ rootDir, secrets: {}, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
const launcher: RuntimeLauncher = {
  launch: async (_h, plan) => launchLocal(plan, opts(plan)),
  relaunch: async (_h, _id, plan) => relaunchLocal(plan, opts(plan)),
  remove: async () => undefined,
  list: async () => [],
};
const benchModelKey = generateKeyPairSync('ed25519');
const keys = { server: Ed25519TokenSigner.generate('server').exportPem(), dataPlane: Ed25519TokenSigner.generate('data-plane').exportPem() };
const { db, deps } = composeServices(
  { appUrl: config.appUrl, maxConnections: 20 },
  {
    hosts: { '1.0.0': 'local' },
    hostSecret: '',
    // Spec 020: the bench's local file KEKs (the same directory as the data plane's keyrings below).
    envelope: { columns: new FileDekWrapper(localKekDir(), 'columns'), hmac: new FileTenantHmac(localKekDir()) },
    modelGatewayUrl: sim.url,
    modelTokens: { sign: async (m: Uint8Array) => ({ version: 1, signature: sign(null, m, benchModelKey.privateKey) }), publicKey: (v: number) => (v === 1 ? benchModelKey.publicKey : undefined) },
    workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-bench-ws-')),
    toolBusUrl: tools.url,
    dataPlaneInternalUrl: 'http://127.0.0.1:9',
    serverSigningKeyPem: keys.server.privatePem!,
    dataPlanePublicKeyPem: keys.dataPlane.publicPem,
    adapterFor: () => new FakeKernelAdapter(),
    // Spec 018: a throw-away audit public key (the benchmark never verifies checkpoints).
    audit: { publicKeysPem: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(), maxLagDays: 3 },
  },
  () => undefined,
  launcher,
);
deps.loginLimiter = new RateLimiter(1000);

/** One synthetic tenant with a space, a member session and a credential for it. */
async function fixture() {
  const code = `bench-${crypto.randomUUID().slice(0, 8)}`;
  await bootstrap(config, { tenantCode: code, tenantName: '基准', admin: 'root', password: 'bench-password-1' });
  const tenantId = (await db.withPlatform((tx) => tx.query<{ id: string }>('select id from tenants where code = $1', [code]))).rows[0]!.id;
  const rootP = await deps.tenancy.principal(tenantId, (await db.withTenant(tenantId, (tx) => tx.query<{ id: string }>("select id from members where login = 'root'"))).rows[0]!.id);
  const space = await deps.tenancy.createSpace(rootP, '基准空间');
  await deps.tenancy.putSpaceMember(rootP, space.id, rootP.memberId, ['member']);
  await deps.tenancy.setSpaceKernel(rootP, space.id, '1.0.0');
  await db.withTenant(tenantId, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [space.id, JSON.stringify({ toolAllowlist: { member: ['bench_query'] }, defaultScope: 'own', breakGlassMaxMinutes: 60 })]));
  const p = await deps.tenancy.principal(tenantId, rootP.memberId);
  // Spec 024: an executor on an executor-pool instance (child session of a root session, running, in-domain model).
  if (EXECUTOR) {
    const parentInstance = `bench-sp-${crypto.randomUUID().slice(0, 12)}`;
    const pool = `bench-ex-${crypto.randomUUID().slice(0, 12)}`;
    const parentId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    await db.withTenant(tenantId, async (tx) => {
      await tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, 'local-exec', 'sim', 'sim-executor', false, $2)", [tenantId, p.memberId]);
      await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ($1, $2, 'bench', '1.0.0', 'd', 'h', 'ready')", [parentInstance, tenantId]);
      await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status, instance_class, executor_routing) values ($1, $2, 'bench-ex', '1.0.0', 'd', 'h', 'ready', 'executor', 'per-session')", [pool, tenantId]);
      await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [parentId, tenantId, space.id, p.memberId, parentInstance]);
      await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, parent_session_id) values ($1, $2, $3, $4, $5, 'clinical', 'active', $6)", [childId, tenantId, space.id, p.memberId, pool, parentId]);
      // 4.10a re-review 5: deadline_at is not insertable by the app role (migration 0043): the default 10 minutes covers a run.
      await tx.query("insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start) values ($1, $2, $3, $4, 1, $5, $6, 'per-session', 'local-exec', true, true)", [crypto.randomUUID(), tenantId, parentId, childId, p.memberId, space.id]);
    });
    await db.withTenant(tenantId, (tx) => tx.query("update executor_tasks set status = 'running' where child_session_id = $1", [childId]));
    const credential = await deps.credentials.issue({ tenantId, memberId: p.memberId, spaceId: space.id, sessionId: childId, instanceId: pool, parentSessionId: parentId }, { expiresAt: new Date(Date.now() + 3_600_000) });
    return { tenantId, p, space, session: { id: childId, instanceId: pool }, credential };
  }
  // Personal-instance scenarios (data; plain, handles and statistical since spec 027 T018): no shared session is created.
  if (!BREAK_GLASS) return { tenantId, p, space, session: { id: crypto.randomUUID(), instanceId: `pi-bench-${crypto.randomUUID()}` }, credential: '' };
  const session = await deps.sessions.create(p, { spaceId: space.id, purpose: 'clinical' });
  const credential = await deps.credentials.issue({ tenantId, memberId: p.memberId, spaceId: space.id, sessionId: session.id, instanceId: session.instanceId, parentSessionId: null });
  // Spec 017: a second session of the same member in break-glass access, and a valid grant in another space.
  await deps.tenancy.createMember(rootP, { login: 'bench-auditor', displayName: '基准审计员', password: 'bench-password-1', tenantRoles: ['auditor'] });
  const owner = await deps.tenancy.createMember(rootP, { login: 'bench-owner', displayName: '基准负责人', password: 'bench-password-1' });
  const other = await deps.tenancy.createSpace(rootP, '基准空间乙');
  await deps.tenancy.putSpaceMember(rootP, other.id, owner.id, ['space_owner']);
  await db.withTenant(tenantId, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [other.id, JSON.stringify({ toolAllowlist: { nurse: ['bench_query'] }, grantRequestsAllowed: true })]));
  const grant = await deps.access.grants.request(await deps.tenancy.principal(tenantId, rootP.memberId), { spaceId: other.id, reason: '基准测试用的合成理由', durationMinutes: 60 });
  await deps.access.grants.decide(await deps.tenancy.principal(tenantId, owner.id), grant.id, { action: 'approve', roles: ['nurse'] });
  const bgSession = await deps.sessions.create(p, { spaceId: space.id, purpose: 'clinical' });
  const bgCredential = await deps.credentials.issue({ tenantId, memberId: p.memberId, spaceId: space.id, sessionId: bgSession.id, instanceId: bgSession.instanceId, parentSessionId: null });
  await deps.access.breakGlass.start(await deps.tenancy.principal(tenantId, rootP.memberId), bgSession.id, { reason: '基准测试用的合成理由', minutes: 60 });
  return { tenantId, p, space, session, credential, bg: { session: bgSession, credential: bgCredential } };
}
const fixtures: Awaited<ReturnType<typeof fixture>>[] = [];
for (let i = 0; i < TENANTS; i++) fixtures.push(await fixture());
const { tenantId, p, space, session, credential } = fixtures[0]!;

const REVEAL = SCENARIO === 'reveal';
const HANDLES = process.env.BENCH_SCENARIO === 'handles' || REVEAL;
const STATISTICAL = SCENARIO === 'statistical';
const DATA = SCENARIO === 'data';
// The PEP runs in the data plane under its own role (spec 019): guling_dataplane, as in production.
const dpDb = new Database({ appUrl: localDbConfig('guling_dataplane').appUrl, maxConnections: 20 });
const dpAudit = new PgAuditSink(dpDb);
const dpCredentials = new CredentialService(new PgCredentialStore(dpDb), testSuite());
const dpTenancy = new TenancyService({ suite: testSuite(), repo: new PgTenancyRepo(dpDb), sessions: new WebSessionService(new PgWebSessionStore(dpDb), undefined, testSuite()), credentials: dpCredentials, audit: dpAudit, tx: dpDb });
const dekStore = new PgDekStore(dpDb);
const handleKeys = new TenantKeyring({ purpose: 'handles', store: dekStore, wrapper: new FileDekWrapper(localKekDir(), 'handles'), canCreate: true, checkTenantStatus: true });
const columnKeys = new TenantKeyring({ purpose: 'columns', store: dekStore, wrapper: new FileDekWrapper(localKekDir(), 'columns'), canCreate: false, checkTenantStatus: true });
const handles = new HandleService({ keyring: new HandleKeyring(localHandleMasterKey()), deks: handleKeys, store: new PgHandleStore(dpDb) });
let fresh = 0;
const known = Array.from({ length: 5 }, (_, i) => `SYNB${String(i).padStart(7, '0')}`);
// Spec 027: a 3 × 12 grid (the synthetic admission_stats at its largest), a third of the cells suppressed.
const MONTHS = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
const statCells = ['C3', 'R2', 'E5'].flatMap((ward, w) => MONTHS.map((month, m) => ({ ward, month, n: (w + m) % 3 === 0 ? null : 25 })));
const connector: ConnectorInvoker = {
  call: async () =>
    EXECUTOR
      ? { structured: { items: [{ name: '合成姓名丙', bed: '3-12', diagnosis: '肺炎' }] }, text: '' }
      : HANDLES
      ? { structured: { items: [...known, ...Array.from({ length: 5 }, () => `SYNN${String(fresh++).padStart(7, '0')}`)].map((mrn, i) => ({ mrn, v: i })) }, text: '' }
      : STATISTICAL
        ? { structured: { cells: statCells, total: null }, text: '', sourceRole: 'L1' }
        : { structured: { ok: true }, text: '' },
};
const benchTool: ToolDescriptor = EXECUTOR
  ? { name: 'bench_query', connector: 'bench', connectorInDomain: true, tool: 'query', title: '基准', kind: 'read', level: 'L3', fieldLevels: { 'items[].bed': 'L2', 'items[].diagnosis': 'L2', 'items[].name': 'L3' } }
  : HANDLES
  ? { name: 'bench_query', connector: 'bench', tool: 'query', title: '基准', kind: 'read', level: 'L2', fieldLevels: { 'items[].v': 'L1' }, identifiers: { 'items[].mrn': 'patient' }, handleParams: { patient: 'patient' } }
  : STATISTICAL
    ? { name: 'bench_query', connector: 'bench', tool: 'query', title: '基准', kind: 'read', level: 'L1', statistical: true, revision: 'bench-1', aggregate: { cells: 'cells', count: 'n', grid: [{ key: 'ward', values: ['C3', 'R2', 'E5'], collapsedBy: 'ward' }, { key: 'month', months: ['from', 'to'] }], totals: ['total'], minCell: 10, base: 5 } }
    : { name: 'bench_query', connector: 'bench', tool: 'query', title: '基准', kind: 'read', level: 'L1' };
const args: Record<string, string> = {};
if (HANDLES) {
  for (const f of fixtures) {
    const c = await handles.collector(f.tenantId, 'bench');
    args[f.tenantId] = c.handle('patient', known[0]!);
    await c.flush();
  }
}
const { listenerContexts: personalContexts } = await import('../../apps/data-plane/src/listener-class.ts');
const { MemoryCredentialStore: BenchCredentialStore } = await import('../../packages/core/test/fakes.ts');
const personalCredentials = new CredentialService(new BenchCredentialStore(), testSuite());
/** Per fixture: a personal-instance session id and credential (spec 027 T018). */
for (const f of fixtures) if (!REAL_CONTEXT) f.credential = await personalCredentials.issue({ tenantId: f.tenantId, memberId: f.p.memberId, spaceId: f.space.id, sessionId: f.session.id, instanceId: f.session.instanceId, parentSessionId: null });
const pgUsage = new PgConnectorUsageStore(dpDb);
const byInstance = new Map(fixtures.map((f) => [f.session.instanceId, f]));
const bus = new ToolBusService({
  // break-glass: the shared-session path with the real auth_tool_context; otherwise the personal-instance stand-in.
  contexts: REAL_CONTEXT ? new PgToolContextSource(dpDb) : personalContexts({
    lookup: async (hash) => {
      const f = [...byInstance.values()].find((x) => personalCredentials.hashOf(x.credential) === hash);
      if (f === undefined) return undefined;
      return {
        ctx: { tenantId: f.tenantId, memberId: f.p.memberId, spaceId: f.space.id, sessionId: f.session.id, instanceId: f.session.instanceId, parentSessionId: null },
        purpose: 'clinical', spaceRoles: ['member'], config: { toolAllowlist: { member: ['bench_query'] }, defaultScope: 'own', breakGlassMaxMinutes: 60 }, regularMember: true, presetKind: null, instanceTrial: false,
        instanceClass: 'personal', hostId: 'runtime-dsh-p1', domainOnly: true, turnActive: true, evaluation: false, kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), turnStartedAt: Date.now(),
      } as never;
    },
  }, 'personal', dpAudit, () => undefined),
  credentials: REAL_CONTEXT ? dpCredentials : personalCredentials,
  // Spec 024: the executor ports (the ledger's per-executor fetch limit is lifted so every call takes the full path).
  ...(EXECUTOR ? { backends: new Map([['sim', { egress: false }]]), executors: { gateway: { create: async () => ({ number: 1 }) }, ledgerStore: new PgExecutorLedgerStore(dpDb), ledger: Object.assign(new ExecutorLedger(), { resultBytes: () => 0 }), epoch: newLedgerEpoch() } } : {}),
  // The real counting statement runs on every call (its cost is what is measured); the bench's 5 500 calls of one member
  // exceed the daily cap of 300 by design, so the counted values are not applied here.
  usage: STATISTICAL ? { count: async (t: string, c: string, m: string) => (await pgUsage.count(t, c, m), { memberCalls: 1, memberNarrow: 0, tenantCalls: 1 }), narrow: (t: string, c: string, m: string) => pgUsage.narrow(t, c, m) } : new MemoryConnectorUsageStore(),
  tenancy: dpTenancy,
  sessions: new PgDataPlaneSessionReader(dpDb),
  configs: new PgSpaceConfigStore(dpDb),
  catalog: { list: () => [], get: (n) => (n === 'bench_query' ? benchTool : undefined) },
  connectors: connector,
  approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
  events: { emit: async () => undefined },
  writes: new PgToolWriteStore(dpDb, new ColumnCrypto(columnKeys, dpDb)),
  audit: dpAudit,
  tx: dpDb,
  handles,
});

// BENCH_SCENARIO=data (spec 044 T015 / E8): the data gateway's own overhead on a data mount — turn gate, per-session rate
// limit (in-memory Valkey stand-in), mount and confirmed catalog (stand-ins for the cached auth_data_mount /
// data_tool_catalog answers), roles / purpose / level, PDP, the intent row `data.calling` and the result row `data.called`
// in the real audit chain, result processing (10 identifiers → handles in the real handle store). The runner answers
// in-process (its time is not counted). Target P95 ≤ 5 ms (design E8); the run fails at NFR-PERF-002's 20 ms.
let dataBus: ToolBusService | undefined;
let dataCredential = '';
let dataMount = '';
if (DATA) {
  const { listenerContexts } = await import('../../apps/data-plane/src/listener-class.ts');
  const { ValkeyDenialThrottle, ValkeyRateLimiter } = await import('../../apps/data-plane/src/rate-limit.ts');
  const { fakeValkey } = await import('../../apps/data-plane/test/fake-valkey.ts');
  const install = crypto.randomUUID();
  const sha = 'b'.repeat(64);
  dataMount = dataPlugins.mountIdOf(install, 'synth');
  const decl: dataPlugins.DataToolDecl = { name: 'list_ward_patients', kind: 'read', level: 'L2', purposes: ['clinical'], identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' };
  const observed = { name: decl.name, description: '合成工具', inputSchema: { type: 'object', properties: {} } };
  const sig = dataPlugins.toolSignature(observed, testSuite().hash);
  const mount = { tenantId, sessionId: session.id, instanceId: session.instanceId, spaceId: space.id, installId: install, entryId: crypto.randomUUID(), versionSource: 'tenant' as const, versionId: crypto.randomUUID(), archiveSha256: sha, server: 'synth', kernelVersion: '0.2.2-rc.1', sandboxKey: dataPlugins.sandboxKeyOf(install, sha, 'synth'), runnerId: 'data-runner-t1', ceilingRoles: null, roles: null, generation: 1, refusal: null };
  const tool = dataPlugins.toolDescriptorOf(decl, { level: 'L2', purposes: ['clinical'], scopeSupport: 'none', identifiers: decl.identifiers! }, { installId: install, archiveSha256: sha, server: 'synth', mountId: dataMount, sandboxKey: mount.sandboxKey, runnerId: mount.runnerId, observed, signature: sig, toolRoles: null });
  let n = 0;
  const valkey = fakeValkey();
  const { MemoryCredentialStore } = await import('../../packages/core/test/fakes.ts');
  const memCredentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  dataCredential = await memCredentials.issue({ tenantId, memberId: p.memberId, spaceId: space.id, sessionId: session.id, instanceId: session.instanceId, parentSessionId: null });
  dataBus = new ToolBusService({
    contexts: listenerContexts({
      lookup: async () => ({
        ctx: { tenantId, memberId: p.memberId, spaceId: space.id, sessionId: session.id, instanceId: session.instanceId, parentSessionId: null },
        purpose: 'clinical', spaceRoles: ['member'], config: { toolAllowlist: { member: [] }, defaultScope: 'space' }, regularMember: true, presetKind: null, instanceTrial: false,
        instanceClass: 'personal', hostId: 'runtime-dsh-p1', domainOnly: true, turnActive: true, kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), turnStartedAt: Date.now(),
      }) as never,
    }, 'personal', dpAudit, () => undefined),
    credentials: memCredentials,
    tenancy: dpTenancy,
    sessions: new PgDataPlaneSessionReader(dpDb),
    configs: new PgSpaceConfigStore(dpDb),
    catalog: { list: () => [], get: () => undefined },
    connectors: connector,
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: new PgToolWriteStore(dpDb, new ColumnCrypto(columnKeys, dpDb)),
    audit: dpAudit,
    tx: dpDb,
    handles,
    rateLimiter: new ValkeyRateLimiter(valkey, { rpm: 1_000_000, perTurn: 1_000_000 }),
    denialThrottle: new ValkeyDenialThrottle(valkey),
    data: {
      formats: compileFormats([]),
      maxChars: 8000,
      mounts: { mount: async () => mount, catalog: async () => ({ generation: 1, tools: [tool] }) },
      invoker: {
        call: async () => ({ content: [], structuredContentText: JSON.stringify({ rows: Array.from({ length: 10 }, (_, i) => ({ patient_id: i < 5 ? `P${String(i).padStart(4, '0')}` : `Q${String(n++).padStart(7, '0')}`, note: '合成' })) }), isError: false }),
        toolsLive: async () => [{ ...observed, signatureSha256: sig, tooLarge: false }],
      },
    },
  });
}

// Spec 023 AC13: a root session of a production space instance with 20 handles disclosed to it (bench_query, own scope).
let reveal: { svc: RevealService; sessionId: string; handles: string[] } | undefined;
if (REVEAL) {
  const instanceId = `bench-rv-${crypto.randomUUID().slice(0, 12)}`;
  const sessionId = crypto.randomUUID();
  await db.withTenant(tenantId, async (tx) => {
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host) values ($1, $2, 'bench', '1.0.0', 'd', 'h')", [instanceId, tenantId]);
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [sessionId, tenantId, space.id, p.memberId, instanceId]);
  });
  const c = await handles.collector(tenantId, 'bench', { sessionId, tool: 'query', scope: 'own', identifyingArgs: false });
  const hs = Array.from({ length: 20 }, (_, i) => c.handle('patient', `SYNR${String(i).padStart(7, '0')}`));
  await handles.disclose(tenantId, await c.flush(hs));
  class NoRateLimiter extends RevealLimiter {
    override request(): { ok: true } {
      return { ok: true };
    }
  }
  reveal = {
    sessionId,
    handles: hs,
    svc: new RevealService({
      contexts: new PgRevealContextSource(dpDb),
      writes: new PgPendingWriteSource(dpDb, new PgToolWriteStore(dpDb, new ColumnCrypto(columnKeys, dpDb))),
      store: new PgHandleStore(dpDb),
      handles,
      tools: (_t, _s, conn, tool) => (conn === 'bench' && tool === 'query' ? benchTool : undefined),
      humanTurns: new PgHumanTurnSource(dpDb),
      limiter: new NoRateLimiter({ store: new PgRevealBudgetStore(dpDb) }),
      audit: dpAudit,
    }),
  };
}

let turn = 0;
let bgTurn = 0;
/** In the break-glass scenario odd calls go to the break-glass session (same run, alternating). */
async function one(breakGlass = false): Promise<number> {
  const f = fixtures[(breakGlass ? bgTurn++ : turn++) % fixtures.length]!;
  const target = breakGlass ? f.bg! : f;
  const t0 = performance.now();
  if (reveal !== undefined) {
    const out = await reveal.svc.inSession({ tenantId, memberId: p.memberId, sessionId: reveal.sessionId, handles: reveal.handles });
    if (out.results.some((x) => x.status !== 'revealed')) throw new Error(`reveal withheld: ${out.results.map((x) => x.reason).join(',')}`);
    return performance.now() - t0;
  }
  const r = DATA ? await dataBus!.callData(session.instanceId, dataCredential, dataMount, 'list_ward_patients', {}) : await bus.call(target.session.instanceId, target.credential, 'bench_query', HANDLES ? { patient: args[f.tenantId]! } : STATISTICAL ? { from: '2026-01', to: '2026-12' } : EXECUTOR ? { q: '3 病区' } : {});
  if (r.isError) throw new Error(`call failed: ${r.text}`);
  return performance.now() - t0;
}

const warm: number[] = [];
for (let i = 0; i < WARMUP; i++) warm.push(await one());
warm.sort((a, b) => a - b);
if (process.env.BENCH_PROFILE === 'rate') {
  // Each component alone at the target rate: where does the tail come from?
  const at = async (label: string, fn: () => Promise<unknown>) => {
    const t: number[] = [];
    const t0 = performance.now();
    const all: Promise<void>[] = [];
    for (let i = 0; i < 2500; i++) {
      const wait = t0 + (i * 1000) / RATE - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const s0 = performance.now();
      all.push(fn().then(() => void t.push(performance.now() - s0)));
    }
    await Promise.all(all);
    t.sort((a, b) => a - b);
    console.log(label, 'p50', t[1250]!.toFixed(2), 'p95', t[2375]!.toFixed(2), 'p99', t[2475]!.toFixed(2));
  };
  const src = new PgToolContextSource(db);
  const hash = (await import('@guling/crypto')).sha256Hex(credential);
  await at('lookup@500', () => src.lookup(hash));
  await at('audit@500', () => Promise.resolve(deps.audit.record({ type: 'tool.called', tenantId, actor: p.memberId, target: session.id, after: { tool: 'x', decision: 'allow', reason: 'bench' } })));
  await at('select1@500', () => db.platformQuery('select 1', []));
  process.exit(0);
}
const time = async (label: string, fn: () => Promise<unknown>) => {
  const t: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    await fn();
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  console.log(label, 'p50', t[100]!.toFixed(2), 'p95', t[190]!.toFixed(2));
};

if (process.env.BENCH_PROFILE === '1') {
  console.log('sequential call p50', warm[250]!.toFixed(2), 'p95', warm[475]!.toFixed(2));
  await time('credential', () => dpCredentials.verify(credential, session.instanceId));
  await time('principal', () => dpTenancy.principal(tenantId, p.memberId));
  await time('session', () => new PgDataPlaneSessionReader(dpDb).get(tenantId, session.id));
  await time('config', () => new PgSpaceConfigStore(dpDb).read(tenantId, space.id));
  await time('audit', () => Promise.resolve(dpAudit.record({ type: 'tool.called', tenantId, actor: p.memberId, target: session.id, after: { tool: 'x', decision: 'allow', reason: 'bench' } })));
  process.exit(0);
}
if (BREAK_GLASS) for (let i = 0; i < WARMUP; i++) await one(true);
const samples: number[] = [];
const bgSamples: number[] = [];
const started = performance.now();
const pending: Promise<void>[] = [];
for (let i = 0; i < CALLS; i++) {
  const due = started + (i * 1000) / RATE;
  const wait = due - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const breakGlass = BREAK_GLASS && i % 2 === 1;
  pending.push(one(breakGlass).then((ms) => void (breakGlass ? bgSamples : samples).push(ms)));
}
await Promise.all(pending);
const elapsed = (performance.now() - started) / 1000;
const stats = (xs: number[]) => {
  xs.sort((a, b) => a - b);
  const pct = (q: number) => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;
  return { calls: xs.length, p50: Number(pct(0.5).toFixed(2)), p95: Number(pct(0.95).toFixed(2)), p99: Number(pct(0.99).toFixed(2)), max: Number(xs.at(-1)!.toFixed(2)) };
};
const result = { seconds: Number(elapsed.toFixed(2)), rate: Math.round((samples.length + bgSamples.length) / elapsed), ...stats(samples) };
let ok = result.p95 < LIMIT_MS;
if (BREAK_GLASS) {
  const bg = stats(bgSamples);
  const diff = Number(Math.abs(bg.p95 - result.p95).toFixed(2));
  ok = ok && bg.p95 < LIMIT_MS && diff <= MAX_DIFF_MS;
  console.log(JSON.stringify({ benchmark: 'pep', scenario: SCENARIO, tenants: TENANTS, ...result, breakGlass: bg, p95DiffMs: diff, limitP95Ms: LIMIT_MS, maxDiffMs: MAX_DIFF_MS }));
} else {
  console.log(JSON.stringify({ benchmark: 'pep', scenario: DATA ? 'data' : REVEAL ? 'reveal' : HANDLES ? 'handles' : STATISTICAL ? 'statistical' : 'plain', tenants: TENANTS, ...result, limitP95Ms: LIMIT_MS, ...(DATA ? { targetP95Ms: 5 } : {}) }));
}
for (const f of BREAK_GLASS ? fixtures : []) {
  await deps.sessions.close(f.p, f.session.id);
  if (f.bg) await deps.sessions.close(f.p, f.bg.session.id);
}
await deps.runtime.pool.shutdown();
await db.close();
await dpDb.close();
await sim.close();
await tools.close();
process.exit(ok ? 0 : 1);
