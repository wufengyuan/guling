// Composition root of the data plane (spec 010): core PEP + PostgreSQL stores + HTTP clients.
import { appendFileSync } from 'node:fs';
import { compileFormats, ExecutorLedger, ExecutorSealService, newLedgerEpoch, serverModelBackends, ACCESS_POLICY, CredentialService, FixturePluginSet, testRecorderFile, HandleService, localToolsOf, PluginSetExecutable, RevealLimiter, RevealService, TenancyService, TenantKeyring, ToolBusService, createRuleInputGuard, createSupervisedInputGuard, WebSessionService, type AuditSink, type DataInvoker, type DekWrapper, type InputGuard } from '@guling/core';
import { readFileSync, statSync } from 'node:fs';
import { Ed25519TokenSigner, HandleKeyring, serviceTokenSignerFromPem, servicePublicPem, suiteFromEnv, verifiersFor, type CryptoSuite } from '@guling/crypto';
import { ColumnCrypto, Database, PgAuditSink, PgPluginCatalogSource, PgDekStore, PgBreakGlassStore, PgHandleKeyRegistry, PgHandleStore, PgHumanTurnSource, PgPendingWriteSource, PgRevealBudgetStore, PgRevealContextSource, PgRevealDataToolSource, PgConnectorUsageStore, PgCredentialStore, PgDataPlaneSessionReader, PgHostRegistry, PgSpaceConfigStore, PgTenancyRepo, PgToolContextSource, PgToolWriteStore, PgWebSessionStore, PgExecutorLedgerStore, PgExecutorSealStore, PgKbAgentSearch, type DbConfig } from '@guling/db';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileDekWrapper, FileKv, ProviderDekWrapper, SoftSmProvider } from '@guling/secrets';
import { RegistryCatalog, validateRegistrations, type ConnectorRegistration } from './catalog.ts';
import { HttpConnectorInvoker } from './connectors.ts';
import { LakeTelemetry } from './lake-telemetry.ts';
import { PluginCatalog } from './plugin-catalog.ts';
import { PluginInvoker, routingInvoker } from './plugin-invoker.ts';
import { HttpSupervisorClient } from './supervisor-client.ts';
import { listenInternal } from './internal.ts';
import { listenerContexts, type ListenerClass } from './listener-class.ts';
import { listenMcp, listenMcpPersonal, type Listening } from './mcp.ts';
import { CachedHostRegistry, ValkeyNonceStore, type PersonalListenerConfig } from '@guling/relay-stamp';
import { mcpRpc } from './rpc.ts';
import { ServerGateway } from './server-gateway.ts';
import { PgDataMountSource } from '@guling/db';
import { PgToolFreeSessions } from '@guling/db';
import type { DataGatewayConfig, DgateConfig } from './data-config.ts';
import { DataRunnerClient } from './data-runner-client.ts';
import { DgateClient, replicaIdOf, ValkeyDenialThrottle, ValkeyRateLimiter } from './rate-limit.ts';
import { ReviewClient } from './review-client.ts';

export const DATA_PLANE_KID = 'data-plane';
export const SERVER_KID = 'server';

export interface DataPlaneConfig {
  db: DbConfig;
  serverInternalUrl: string;
  connectors: ConnectorRegistration[];
  /** Private key of the data plane (signs connector, catalog and internal tokens). */
  signingKeyPem: string;
  /** Public key of the server (verifies the server's internal tokens). */
  serverPublicKeyPem: string;
  /**
   * Spec 022 AC6: the model gateway's internal review endpoint (MODEL_GATEWAY_REVIEW_URL). Present: tool results,
   * data plugin results and connector metadata are reviewed by the local supervisor after the rules (failure refuses).
   */
  review?: { url: string; deadlineMs?: number };
  mcp: { host: string; port: number };
  /** Spec 038 design 8: the kernel-np MCP listener (trial instances); absent = none (trial tool calls fail closed). */
  mcpNonprod?: { host: string; port: number };
  /** Spec 039 design 8: personal listeners (mTLS + relay stamps + turn gate), one per personal network address. */
  mcpPersonal?: PersonalListenerConfig;
  /** Spec 043 AC2: authoring listeners (kernel-pn1), authoring instances only. */
  mcpAuthoring?: PersonalListenerConfig;
  /** Spec 040 AC13 / AC20: the fixture plugin set (development only) behind `egress-flag-stale`. */
  pluginFixtures?: { assignmentsPath: string; manifestPath: string };
  internal: { host: string; port: number };
  /** Entity-handle master key: exactly 32 bytes (spec 012, ADR-0019). */
  handleMasterKey: Uint8Array;
  /** The deployment's own domains (INTERNAL_DOMAINS, spec 014): sending to them is not exfiltration. */
  internalDomains?: string[];
  /**
   * Spec 020: the KEKs of the two DEK series the data plane uses — columns (unwrap only: tool_writes) and handles
   * (create and unwrap). main.ts always passes Transit; only the test runner falls back to the file backend.
   */
  envelope?: { columns: DekWrapper; handles: DekWrapper };
  /**
   * Spec 038 design 5: plugin runners (MCP endpoint on their own plugin-* network) and each runner's supervisor
   * (url + key). Absent = no plugin tools (fail closed).
   */
  plugins?: { runners: { id: string; mcp: string }[]; supervisors: { runnerId: string; url: string; key: string }[] };
  /** Spec 044: the data gateway (runners, limits, Valkey); absent = data mounts refuse (`data-plugin-unavailable`). */
  dataGateway?: DataGatewayConfig;
  /** Security review L8: rate limit and throttle of the personal and authoring buses (required with those listeners). */
  dgate?: DgateConfig;
  /** Spec 044: the claims signer's private key (`platform/data-plane/claims`, kid `data-claims`); separate from call tokens. */
  claimsKeyPem?: string;
  /** Spec 021: the deployment suite; default from GULING_CRYPTO. */
  suite?: CryptoSuite;
  /**
   * Spec 024 AC6: the deployment's backends (MODEL_BACKENDS_FILE: names and egress). Absent: read from the environment
   * (required in production); without any, every catalog model counts as maybe-egress (executors see at most L2).
   */
  backends?: ReadonlyMap<string, { egress: boolean }>;
  /** Spec 024 AC9: the registered identifier formats used when sealing (IDENTIFIER_FORMATS; default none). */
  identifierFormats?: unknown;
}

function envelopeOf(config: DataPlaneConfig, suite: CryptoSuite, env: Record<string, string | undefined> = process.env): { columns: DekWrapper; handles: DekWrapper } {
  if (config.envelope !== undefined) return config.envelope;
  if (env.NODE_ENV !== 'test') throw new Error('envelope KEKs are required (Transit guling-tenant-<id>, guling-handles-<id>)');
  const dir = env.GULING_TEST_KEK_DIR ?? join(tmpdir(), 'guling-test-kek');
  if (suite.columnAlg === 2) {
    // Spec 021: the software SM provider over files; the data plane reads the columns KEK and creates its handles KEK.
    const provider = new SoftSmProvider({ kv: new FileKv(dir), creates: ['handles'] });
    return { columns: new ProviderDekWrapper(provider, 'columns'), handles: new ProviderDekWrapper(provider, 'handles') };
  }
  return { columns: new FileDekWrapper(dir, 'columns'), handles: new FileDekWrapper(dir, 'handles') };
}

/** The handle master key (`platform/data-plane/handles` field `masterKey`): 64 hex characters. Anything else refuses to start. */
export function parseHandleMasterKey(text: string): Buffer {
  const hex = text.trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the handle master key must be 64 lowercase hex characters (32 bytes)');
  return Buffer.from(hex, 'hex');
}


export function auditSinkWithLog(db: Database, log: (e: Record<string, unknown>) => void): AuditSink {
  const sink = new PgAuditSink(db);
  return {
    async record(e) {
      try {
        await sink.record(e);
      } catch (error) {
        log({ level: 'warn', event: 'audit.write-failed', auditType: e.type, tenantId: e.tenantId });
        throw error;
      }
    },
  };
}

/** Spec 023 AC18 (M3, test-only): records the runner → data plane raw results (the leak run's positive control). */
export function recordingInvoker(inner: DataInvoker, record: (e: Record<string, unknown>) => void): DataInvoker {
  return {
    toolsLive: (target) => inner.toolsLive(target),
    call: async (target, tool, args, meta) => {
      const r = await inner.call(target, tool, args, meta);
      try {
        record({ kind: 'runner-result', tenantId: target.tenantId, tool, body: JSON.stringify(r) });
      } catch {
        // A recorder failure never affects the call.
      }
      return r;
    },
  };
}

export function composeDataPlane(config: DataPlaneConfig, log: (e: Record<string, unknown>) => void = () => undefined, overrides: { guard?: InputGuard; audit?: (db: Database) => AuditSink } = {}) {
  const db = new Database(config.db);
  const audit = overrides.audit?.(db) ?? auditSinkWithLog(db, log);
  const suite = config.suite ?? suiteFromEnv(process.env);
  const credentials = new CredentialService(new PgCredentialStore(db), suite);
  const tenancy = new TenancyService({ repo: new PgTenancyRepo(db), sessions: new WebSessionService(new PgWebSessionStore(db), undefined, suite), credentials, audit, tx: db, suite });
  // Spec 021 AC11: EdDSA (intl) or SM2SM3 (sm), fixed by the suite on both sides.
  const signer = serviceTokenSignerFromPem(suite, DATA_PLANE_KID, config.signingKeyPem, servicePublicPem(config.signingKeyPem));
  const serverVerifier = serviceTokenSignerFromPem(suite, SERVER_KID, undefined, config.serverPublicKeyPem);
  const reviewClient = config.review === undefined ? undefined : new ReviewClient({ url: config.review.url, signer });
  const reviewDeadlineMs = config.review?.deadlineMs ?? 15_000;
  const catalog = new RegistryCatalog({ connectors: validateRegistrations(config.connectors), signer, rpc: (url, token, method, params) => mcpRpc(url, token, method, params, 10_000), log, guard: { internalDomains: config.internalDomains ?? [] }, ...(reviewClient === undefined ? {} : { review: (units: string[]) => reviewClient.reviewMetadata(units, reviewDeadlineMs) }) });
  const gateway = new ServerGateway({ baseUrl: config.serverInternalUrl, signer });
  // Spec 021 AC5: scheme 2 only under sm (intl refuses a tenant pinned to scheme 2).
  const keyring = new HandleKeyring(config.handleMasterKey, verifiersFor(suite).handleSchemes);
  // Spec 020: columns series — never created here (the server creates it); handles series — only the data plane.
  const envelope = envelopeOf(config, suite);
  const dekStore = new PgDekStore(db);
  const columnKeys = new TenantKeyring({ purpose: 'columns', store: dekStore, wrapper: envelope.columns, canCreate: false, checkTenantStatus: true, log, suite });
  const handleKeys = new TenantKeyring({ purpose: 'handles', store: dekStore, wrapper: envelope.handles, canCreate: true, checkTenantStatus: true, log, suite });
  const handleStore = new PgHandleStore(db);
  const handles = new HandleService({ keyring, deks: handleKeys, store: handleStore, log });
  // Spec 038 design 5: plugin catalog and invoker (only with configured runners).
  const runnerUrls = new Map((config.plugins?.runners ?? []).map((r) => [r.id, r.mcp]));
  const catalogSource = new PgPluginCatalogSource(db);
  const pluginCatalog = config.plugins === undefined ? undefined : new PluginCatalog({
    source: () => catalogSource.assignments(),
    markAnomalous: (runnerId, instance) => catalogSource.markAnomalous(runnerId, instance),
    runnerUrl: (id) => runnerUrls.get(id),
    signer,
    manifestHash: suite.hash,
    rpc: (url, token, method, params, timeoutMs, limit) => mcpRpc(url, token, method, params, timeoutMs, limit),
    guard: { internalDomains: config.internalDomains ?? [] },
    log,
  });
  const pluginInvoker = pluginCatalog === undefined ? undefined : new PluginInvoker({
    catalog: pluginCatalog,
    signer,
    rpc: (url, token, method, params, timeoutMs, limit, abort) => mcpRpc(url, token, method, params, timeoutMs, limit, abort),
    supervisors: new Map((config.plugins?.supervisors ?? []).map((s) => [s.runnerId, new HttpSupervisorClient(s.url, s.key)])),
    audit,
    log,
  });
  const connectorInvoker = routingInvoker(new HttpConnectorInvoker({ catalog, signer }), pluginInvoker);
  // One bus per MCP listener, identical but for the listener class its context source enforces (spec 038 design 8).
  const contexts = new PgToolContextSource(db);
  const contextsFor = (listener: ListenerClass) => listenerContexts(contexts, listener, audit, log);
  const spaceConfigs = new PgSpaceConfigStore(db);
  // Spec 040 AC13: the effective plugin set decides `egress-flag-stale` (a source error counts as executable).
  const executable = config.pluginFixtures === undefined ? undefined : new PluginSetExecutable({
    source: new FixturePluginSet({ assignmentsPath: config.pluginFixtures.assignmentsPath, manifestPath: config.pluginFixtures.manifestPath, files: { read: (p) => readFileSync(p, 'utf8'), mtime: (p) => statSync(p).mtimeMs } }),
    localTools: async (tenantId, spaceId) => localToolsOf((await spaceConfigs.read(tenantId, spaceId))?.raw ?? {}),
    // No sticky part here: the instance's own `executable_since_rebuild` comes with the tool context (auth_tool_context).
  });
  // Spec 044: rate limit and denial throttle (personal and authoring buses), the data gateway (personal bus only).
  const dg = config.dataGateway;
  if ((config.mcpPersonal !== undefined || config.mcpAuthoring !== undefined) && config.dgate === undefined) throw new Error('the personal and authoring listeners need the rate limit configuration (DATA_GATEWAY_VALKEY)');
  const dgate = config.dgate === undefined ? undefined : new DgateClient(config.dgate.valkey);
  const rateLimiter = config.dgate === undefined || dgate === undefined ? undefined : new ValkeyRateLimiter(dgate, { rpm: config.dgate.rpm, perTurn: config.dgate.perTurn });
  // Security review L7: claims per replica (container hostname).
  const denialThrottle = dgate === undefined ? undefined : new ValkeyDenialThrottle(dgate, Date.now, replicaIdOf(hostname()));
  const claimsSigner = config.claimsKeyPem === undefined ? undefined : Ed25519TokenSigner.fromPem('data-claims', config.claimsKeyPem, servicePublicPem(config.claimsKeyPem));
  // Spec 023 AC18 (M3): the leak run's recorder; any setting outside the compose-dev isolation profile refuses to start.
  const recordFile = testRecorderFile(process.env);
  const record = recordFile === undefined ? undefined : (e: Record<string, unknown>) => appendFileSync(recordFile, `${JSON.stringify(e)}\n`);
  if (recordFile !== undefined) log({ level: 'warn', event: 'test-recorder.enabled', file: recordFile });
  const runnerClient = dg === undefined ? undefined : new DataRunnerClient({ runners: dg.runners, tls: dg.tls, signer, timeoutMs: dg.callTimeoutMs });
  const dataGateway = dg === undefined ? undefined : {
    mounts: new PgDataMountSource(db),
    invoker: record === undefined ? runnerClient! : recordingInvoker(runnerClient!, record),
    formats: dg.formats,
    maxChars: dg.maxChars,
    toolHash: suite.hash,
    ...(claimsSigner === undefined ? {} : { claims: (c: Record<string, unknown>) => claimsSigner.sign({ ...c, sub: 'data-plane', typ: 'data-claims', aud: String(c.aud) }, 60) }),
  };
  const usage = new PgConnectorUsageStore(db);
  const kbSearch = new PgKbAgentSearch(db);
  const lakeTelemetry = new LakeTelemetry({ log });
  // Spec 024: one ledger and one epoch per process (a restart makes served executors unverifiable, H1); the backends file
  // judges whether an execution model is in the domain (read failure refuses to start).
  const backends = config.backends ?? serverModelBackends(process.env, (f) => readFileSync(f, 'utf8')) ?? new Map<string, { egress: boolean }>();
  const executorLedger = new ExecutorLedger();
  const ledgerEpoch = newLedgerEpoch();
  const executors = { gateway, ledgerStore: new PgExecutorLedgerStore(db), ledger: executorLedger, epoch: ledgerEpoch };
  const inputGuard: InputGuard = overrides.guard ?? (reviewClient === undefined ? createRuleInputGuard({ internalDomains: config.internalDomains ?? [] }) : createSupervisedInputGuard({ rules: { internalDomains: config.internalDomains ?? [] }, review: reviewClient.review, deadlineMs: reviewDeadlineMs }));
  const sealService = new ExecutorSealService({ store: new PgExecutorSealStore(db), ledger: executorLedger, epoch: ledgerEpoch, guard: inputGuard, formats: compileFormats(config.identifierFormats ?? []), backends, audit, l3FreeTextToEgressParent: ACCESS_POLICY.l3FreeTextToEgressParent, log });
  // Spec 024 AC26: executors reach the data gateway on the production listener (same limits as personal sessions).
  const toolFreeSessions = new PgToolFreeSessions(db);
  const busFor = (listener: ListenerClass, scoped = contextsFor(listener)) => new ToolBusService({
    ...((listener === 'personal' || listener === 'authoring' || listener === 'production') && rateLimiter !== undefined ? { rateLimiter, denialThrottle } : {}),
    ...((listener === 'personal' || listener === 'production') && dataGateway !== undefined ? { data: dataGateway } : {}),
    ...(executable === undefined ? {} : { executable }),
    contexts: scoped,
    credentials,
    tenancy,
    // Spec 057 P0-3 (security review H1): activity summary sessions call no tool.
    toolFreeSession: (tenantId: string, sessionId: string) => toolFreeSessions.isToolFree(tenantId, sessionId),
    sessions: new PgDataPlaneSessionReader(db),
    configs: new PgSpaceConfigStore(db),
    catalog,
    connectors: connectorInvoker,
    ...(pluginCatalog === undefined ? {} : { plugins: pluginCatalog }),
    approvals: gateway,
    events: gateway,
    writes: new PgToolWriteStore(db, new ColumnCrypto(columnKeys, db)),
    // Spec 020 AC7: no usable columns DEK (the data plane never creates one) → the approved write is refused, alerted.
    writeCryptoGate: async (tenantId) => void (await columnKeys.prepare(tenantId, 1)),
    audit,
    tx: db,
    log,
    handles,
    guard: inputGuard,
    // Spec 024: executors on the production listener (the executor pool reaches it on the kernel network) and delegation
    // from personal and space sessions; every bus judges domain with the same backends file.
    backends,
    ...(listener === 'production' || listener === 'personal' ? { executors } : {}),
    // Slow path (write execution) only; tool calls get break-glass from auth_tool_context. No `pdp` here: production
    // uses the rule PDP over ACCESS_POLICY (ADR-0022; composition.test.ts asserts it).
    breakGlass: new PgBreakGlassStore(db),
    // Spec 056 P1: the built-in kb_search reads the session's own space knowledge base (column grants, migration 0065).
    knowledge: kbSearch,
    // Spec 027 AC9 / AC16: daily caps of statistical connectors and the lake metrics (in-process until 4.7).
    usage,
    observe: (o) => lakeTelemetry.observe(o),
  });
  const bus = busFor('production');
  // Spec 023: handle reveal — the rule PDP and the policy's reveal rule only (no injected PDP, as for the bus).
  const budgetStore = new PgRevealBudgetStore(db);
  const revealLimiter = new RevealLimiter({ store: budgetStore });
  const revealService = new RevealService({
    contexts: new PgRevealContextSource(db),
    writes: new PgPendingWriteSource(db, new PgToolWriteStore(db, new ColumnCrypto(columnKeys, db))),
    store: handleStore,
    handles,
    tools: (tenantId, spaceId, connector, tool) => {
      const base = catalog.get(`${connector}_${tool}`);
      if (base !== undefined) return base.connector === connector && base.tool === tool ? base : undefined;
      return pluginCatalog?.entries({ tenantId, spaceId, pluginDrafts: null }).find((t) => t.connector === connector && t.tool === tool && t.plugin?.trial !== true);
    },
    dataTools: new PgRevealDataToolSource(db),
    humanTurns: new PgHumanTurnSource(db),
    limiter: revealLimiter,
    audit,
    log,
  });
  let revealReady = false;
  let revealMaintenance: NodeJS.Timeout | undefined;
  const busNonprod = config.mcpNonprod === undefined ? undefined : busFor('nonprod');
  const personalContexts = contextsFor('personal');
  const busPersonal = config.mcpPersonal === undefined ? undefined : busFor('personal', personalContexts);
  const authoringContexts = contextsFor('authoring');
  const busAuthoring = config.mcpAuthoring === undefined ? undefined : busFor('authoring', authoringContexts);
  let listeners: Listening[] = [];
  let sweeper: NodeJS.Timeout | undefined;
  return {
    db,
    bus,
    handleKeys,
    columnKeys,
    catalog,
    pluginCatalog,
    signer,
    lakeTelemetry,
    revealService,
    async start(): Promise<{ mcp: Listening; mcpNonprod?: Listening; internal: Listening }> {
      // A master key other than the registered one would make every existing handle unresolvable: refuse to start.
      // Spec 021 AC10: under sm both schemes' fingerprints are registered (scheme 1 tenants keep their handles).
      const keyRegistry = new PgHandleKeyRegistry(db);
      for (const scheme of suite.handleScheme === 2 ? ([1, 2] as const) : ([1] as const)) {
        if (!(await keyRegistry.check(scheme, keyring.fingerprint(scheme)))) {
          log({ level: 'fatal', event: 'handle.key-mismatch', scheme });
          throw new Error('handle master key does not match the registered fingerprint');
        }
      }
      await catalog.refresh();
      catalog.start();
      if (pluginCatalog !== undefined) {
        await pluginCatalog.refresh();
        pluginCatalog.start();
      }
      // Spec 024 AC26: data mount paths on the production listener for executor credentials only (the bus re-checks).
      const productionContexts = contextsFor('production');
      const executorDataMounts = dataGateway === undefined ? undefined : async (credential: string, instanceId: string) => {
        const hash = credentials.hashOf(credential);
        if (hash === undefined) return false;
        const found = await productionContexts.lookup(hash);
        return found !== undefined && found.ctx.instanceId === instanceId && found.ctx.parentSessionId !== null && found.instanceClass === 'executor' && found.executor != null;
      };
      const mcp = await listenMcp(bus, config.mcp.port, config.mcp.host, executorDataMounts === undefined ? {} : { executorDataMounts });
      const mcpNonprod = busNonprod === undefined ? undefined : await listenMcp(busNonprod, config.mcpNonprod!.port, config.mcpNonprod!.host);
      // Spec 023 AC9 (M3): rebuild the reveal budget mirrors before serving reveals; a failure keeps the route at 503.
      try {
        await revealLimiter.rebuildAll(await budgetStore.tenants());
        revealReady = true;
      } catch {
        log({ level: 'alert', event: 'handle.reveal-budget-rebuild-failed' });
      }
      revealMaintenance = setInterval(() => {
        void (async () => {
          const tenants = await budgetStore.tenants();
          if (!revealReady) {
            await revealLimiter.rebuildAll(tenants);
            revealReady = true;
          }
          await revealLimiter.purge(tenants);
        })().catch(() => log({ level: 'alert', event: 'handle.reveal-maintenance-failed' }));
      }, 10 * 60_000);
      revealMaintenance.unref();
      const internal = await listenInternal({ bus, verifier: serverVerifier, handleKeys, log, executors: { seal: sealService, ledger: executorLedger }, ...(pluginCatalog === undefined ? {} : { plugins: pluginCatalog }), reveal: { service: revealService, limiter: revealLimiter, hash: suite.hash, ready: () => revealReady } }, config.internal.port, config.internal.host);
      const personal: Listening[] = [];
      if (busPersonal !== undefined) {
        const p = config.mcpPersonal!;
        const registry = new CachedHostRegistry(new PgHostRegistry(db));
        const nonces = new ValkeyNonceStore(p.valkey);
        for (const host of p.bind) personal.push(await listenMcpPersonal(busPersonal, { host, port: p.port, tls: p.tls, hosts: p.hosts, contexts: personalContexts, registry, nonces, audit, log, dataMounts: 'serve', stampVersions: verifiersFor(suite).stampVersions, ...(record === undefined ? {} : { record }) }));
      }
      if (busAuthoring !== undefined) {
        const a = config.mcpAuthoring!;
        const registry = new CachedHostRegistry(new PgHostRegistry(db));
        const nonces = new ValkeyNonceStore(a.valkey);
        for (const host of a.bind) personal.push(await listenMcpPersonal(busAuthoring, { host, port: a.port, tls: a.tls, hosts: a.hosts, hostClasses: ['personal-nonprod'], contexts: authoringContexts, registry, nonces, audit, log, dataMounts: 'refuse', stampVersions: verifiersFor(suite).stampVersions }));
      }
      listeners = [mcp, ...(mcpNonprod === undefined ? [] : [mcpNonprod]), ...personal, internal];
      // Spec 044 security L3: the denial throttle's sweeper (every 30 s; summaries retried until written).
      if (denialThrottle !== undefined) {
        const buses = [busPersonal, busAuthoring].filter((b): b is ToolBusService => b !== undefined);
        sweeper = setInterval(() => {
          // One bus drains (the counters are shared); the others have nothing pending.
          void buses[0]?.drainDenials().catch(() => log({ level: 'alert', event: 'data.throttle-drain-failed' }));
        }, 30_000);
        sweeper.unref();
      }
      return { mcp, ...(mcpNonprod === undefined ? {} : { mcpNonprod }), internal };
    },
    async close(): Promise<void> {
      if (sweeper !== undefined) clearInterval(sweeper);
      if (revealMaintenance !== undefined) clearInterval(revealMaintenance);
      dgate?.close();
      catalog.stop();
      pluginCatalog?.stop();
      for (const l of listeners) await l.close();
      await db.close();
    },
  };
}
