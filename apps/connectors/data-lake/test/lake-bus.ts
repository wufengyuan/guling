// The real tool bus pieces around the real lake connector (spec 027 design "判定正确"的装配): ToolBusService with the
// rule PDP and real redaction, an in-memory handle store and daily-cap store, RegistryCatalog (`lake` statistical,
// `l0Tools: ['icd_lookup']`), HttpConnectorInvoker, and the lake connector over a FakeLake driver.
import { HandleService, MemoryConnectorUsageStore, TenantKeyring, ToolBusService, type AuditEvent, type DisclosureWrite, type HandleRow, type HandleStore, type ToolContext, type ToolContextSource } from '@guling/core';
import { credentialHash, HandleKeyring, testSuite } from '@guling/crypto';
import { RegistryCatalog } from '@guling/data-plane/catalog';
import { HttpConnectorInvoker } from '@guling/data-plane/connectors';
import { mcpRpc } from '@guling/data-plane/rpc';
import { startTestConnector } from '@guling/mcp-kit/testing';
import type { ConnectorTool } from '@guling/mcp-kit';
import { MemoryDekStore, MemoryDekWrapper } from '../../../../packages/core/test/envelope-fakes.ts';
import { listenerContexts } from '../../../data-plane/src/listener-class.ts';
import { FakeLake, lakeFixture } from './fake-lake.ts';

export const T = '11111111-1111-4111-8111-111111111111';
export const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const INSTANCE = 'g1-inst';
export const CREDENTIAL = `gls_${'a'.repeat(43)}`;
export const LAKE_TOOLS = ['lake_icd_lookup', 'lake_admission_stats', 'lake_los_stats', 'lake_encounter_list', 'lake_discharge_notes'];

class MemoryHandles implements HandleStore {
  rows = new Map<string, HandleRow>();
  /** Spec 023 (spec 027 T011): disclosure writes, same statement as the mappings. */
  written: DisclosureWrite[] = [];
  async save(_t: string, rows: HandleRow[], disclosure?: DisclosureWrite) {
    if (disclosure !== undefined) this.written.push(disclosure);
    const existing = rows.flatMap((r) => (this.rows.has(r.handle) ? [this.rows.get(r.handle)!] : []));
    const inserted = rows.filter((r) => !this.rows.has(r.handle)).map((r) => r.handle);
    for (const r of rows) if (!this.rows.has(r.handle)) this.rows.set(r.handle, r);
    return { existing, inserted };
  }
  async load(_t: string, handles: string[]) {
    return handles.flatMap((h) => (this.rows.has(h) ? [this.rows.get(h)!] : []));
  }
  async scheme() {
    return testSuite().handleScheme;
  }
}

/** The data gateway's per-session limiter port (spec 044). */
export type BusRateLimiter = NonNullable<ConstructorParameters<typeof ToolBusService>[0]['rateLimiter']>;

const refuse = () => Promise.reject(new Error('not used: the context source answers'));

export interface LakeBus {
  bus: ToolBusService;
  driver: FakeLake;
  catalog: RegistryCatalog;
  skipped: Record<string, unknown>[];
  audits: AuditEvent[];
  logs: Record<string, unknown>[];
  usage: MemoryConnectorUsageStore;
  /** Spec 023: disclosure writes of the handle store. */
  disclosures: DisclosureWrite[];
  /** The session's context: mutate between calls. */
  ctx: Partial<ToolContext>;
  call(tool: string, args?: Record<string, unknown>): ReturnType<ToolBusService['call']>;
  list(): Promise<string[]>;
  close(): Promise<void>;
}

export async function lakeBus(over: { tenants?: unknown[]; enabled?: boolean; listener?: 'personal'; rateLimiter?: BusRateLimiter; tools?: ConnectorTool[] } = {}): Promise<LakeBus> {
  const fx = lakeFixture(over);
  const c = await startTestConnector('lake', over.tools ?? fx.tools);
  const skipped: Record<string, unknown>[] = [];
  const catalog = new RegistryCatalog({ connectors: [{ name: 'lake', url: c.url, statistical: true, l0Tools: ['icd_lookup'] }], signer: c.signer, rpc: mcpRpc, log: (e) => void skipped.push(e) });
  await catalog.refresh();
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const usage = new MemoryConnectorUsageStore();
  const handleStore = new MemoryHandles();
  const ctx: Partial<ToolContext> = { purpose: 'clinical', instanceClass: 'space', evaluation: false, instanceTrial: false, regularMember: true, config: { toolAllowlist: { member: LAKE_TOOLS }, defaultScope: 'space' } };
  const inner: ToolContextSource = {
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: 'space-1', sessionId: 'session-1', instanceId: INSTANCE, parentSessionId: null },
        purpose: 'clinical',
        spaceRoles: ['member'],
        config: {},
        ...ctx,
      }) as ToolContext,
  };
  const bus = new ToolBusService({
    // Spec 039: the personal listener's context checks when asked (personal credentials only there).
    contexts: over.listener === 'personal' ? listenerContexts(inner, 'personal', { record: (e) => void audits.push(e) }, (e) => void logs.push(e)) : inner,
    ...(over.rateLimiter === undefined ? {} : { rateLimiter: over.rateLimiter }),
    credentials: { verify: refuse, hashOf: (token: string) => credentialHash(token) } as never,
    tenancy: { principal: refuse, assertCanEnterSpace: refuse } as never,
    sessions: { get: refuse },
    configs: { read: refuse },
    catalog,
    connectors: new HttpConnectorInvoker({ catalog, signer: c.signer }),
    approvals: { ask: refuse, requestWrite: refuse, withdraw: refuse },
    events: { emit: async () => undefined },
    writes: { insert: refuse, get: refuse, transition: refuse } as never,
    audit: { record: (e) => void audits.push(e) },
    log: (e) => void logs.push(e),
    usage,
    handles: new HandleService({
      keyring: new HandleKeyring(crypto.getRandomValues(new Uint8Array(32))),
      deks: new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: true }),
      store: handleStore,
    }),
  });
  return {
    bus,
    driver: fx.driver,
    catalog,
    skipped,
    audits,
    logs,
    usage,
    disclosures: handleStore.written,
    ctx,
    call: (tool, args = {}) => bus.call(INSTANCE, CREDENTIAL, tool, args),
    list: async () => (await bus.visibleTools(INSTANCE, CREDENTIAL)).map((t) => t.name),
    close: () => c.close(),
  };
}
