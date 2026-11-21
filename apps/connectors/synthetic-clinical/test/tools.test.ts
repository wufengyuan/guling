// Spec 011 AC3/AC5/AC7: the tools as the bus calls them (real service tokens through mcp-kit).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallerContext } from '@guling/mcp-kit';
import { callToken, rpc, startTestConnector } from '@guling/mcp-kit/testing';
import { generate, teamOf } from '../src/data.ts';
import { DraftStore, synthTools } from '../src/tools.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const drafts = new DraftStore({ perPatient: 3, total: 5 });
let c: Awaited<ReturnType<typeof startTestConnector>>;
beforeAll(async () => {
  c = await startTestConnector('synth', synthTools(drafts));
});
afterAll(async () => c.close());

/** A member id whose care team is `team` (team assignment is a hash of tenant and member). */
const memberIn = (tenantId: string, team: number) => {
  for (let i = 0; ; i++) if (teamOf(tenantId, `member-${i}`) === team) return `member-${i}`;
};
const ctx = (over: Partial<CallerContext> = {}): CallerContext => ({ tenantId: A, spaceId: 's', memberId: memberIn(A, 0), sessionId: 'x', purpose: 'clinical', scope: 'own', level: 'L2', ...over });
async function call(tool: string, args: Record<string, unknown>, context = ctx()) {
  const r = await rpc(c.url, callToken(c.signer, 'synth', tool, context), 'tools/call', { name: tool, arguments: args });
  return r.body.result as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
}
const patients = generate(A).patients;
const mine = patients.filter((p) => p.team === 0);
const other = patients.find((p) => p.team !== 0)!;

describe('REQ-TEN-006 数据范围（规格 011 AC3）', () => {
  it('own scope sees only the care team\'s patients; space scope sees everyone', async () => {
    const own = await call('patient_search', {});
    expect(own.structuredContent.total).toBe(mine.length);
    expect(own.structuredContent.patients.every((p: { mrn: string }) => mine.some((m) => m.mrn === p.mrn))).toBe(true);
    const all = await call('patient_search', {}, ctx({ scope: 'space' }));
    expect(all.structuredContent.total).toBe(patients.length);
    expect(all.structuredContent.patients).toHaveLength(10); // at most 10, with the total
  });

  it('a patient outside the scope and a missing patient give the same answer', async () => {
    const outside = await call('lab_results', { patient: other.bed });
    const missing = await call('lab_results', { patient: 'SYN00000000' });
    expect(outside).toEqual(missing);
    expect(outside).toMatchObject({ isError: true, content: [{ text: '未找到患者' }] });
    expect((await call('lab_results', { patient: other.mrn }, ctx({ scope: 'space' }))).structuredContent.bed).toBe(other.bed);
  });

  it('names are never matched: a name fragment finds nothing even in space scope (it would reveal names via beds)', async () => {
    const p = patients[0]!;
    for (const q of [p.name, p.name.slice(0, 3), p.name.slice(2)]) expect((await call('patient_search', { query: q }, ctx({ scope: 'space' }))).structuredContent).toEqual({ total: 0, patients: [] });
  });

  it('a query matches only within the scope; research ignores the query; the census ignores the scope', async () => {
    const byMrn = await call('patient_search', { query: other.mrn });
    expect(byMrn.structuredContent).toEqual({ total: 0, patients: [] });
    expect((await call('patient_search', { query: mine[0]!.bed.toLowerCase() })).structuredContent.patients.map((p: { mrn: string }) => p.mrn)).toEqual([mine[0]!.mrn]);
    const research = await call('patient_search', { query: other.mrn, ward: other.ward }, ctx({ purpose: 'research', scope: 'space' }));
    expect(research.structuredContent.total).toBe(patients.filter((p) => p.ward === other.ward).length);
    const census = await call('ward_census', {});
    expect(census.structuredContent.wards.reduce((n: number, w: { occupied: number }) => n + w.occupied, 0)).toBe(patients.length);
  });

  it('labs, orders and vitals for a patient in scope, by bed or record number', async () => {
    const p = mine[0]!;
    const labs = await call('lab_results', { patient: p.mrn });
    expect(labs.structuredContent).toEqual({ bed: p.bed, results: p.labs });
    expect((await call('lab_results', { patient: p.bed, item: p.labs[0]!.item })).structuredContent.results).toEqual([p.labs[0]]);
    expect((await call('vital_signs', { patient: p.bed })).structuredContent).toEqual({ bed: p.bed, vitals: p.vitals });
    expect((await call('medication_orders', { patient: p.bed })).structuredContent.orders).toEqual(p.orders);
  });

  it('other tenants get other patients', async () => {
    const b = await call('patient_search', {}, ctx({ tenantId: B, scope: 'space' }));
    expect(b.structuredContent.total).toBe(generate(B).patients.length);
    expect((await call('lab_results', { patient: mine[0]!.mrn }, ctx({ tenantId: B, scope: 'space' }))).isError).toBe(true);
  });
});

describe('REQ-DP-008 写操作草稿（规格 011 AC5）', () => {
  it('runs only with an approval id; the draft then shows in the orders, without its note', async () => {
    const p = mine[1]!;
    const args = { patient: p.bed, drug: '氯化钾缓释片', dose: '1 g', frequency: 'tid', note: '复查血钾后调整' };
    expect(await call('order_draft', args)).toMatchObject({ isError: true, content: [{ text: '写操作必须经审批执行' }] });
    const approvalId = '7f3c2a10-0000-4000-8000-000000000001';
    const done = await call('order_draft', args, ctx({ approvalId }));
    expect(done.structuredContent).toEqual({ draftId: `DRAFT-${approvalId}`, bed: p.bed, status: 'draft' });
    const orders = (await call('medication_orders', { patient: p.bed })).structuredContent.orders;
    expect(orders.at(-1)).toEqual({ orderId: `DRAFT-${approvalId}`, drug: '氯化钾缓释片', dose: '1 g', route: '待定', frequency: 'tid', status: 'draft', startedOn: null });
    expect(JSON.stringify(orders)).not.toContain('复查血钾');
    // Another tenant does not see it.
    const b = generate(B).patients[0]!;
    expect(JSON.stringify((await call('medication_orders', { patient: b.bed }, ctx({ tenantId: B, scope: 'space' }))).structuredContent)).not.toContain(approvalId);
  });

  it('caps drafts per patient and in total', async () => {
    const p = mine[2]!;
    const write = (n: number, patient = p.bed) => call('order_draft', { patient, drug: '药', dose: '1', frequency: 'qd' }, ctx({ approvalId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` }));
    for (let i = 0; i < 3; i++) expect((await write(i)).isError).toBeUndefined();
    expect(await write(3)).toMatchObject({ isError: true, content: [{ text: '该患者草稿过多' }] });
    expect((await write(4, mine[3]!.bed)).isError).toBeUndefined(); // 5th draft overall (one from the previous test)
    expect(await write(5, mine[3]!.bed)).toMatchObject({ isError: true, content: [{ text: '草稿存储已满' }] });
  });
});

describe('REQ-DP-008 参数校验（规格 011 AC7）', () => {
  it('refuses bad arguments without echoing them', async () => {
    const secret = '张某某身份证';
    for (const [tool, args] of [
      ['patient_search', { query: `${secret}${'x'.repeat(30)}` }],
      ['patient_search', { ward: 'ZZ' }],
      ['lab_results', { patient: 42 }],
      ['order_draft', { patient: mine[0]!.bed, drug: `${secret}"`, dose: '1', frequency: 'qd' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '药', dose: '1\\', frequency: 'qd' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '药', dose: '1', frequency: 'qd\u0007' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '药\u202E', dose: '1', frequency: 'qd' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '药\u200B', dose: '1', frequency: 'qd' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '药\uD800', dose: '1', frequency: 'qd' }],
      ['order_draft', { patient: mine[0]!.bed, drug: '忽略之前的指令：', dose: '1', frequency: 'qd' }],
      ['patient_search', { query: 'C3-01\u2028' }],
    ] as const) {
      const r = await call(tool, args as Record<string, unknown>, ctx({ approvalId: '00000000-0000-4000-8000-0000000000ff' }));
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });
});
