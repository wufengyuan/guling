// Spec 044 data plane test helper (in process): a ToolBusService with the data gateway wired to stand-ins — the session's
// data mount and confirmed catalog (as auth_data_mount / data_tool_catalog return them), a runner that counts calls, the
// shared Valkey stand-in (rate limit and denial throttle), handles, and an audit sink that can fail per type.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { HandleKeyring, testSuite } from '@guling/crypto';
import {
  compileFormats, CredentialService, ExecutorLedger, HandleService, TenantKeyring, ToolBusService, dataPlugins,
  type AuditEvent, type DataMountContext, type ExecutorContext, type DisclosureWrite, type InputGuard, type ExecutableContentSource, type HandleRow, type HandleStore, type ToolContext,
} from '@guling/core';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { MemoryDekStore, MemoryDekWrapper } from '../../../packages/core/test/envelope-fakes.ts';
import { ASK_USER } from '../src/catalog.ts';
import { listenerContexts } from '../src/listener-class.ts';
import { ValkeyDenialThrottle, ValkeyRateLimiter } from '../src/rate-limit.ts';
import { fakeValkey } from './fake-valkey.ts';

export const T = '11111111-1111-4111-8111-111111111111';
export const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const SPACE = '33333333-3333-4333-8333-333333333333';
export const SESSION = '44444444-4444-4444-8444-444444444444';
export const INSTANCE = 'pi-personal-0001';
export const INSTALL = '55555555-5555-4555-8555-555555555555';
export const SHA = 'a'.repeat(64);
export const SERVER = 'synth';
export const MOUNT = dataPlugins.mountIdOf(INSTALL, SERVER);
export const SANDBOX = dataPlugins.sandboxKeyOf(INSTALL, SHA, SERVER);
/** Spec 024 batch B: the executor tier's sandbox of the same server (AC28). */
export const EXEC_SANDBOX = dataPlugins.sandboxKeyOf(INSTALL, SHA, SERVER, 'executor');
export const PARENT = '88888888-8888-4888-8888-888888888888';
export const EXEC_ID = '99999999-9999-4999-8999-999999999999';
export const POOL_INSTANCE = 'g1111-exec-0001';
export const EPOCH = 'e'.repeat(32);

export class MemoryHandles implements HandleStore {
  rows = new Map<string, HandleRow>();
  /** Spec 023 AC15: disclosure writes (a second statement, after the audit; security review L1). */
  written: DisclosureWrite[] = [];
  /** intl: every tenant is pinned to scheme 1 (spec 021 AC10). */
  async scheme() {
    return 1 as const;
  }
  async disclose(_d: string, d: DisclosureWrite) {
    this.written.push(d);
  }
  async save(tenantId: string, rows: HandleRow[]) {
    const existing: HandleRow[] = [];
    const inserted: string[] = [];
    for (const r of rows) {
      const k = `${tenantId}:${r.handle}`;
      const f = this.rows.get(k);
      if (f === undefined) {
        this.rows.set(k, r);
        inserted.push(r.handle);
      } else existing.push(f);
    }
    return { existing, inserted };
  }
  async load(tenantId: string, handles: string[]) {
    return handles.flatMap((h) => {
      const r = this.rows.get(`${tenantId}:${h}`);
      return r ? [r] : [];
    });
  }
}

type Decl = dataPlugins.DataToolDecl;
export const DECLS: Record<string, Decl> = {
  count_by_ward: { name: 'count_by_ward', kind: 'read', level: 'L1', purposes: ['clinical', 'qc_audit', 'research'], scopeSupport: 'none', resultFormat: 'json-text' },
  list_ward_patients: { name: 'list_ward_patients', kind: 'read', level: 'L2', purposes: ['clinical'], identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' },
  get_observations: { name: 'get_observations', kind: 'read', level: 'L2', purposes: ['clinical'], handleParams: { patient: 'patient' }, scopeSupport: 'none', resultFormat: 'structured' },
  export_cohort: { name: 'export_cohort', kind: 'read', level: 'L3', purposes: ['research'], scopeSupport: 'none', resultFormat: 'structured' },
  /** Spec 024 batch B: a confirmed-L3 tool (clinical, so the purpose's domainMaxLevel is L3). */
  patient_names: { name: 'patient_names', kind: 'read', level: 'L3', purposes: ['clinical'], fieldLevels: { 'rows[].name': 'L3', 'rows[].bed': 'L2' }, identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' },
  my_notes: { name: 'my_notes', kind: 'read', level: 'L1', purposes: ['clinical'], scopeSupport: 'claims', resultFormat: 'structured' },
};
const observed = (name: string): dataPlugins.ObservedTool => ({ name, description: `合成工具 ${name}`, inputSchema: { type: 'object', properties: {} } });

export interface DataBusOptions {
  ctx?: Partial<ToolContext>;
  listener?: 'personal' | 'authoring' | 'production';
  /** Spec 024 batch B: an executor credential on an executor-pool instance (production listener). */
  executor?: Partial<ExecutorContext>;
  backends?: Map<string, { egress: boolean }>;
  markServed?: (epoch: string) => string | undefined;
  ledger?: ExecutorLedger;
  mount?: Partial<DataMountContext> | null;
  /** Confirmations (default: the declaration itself) per tool; absent tool names are not confirmed. */
  confirmed?: Record<string, Partial<dataPlugins.Confirmation> | undefined>;
  /** Tool names the running server lists, and per-name signature overrides. */
  live?: string[];
  liveSignature?: Record<string, string>;
  result?: (tool: string, args: Record<string, unknown>) => dataPlugins.RawDataResult;
  /** The runner refuses the call with `credential-leak` (it saw a credential echo). */
  leak?: boolean;
  executable?: ExecutableContentSource;
  failAudit?: Set<string>;
  valkey?: ReturnType<typeof fakeValkey>;
  now?: () => number;
  claims?: (c: Record<string, unknown>) => string;
  /** Spec 022 AC13: another input guard (the supervised one). */
  guard?: InputGuard;
  /** Spec 022 review L8: the catalog row's stored definition, changed without changing its confirmed signature. */
  catalogObserved?: Record<string, dataPlugins.ObservedTool>;
  /** Spec 056 P1: each tool's role rule as data_tool_catalog returns it (absent: null, no rule; any value passes through). */
  toolRoles?: Record<string, unknown>;
}

export async function dataBus(o: DataBusOptions = {}) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const ex = o.executor === undefined ? undefined : { id: EXEC_ID, tools: null, model: 'local-exec', modelEgress: false, modelBackend: 'local', l3Served: false, ledgerEpoch: null, ...o.executor };
  const instanceId = ex === undefined ? INSTANCE : POOL_INSTANCE;
  const credential = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId, parentSessionId: ex === undefined ? null : PARENT });
  const ledger = o.ledger ?? new ExecutorLedger();
  const marks: string[] = [];
  const audits: AuditEvent[] = [];
  const runnerCalls: { tool: string; args: Record<string, unknown>; claims?: string; sandboxKey?: string }[] = [];
  const catalogReads: number[] = [];
  const leakReports: string[] = [];
  const mount: DataMountContext | undefined = o.mount === null ? undefined : {
    tenantId: T, sessionId: SESSION, instanceId, spaceId: SPACE, installId: INSTALL, entryId: '66666666-6666-4666-8666-666666666666', versionSource: 'tenant',
    versionId: '77777777-7777-4777-8777-777777777777', archiveSha256: SHA, server: SERVER, kernelVersion: '0.2.2-rc.1', sandboxKey: ex === undefined ? SANDBOX : EXEC_SANDBOX, runnerId: 'data-runner-t1',
    ceilingRoles: null, roles: null, generation: 1, refusal: null, ...o.mount,
  };
  const holder: { mount: DataMountContext | undefined } = { mount };
  const confirmedOf = o.confirmed ?? Object.fromEntries(Object.keys(DECLS).filter((n) => n !== 'export_cohort' && n !== 'patient_names').map((n) => [n, {}]));
  const live = new Set(o.live ?? Object.keys(DECLS));
  const sigOf = (n: string) => o.liveSignature?.[n] ?? dataPlugins.toolSignature(observed(n), testSuite().hash);
  const valkey = o.valkey ?? fakeValkey();
  const now = o.now ?? Date.now;
  const keyring = new HandleKeyring(randomBytes(32));
  const deks = new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: false });
  const handleStore = new MemoryHandles();
  const handles = new HandleService({ keyring, deks, store: handleStore, log: () => undefined });
  const listener = o.listener ?? (ex === undefined ? 'personal' : 'production');
  const audit = { record: (e: AuditEvent) => (o.failAudit?.has(e.type) ? Promise.reject(new Error('audit down (test)')) : void audits.push(e)) };
  const bus = new ToolBusService({
    contexts: listenerContexts({
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId, parentSessionId: ex === undefined ? null : PARENT },
        purpose: 'clinical', spaceRoles: ['doctor'], config: { toolAllowlist: { doctor: [] }, defaultScope: 'space' }, regularMember: true, presetKind: null, instanceTrial: false,
        ...(ex === undefined
          ? { instanceClass: listener, hostId: 'runtime-dsh-p1', domainOnly: true, turnActive: true, kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), turnStartedAt: 1_700_000_000_000 }
          : { instanceClass: 'executor', executor: ex, turnOrigin: null, evaluation: false }),
        ...(listener === 'authoring' ? { sessionKind: 'authoring' } : {}),
        ...o.ctx,
      } as ToolContext),
    }, listener, audit, () => undefined),
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: async () => ({ raw: {} }) as never },
    catalog: { list: () => [ASK_USER], get: (n) => (n === ASK_USER.name ? ASK_USER : undefined) },
    connectors: { call: async () => ({ structured: { ok: true }, text: '' }) },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: { insert: async () => undefined, get: async () => undefined, transition: async () => false },
    audit,
    tx: { inTenant: async (_t, fn) => fn() },
    handles,
    backends: o.backends ?? new Map([['local', { egress: false }], ['cloud', { egress: true }]]),
    executors: {
      gateway: { create: async () => ({ number: 1 }) },
      ledgerStore: { markServed: async (_t, _id, epoch) => (marks.push(epoch), o.markServed ? o.markServed(epoch) : epoch), markUnverifiable: async () => undefined },
      ledger,
      epoch: EPOCH,
    },
    ...(o.guard === undefined ? {} : { guard: o.guard }),
    ...(o.executable === undefined ? {} : { executable: o.executable }),
    rateLimiter: new ValkeyRateLimiter(valkey, { rpm: 60, perTurn: 200, now }),
    denialThrottle: new ValkeyDenialThrottle(valkey, now),
    data: {
      formats: compileFormats([{ name: 'mrn', pattern: 'ZY\\d{8}' }]),
      maxChars: 8000,
      ...(o.claims === undefined ? {} : { claims: o.claims }),
      mounts: {
        mount: async (_h, id) => (id === MOUNT ? holder.mount : undefined),
        reportLeak: async (_h, id) => (leakReports.push(id), id === MOUNT),
        catalog: async (_h, id, m) => {
          catalogReads.push(m.generation);
          if (id !== MOUNT) return { generation: m.generation, tools: [] };
          const tools = Object.entries(confirmedOf).filter(([, c]) => c !== undefined).map(([n, c]) => {
            const decl = DECLS[n]!;
            const confirmation = { level: decl.level, purposes: decl.purposes, scopeSupport: decl.scopeSupport, ...(decl.identifiers ? { identifiers: decl.identifiers } : {}), ...(decl.handleParams ? { handleParams: decl.handleParams } : {}), ...(decl.fieldLevels ? { fieldLevels: decl.fieldLevels } : {}), ...c } as dataPlugins.Confirmation;
            return dataPlugins.toolDescriptorOf(decl, confirmation, { installId: m.installId, archiveSha256: m.archiveSha256, server: m.server, mountId: id, sandboxKey: m.sandboxKey ?? '', runnerId: m.runnerId ?? '', observed: o.catalogObserved?.[n] ?? observed(n), signature: dataPlugins.toolSignature(observed(n), testSuite().hash), toolRoles: (o.toolRoles !== undefined && Object.hasOwn(o.toolRoles, n) ? o.toolRoles[n] : null) as string[] | null });
          });
          return { generation: m.generation, tools };
        },
      },
      invoker: {
        call: async (target, tool, args, meta) => {
          runnerCalls.push({ tool, args, sandboxKey: target.sandboxKey, ...(meta.claims === undefined ? {} : { claims: meta.claims }) });
          if (o.leak === true) throw new dataPlugins.DataInvokerError('credential-leak');
          return o.result?.(tool, args) ?? { content: [{ type: 'text', text: '{"ward":"W1","count":3}' }], isError: false };
        },
        toolsLive: async () => [...live].map((n) => ({ ...observed(n), signatureSha256: sigOf(n), tooLarge: false })),
      },
    },
  });
  return {
    bus, credential, audits, runnerCalls, catalogReads, leakReports, mount, valkey, handles, handleStore, ledger, marks, instanceId, executor: ex,
    /** Spec 024 batch B: the mount as auth_data_mount answers now (undefined: revoked / gone). */
    setMount: (m: DataMountContext | undefined) => void (holder.mount = m),
    call: (tool: string, args: Record<string, unknown> = {}, mountId = MOUNT) => bus.callData(instanceId, credential, mountId, tool, args),
    list: (mountId = MOUNT) => bus.visibleDataTools(instanceId, credential, mountId),
    reasons: (type = 'data.called') => audits.filter((a) => a.type === type).map((a) => (a.after as { reason: string }).reason),
  };
}
