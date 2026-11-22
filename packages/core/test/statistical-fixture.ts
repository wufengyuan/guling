// Spec 027: a tool bus over the fast path (context source) with a statistical connector `lake` and a plain one `his`.
import { CredentialService, MemoryConnectorUsageStore, ToolBusService, type AuditEvent, type ConnectorClaims, type ConnectorResult, type ConnectorUsageStore, type ToolContext, type ToolDescriptor } from '../src/index.ts';
import { testSuite } from '@guling/crypto';
import { MemoryCredentialStore } from './fakes.ts';

export const T = '11111111-1111-4111-8111-111111111111';
export const SPACE = '33333333-3333-4333-8333-333333333333';
export const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const SESSION = '55555555-5555-4555-8555-555555555555';
export const INSTANCE = 'g1111-inst-1';

export const ADMISSION: ToolDescriptor = {
  name: 'lake_admission_stats', connector: 'lake', tool: 'admission_stats', title: '入院统计', kind: 'read', level: 'L1', statistical: true, revision: 'syn-1',
  aggregate: { cells: 'cells', count: 'n', grid: [{ key: 'ward', values: ['C3', 'R2', 'E5'], collapsedBy: 'ward' }, { key: 'month', months: ['from', 'to'] }], totals: ['total'], minCell: 10, base: 5 },
  inputParams: ['from', 'to', 'ward', 'dx_group'],
};
export const LOS: ToolDescriptor = {
  name: 'lake_los_stats', connector: 'lake', tool: 'los_stats', title: '住院日', kind: 'read', level: 'L1', statistical: true, revision: 'syn-1',
  aggregate: { cells: 'cells', count: 'n', grid: [{ key: 'dxGroup', values: ['a', 'b'] }, { key: 'ageBand', values: ['18-39', '40-59'] }], metrics: ['avgLos'], totals: ['total'], minCell: 10, base: 5 },
  inputParams: ['from', 'to', 'sex'],
};
export const ICD: ToolDescriptor = { name: 'lake_icd_lookup', connector: 'lake', tool: 'icd_lookup', title: '字典', kind: 'read', level: 'L0', statistical: true, revision: 'syn-1', inputParams: ['prefix'] };
export const ENCOUNTERS: ToolDescriptor = {
  name: 'lake_encounter_list', connector: 'lake', tool: 'encounter_list', title: '就诊', kind: 'read', level: 'L3', statistical: true, revision: 'syn-1',
  fieldLevels: { 'rows[].name': 'L3', 'rows[].ward': 'L2', truncated: 'L2' }, identifiers: { 'rows[].patient': 'patient' },
  inputParams: ['ward', 'from', 'to', 'dx_group'],
};
/** A grid under a dotted path (`data.cells`, `data.total`): intermediate levels are checked too (security H1). */
export const NESTED: ToolDescriptor = {
  name: 'lake_nested_stats', connector: 'lake', tool: 'nested_stats', title: '嵌套', kind: 'read', level: 'L1', statistical: true,
  aggregate: { cells: 'data.cells', count: 'n', grid: [{ key: 'sex', values: ['男', '女'] }], totals: ['data.total'], minCell: 10, base: 5 },
  inputParams: [],
};
export const WARDS: ToolDescriptor = { name: 'his_ward_list', connector: 'his', tool: 'ward_list', title: '病区', kind: 'read', level: 'L1' };
export const ALL = [ADMISSION, LOS, ICD, ENCOUNTERS, NESTED, WARDS];

const refuse = () => Promise.reject(new Error('not used: the context source answers'));

export interface Fixture {
  bus: ToolBusService;
  call(tool: string, args?: Record<string, unknown>): ReturnType<ToolBusService['call']>;
  list(): Promise<string[]>;
  audits: AuditEvent[];
  calls: { tool: string; args: unknown; claims: ConnectorClaims }[];
  logs: Record<string, unknown>[];
  observed: Record<string, unknown>[];
  usage: MemoryConnectorUsageStore;
  ctx: Partial<ToolContext>;
}

export async function statisticalBus(over: { connector?: (tool: string, claims: ConnectorClaims, args: Record<string, unknown>) => ConnectorResult | Promise<ConnectorResult>; ctx?: Partial<ToolContext>; usage?: ConnectorUsageStore | null; lostNarrowCap?: number } = {}): Promise<Fixture> {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const credential = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null });
  const audits: AuditEvent[] = [];
  const calls: Fixture['calls'] = [];
  const logs: Record<string, unknown>[] = [];
  const observed: Record<string, unknown>[] = [];
  const usage = new MemoryConnectorUsageStore();
  const ctx: Partial<ToolContext> = { purpose: 'clinical', instanceClass: 'space', evaluation: false, instanceTrial: false, ...over.ctx };
  const bus = new ToolBusService({
    contexts: {
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null },
        purpose: 'clinical',
        spaceRoles: ['member'],
        config: { toolAllowlist: { member: ALL.map((t) => t.name) }, defaultScope: 'space' },
        ...ctx,
      }) as ToolContext,
    },
    credentials,
    tenancy: { principal: refuse, assertCanEnterSpace: refuse } as never,
    sessions: { get: refuse },
    configs: { read: refuse },
    catalog: { list: () => ALL, get: (n) => ALL.find((t) => t.name === n) },
    connectors: {
      call: async (_c, tool, args, claims) => {
        calls.push({ tool, args, claims });
        return over.connector ? over.connector(tool, claims, args) : { structured: { ok: true }, text: '{}', sourceRole: 'L1' };
      },
    },
    approvals: { ask: refuse, requestWrite: refuse, withdraw: refuse },
    events: { emit: async () => undefined },
    writes: { insert: refuse, get: refuse, transition: refuse } as never,
    audit: { record: (e) => void audits.push(e) },
    log: (e) => void logs.push(e),
    observe: (o) => void observed.push(o as unknown as Record<string, unknown>),
    ...(over.lostNarrowCap === undefined ? {} : { lostNarrowCap: over.lostNarrowCap }),
    ...(over.usage === null ? {} : { usage: over.usage ?? usage }),
  });
  return {
    bus,
    call: (tool, args = {}) => bus.call(INSTANCE, credential, tool, args),
    list: async () => (await bus.visibleTools(INSTANCE, credential)).map((t) => t.name),
    audits,
    calls,
    logs,
    observed,
    usage,
    ctx,
  };
}

export const calledAudits = (audits: AuditEvent[]) => audits.filter((a) => a.type === 'tool.called').map((a) => a.after as Record<string, unknown>);

/** A compliant `admission_stats` answer for C3 over 2026-01..2026-02 (ward collapsed). */
export function admissionCells(over: (cell: Record<string, unknown>, i: number) => Record<string, unknown> = (c) => c): Record<string, unknown> {
  const cells = ['2026-01', '2026-02'].map((month, i) => over({ ward: 'C3', month, n: i === 0 ? 15 : null }, i));
  return { cells, total: null };
}

export function losCells(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const dxGroup of ['a', 'b']) for (const ageBand of ['18-39', '40-59']) out.push({ dxGroup, ageBand, n: 20, avgLos: 4.5 });
  return out;
}
