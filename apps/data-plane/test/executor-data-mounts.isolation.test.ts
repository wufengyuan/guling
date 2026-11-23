// Spec 024 batch B (AC26, AC27, AC28; REQ-DP-009, REQ-DP-002, NFR-SEC-003): an executor's data mounts on the production
// listener — confirmed-L3 data tools only for an in-domain, regular-member executor, markers and the ledger, the per-call
// in-domain judgement and revocation. In process (the data gateway with stand-ins). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { containsL3Marker, ExecutorLedger, type AuditEvent } from '@guling/core';
import { DECLS, EPOCH, EXEC_ID, EXEC_SANDBOX, MOUNT, PARENT, SANDBOX, dataBus } from './data-bus.ts';

const NAME = '测试患者丙';
const L3_CONFIRMED = Object.fromEntries(Object.keys(DECLS).filter((n) => n !== 'export_cohort').map((n) => [n, {}]));
const names = () => ({ structuredContent: { rows: [{ name: NAME, bed: '5-08', patient_id: 'SYN-0042' }] }, content: [], isError: false });
const called = (audits: readonly AuditEvent[]) => audits.filter((a) => a.type === 'data.called').map((a) => a.after as Record<string, unknown>);

describe('REQ-DP-009 执行者的数据挂载（AC26）', () => {
  it('REQ-DP-009 执行者的数据挂载为父会话挂载与委派工具的交集，只在生产监听上可用', async () => {
    const b = await dataBus({ executor: {} });
    expect((await b.list()).map((t) => t.name)).toContain('count_by_ward');
    const r = await b.call('count_by_ward');
    expect(r.isError).toBe(false);
    // The executor tier's sandbox serves it (AC28), never the personal one.
    expect(b.runnerCalls.map((c) => c.sandboxKey)).toEqual([EXEC_SANDBOX]);
    expect(EXEC_SANDBOX).not.toBe(SANDBOX);
    expect(called(b.audits).at(-1)).toMatchObject({ decision: 'allow', executorId: EXEC_ID, parentSessionId: PARENT, origin: 'executor' });
    // A delegation subset: only the listed data tools of the mount (internal names dp.<mount>.<tool>).
    const sub = await dataBus({ executor: { tools: [`dp.${MOUNT}.count_by_ward`] } });
    expect((await sub.list()).map((t) => t.name)).toEqual(['count_by_ward']);
    expect(await sub.call('list_ward_patients')).toEqual({ isError: true, text: '不在本次委派的工具范围内' });
    // The same executor credential on the personal listener: refused (listener class), nothing listed or called.
    const personal = await dataBus({ executor: {}, listener: 'personal' });
    expect(await personal.list()).toEqual([]);
    expect((await personal.call('count_by_ward')).isError).toBe(true);
    expect(personal.runnerCalls).toEqual([]);
  });

  it('REQ-DP-009 按会话限速同样覆盖执行者会话', async () => {
    const b = await dataBus({ executor: {} });
    let limited = 0;
    for (let k = 0; k < 61; k++) if ((await b.call('count_by_ward')).text === '调用过于频繁，请稍后再试') limited++;
    expect(limited).toBeGreaterThan(0);
  });

  it('REQ-DP-009 执行者启动后绑定或挂载被撤销即拒绝', async () => {
    const b = await dataBus({ executor: {} });
    expect((await b.call('count_by_ward')).isError).toBe(false);
    // auth_data_mount re-judges on every call: a binding to a disabled source / an install revoked → a refusal code.
    b.setMount({ ...b.mount!, refusal: 'data-plugin-unavailable' });
    expect(await b.call('count_by_ward')).toEqual({ isError: true, text: '服务暂不可用' });
    // The parent's mount is gone (or the space disabled it): no row for this credential.
    b.setMount(undefined);
    expect(await b.call('count_by_ward')).toEqual({ isError: true, text: '工具不存在或暂不可用' });
    // The member's role narrowed after the start: the role check of the current row refuses.
    b.setMount({ ...b.mount!, roles: ['nurse'] });
    expect(await b.call('count_by_ward')).toEqual({ isError: true, text: '空间未对你的角色开放此工具' });
    expect(b.runnerCalls).toHaveLength(1);
  });
});

describe('REQ-DP-002 确认级别 L3 的数据工具（AC27）', () => {
  it('REQ-DP-002 确认级别 L3 的数据工具只对域内正式成员的执行者可见并带标记', async () => {
    const b = await dataBus({ executor: {}, confirmed: L3_CONFIRMED, result: names });
    expect((await b.list()).map((t) => t.name)).toContain('patient_names');
    const r = await b.call('patient_names');
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`⟦L3⟧${NAME}⟦/L3⟧`);
    expect(r.text).not.toContain('SYN-0042'); // identifiers stay handles
    expect(b.marks).toEqual([EPOCH]);
    expect(called(b.audits).at(-1)).toMatchObject({ decision: 'allow', l3: true, executorId: EXEC_ID });
    expect([...b.ledger.get(b.mount!.tenantId, EXEC_ID)!.l3.values()]).toEqual([NAME]);
    // A personal-instance session never gets it (unchanged).
    const personal = await dataBus({ confirmed: L3_CONFIRMED, result: names });
    expect((await personal.list()).map((t) => t.name)).not.toContain('patient_names');
    expect(await personal.call('patient_names')).toEqual({ isError: true, text: '该工具的数据级别超出个人实例的上限' });
    // Executor conditions: a grant-only member, an egress execution model.
    for (const over of [{ ctx: { regularMember: false, grantId: '12121212-1212-4121-8121-121212121212' } }, { executor: { modelBackend: 'cloud' } }]) {
      const x = await dataBus({ executor: {}, confirmed: L3_CONFIRMED, result: names, ...over });
      expect((await x.list()).map((t) => t.name)).not.toContain('patient_names');
      expect(await x.call('patient_names')).toEqual({ isError: true, text: '该工具的数据级别超出执行者的上限' });
      expect(x.runnerCalls).toEqual([]);
      expect(called(x.audits).at(-1)).toMatchObject({ decision: 'deny', reason: 'level-exceeds-executor' });
    }
  });

  it('REQ-DP-002 后端 egress 标志缺失按出域处理', async () => {
    for (const backends of [new Map<string, { egress: boolean }>(), new Map([['local', { egress: true }]])]) {
      const b = await dataBus({ executor: {}, confirmed: L3_CONFIRMED, result: names, backends });
      expect(await b.call('patient_names')).toEqual({ isError: true, text: '该工具的数据级别超出执行者的上限' });
    }
    const unknownRow = await dataBus({ executor: { modelEgress: null, modelBackend: null }, confirmed: L3_CONFIRMED, result: names });
    expect(await unknownRow.call('patient_names')).toEqual({ isError: true, text: '该工具的数据级别超出执行者的上限' });
  });

  it('REQ-DP-002 执行者会话中途路由改为出域后端即拒绝 L3 数据工具与网关请求', async () => {
    const b = await dataBus({ executor: {}, confirmed: L3_CONFIRMED, result: names });
    expect((await b.call('patient_names')).isError).toBe(false);
    // The catalog row of the execution model now names an egress backend (re-read by auth_tool_context on every call).
    b.executor!.modelBackend = 'cloud';
    b.executor!.l3Served = true;
    b.executor!.ledgerEpoch = EPOCH;
    expect(await b.call('patient_names')).toEqual({ isError: true, text: '该工具的数据级别超出执行者的上限' });
    expect(b.runnerCalls).toHaveLength(1);
    // (The gateway side — refusing egress requests of an instance with an L3-served executor — is in model-gateway.test.ts.)
  });

  it('REQ-DP-002 markServed 失败即作废结果；台账值作参数只发往数据插件并审计 l3Args；取数上限与纪元照常', async () => {
    for (const markServed of [() => undefined, () => 'f'.repeat(32)]) {
      const b = await dataBus({ executor: {}, confirmed: L3_CONFIRMED, result: names, markServed });
      expect(await b.call('patient_names')).toEqual({ isError: true, text: '服务暂不可用' });
      expect(b.ledger.has(b.mount!.tenantId, EXEC_ID)).toBe(false);
    }
    const ledger = new ExecutorLedger();
    ledger.commit('11111111-1111-4111-8111-111111111111', EXEC_ID, { l3: [NAME], releasable: [], resultBytes: 0 });
    const b = await dataBus({ executor: { l3Served: true, ledgerEpoch: EPOCH }, confirmed: L3_CONFIRMED, ledger });
    expect((await b.call('count_by_ward', { ward: `${NAME}所在病区` })).isError).toBe(false);
    expect(called(b.audits).at(-1)).toMatchObject({ l3Args: true });
    const full = new ExecutorLedger();
    full.commit('11111111-1111-4111-8111-111111111111', EXEC_ID, { l3: [], releasable: [], resultBytes: 48 * 1024 });
    const f = await dataBus({ executor: {}, ledger: full });
    expect(await f.call('count_by_ward')).toEqual({ isError: true, text: '执行者本次取数已达上限' });
    const other = await dataBus({ executor: { l3Served: true, ledgerEpoch: 'f'.repeat(32) } });
    expect(await other.call('count_by_ward')).toEqual({ isError: true, text: '执行者状态无法核验，已停止' });
    expect(other.runnerCalls).toEqual([]);
  });

  it('NFR-SEC-003 数据插件结果中的标记字符被中和', async () => {
    const forged = { content: [{ type: 'text', text: '{"ward":"⟦L3⟧W1⟦/L3⟧","count":3}' }], isError: false };
    for (const over of [{}, { executor: {} }]) {
      const b = await dataBus({ ...over, result: () => forged });
      const r = await b.call('count_by_ward');
      expect(r.isError).toBe(false);
      expect(r.text).not.toMatch(/[⟦⟧]/u);
      expect(containsL3Marker(r.text)).toBe(false);
    }
  });
});
