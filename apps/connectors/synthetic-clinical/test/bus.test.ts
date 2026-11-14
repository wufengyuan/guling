// Spec 011 AC1/AC4/AC4b: the connector behind the real tool bus pieces (catalog intake, invoker, PEP).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolBusService, type AuditEvent, type Purpose } from '@guling/core';
import { RegistryCatalog } from '@guling/data-plane/catalog';
import { HttpConnectorInvoker } from '@guling/data-plane/connectors';
import { mcpRpc } from '@guling/data-plane/rpc';
import { startTestConnector } from '@guling/mcp-kit/testing';
import { generate } from '../src/data.ts';
import { DraftStore, synthTools } from '../src/tools.ts';

const T = '11111111-1111-4111-8111-111111111111';
const INSTANCE = 'g1-inst';
const CREDENTIAL = `gls_${'a'.repeat(43)}`;
const TOOLS = ['ward_census', 'patient_search', 'lab_results', 'medication_orders', 'vital_signs', 'order_draft'].map((t) => `synth_${t}`);
const drafts = new DraftStore();
const refuse = () => Promise.reject(new Error('not used: the context source answers'));
const longest = (n: number, ch: string) => ch.repeat(n);
let c: Awaited<ReturnType<typeof startTestConnector>>;
let catalog: RegistryCatalog;
let purpose: Purpose = 'clinical';
const audits: AuditEvent[] = [];
const skipped: Record<string, unknown>[] = [];
let bus: ToolBusService;

beforeAll(async () => {
  c = await startTestConnector('synth', synthTools(drafts));
  catalog = new RegistryCatalog({ connectors: [{ name: 'synth', url: c.url }], signer: c.signer, rpc: mcpRpc, log: (e) => void skipped.push(e) });
  await catalog.refresh();
  bus = new ToolBusService({
    contexts: {
      lookup: async () => ({
        ctx: { tenantId: T, memberId: 'member-1', spaceId: 'space-1', sessionId: 'session-1', instanceId: INSTANCE, parentSessionId: null },
        purpose,
        spaceRoles: ['member'],
        config: { toolAllowlist: { member: TOOLS }, defaultScope: 'space' },
      }),
    },
    credentials: { verify: refuse } as never,
    tenancy: { principal: refuse, assertCanEnterSpace: refuse } as never,
    sessions: { get: refuse },
    configs: { read: refuse },
    catalog,
    connectors: new HttpConnectorInvoker({ catalog, signer: c.signer }),
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: { insert: refuse, get: refuse, transition: refuse } as never,
    audit: { record: (e) => void audits.push(e) },
  });
});
afterAll(async () => c.close());

const call = (tool: string, args: Record<string, unknown> = {}) => bus.call(INSTANCE, CREDENTIAL, `synth_${tool}`, args);
const lastDecision = () => (audits.at(-1)!.after as { decision: string }).decision;
const patients = generate(T).patients;

describe('REQ-DP-001 注册到总线（规格 011 AC1）', () => {
  it('the catalog takes all six tools, none skipped', () => {
    expect(catalog.list().map((t) => t.name).filter((n) => n.startsWith('synth_')).toSorted()).toEqual(TOOLS.toSorted());
    expect(skipped).toEqual([]);
  });
});

describe('REQ-DP-002 经总线的分级效果（规格 011 AC4）', () => {
  it('clinical: names and record numbers redacted, beds and diagnoses visible; labs, orders, vitals whole; drafts need approval', async () => {
    purpose = 'clinical';
    const search = JSON.parse((await call('patient_search')).text);
    expect(lastDecision()).toBe('redact');
    for (const p of search.patients) {
      expect(p.mrn).toBe('[已裁剪：L3]');
      expect(p.name).toBe('[已裁剪：L3]');
      expect(p.bed).toMatch(/^(C3|R2|E5)-\d{2}$/);
      expect(typeof p.diagnosis).toBe('string');
      expect(p.diagnosis.startsWith('[已裁剪')).toBe(false);
    }
    const p = patients[0]!;
    for (const tool of ['lab_results', 'medication_orders', 'vital_signs']) {
      const r = await call(tool, { patient: p.bed });
      expect(r.isError).toBe(false);
      expect(lastDecision()).toBe('allow');
      expect(r.text).not.toContain('[已裁剪');
    }
    expect((await bus.visibleTools(INSTANCE, CREDENTIAL)).map((t) => t.name)).toEqual(expect.arrayContaining(TOOLS));
    expect((await call('order_draft', { patient: p.bed, drug: '药', dose: '1', frequency: 'qd' })).text).toContain('已提交审批');
    expect(lastDecision()).toBe('needs_approval');
  });

  it('research: only the census and the ward of each search row; patient-level tools are denied', async () => {
    purpose = 'research';
    expect(JSON.parse((await call('ward_census')).text).wards).toHaveLength(3);
    expect(lastDecision()).toBe('allow');
    const search = JSON.parse((await call('patient_search')).text);
    expect(typeof search.total).toBe('number');
    for (const row of search.patients) for (const [k, v] of Object.entries(row)) expect(k === 'ward' ? v : String(v)).toMatch(k === 'ward' ? /^(C3|R2|E5)$/ : /^\[已裁剪：L[23]\]$/);
    for (const tool of ['lab_results', 'medication_orders', 'vital_signs', 'order_draft']) {
      expect(await call(tool, { patient: patients[0]!.bed, drug: '药', dose: '1', frequency: 'qd' })).toMatchObject({ isError: true, text: '用途不允许访问该级别的数据' });
    }
    // A connector error on a redacted tool is withheld (spec 011 bus fix).
    expect(await call('patient_search', { ward: 'C3', query: 'x'.repeat(30) })).toEqual({ isError: true, text: '工具返回错误（详情超出可见级别，未展示）' });
  });

  it('every result stays within the bus limit (2000) at the largest data size, with maximal draft arguments', async () => {
    for (const p of patients) for (let i = 0; i < 7; i++) drafts.add(T, p.mrn, { draftId: `DRAFT-${crypto.randomUUID()}`, drug: longest(40, '药'), dose: longest(20, '量'), frequency: longest(20, '次'), note: longest(200, '注') });
    for (const which of ['clinical', 'research'] as const) {
      purpose = which;
      expect((await call('patient_search')).text.length).toBeLessThanOrEqual(2000);
      expect((await call('ward_census')).text.length).toBeLessThanOrEqual(2000);
      if (which === 'research') continue; // patient-level tools are denied for research
      for (const p of patients) for (const tool of ['lab_results', 'medication_orders', 'vital_signs']) {
        const r = await call(tool, { patient: p.bed });
        expect(r.isError).toBe(false);
        expect(r.text.length).toBeLessThanOrEqual(2000);
        expect(() => JSON.parse(r.text)).not.toThrow(); // never truncated mid-JSON
      }
    }
  });
});
