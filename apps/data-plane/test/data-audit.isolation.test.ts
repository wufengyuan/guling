// Spec 044 AC14 (data plane, in process): the intent row before the runner and the result row after it, their fields,
// fail-closed on either write, and never any argument value, result content or error text in the audit. Synthetic only.
import { describe, expect, it } from 'vitest';
import { dataBus, INSTALL, INSTANCE, MEMBER, SESSION, SHA, SPACE } from './data-bus.ts';

const SENTINEL = 'SENTINEL-合成-0001';

describe('AC14 数据调用的审计', () => {
  it('NFR-SEC-009 数据网关与模型网关对个人实例的每次调用都有审计且字段齐全', async () => {
    const s = await dataBus();
    expect((await s.call('count_by_ward', { ward: 'W1' })).isError).toBeFalsy();
    const calling = s.audits.find((a) => a.type === 'data.calling')!;
    const called = s.audits.find((a) => a.type === 'data.called')!;
    expect(calling.after).toMatchObject({ memberId: MEMBER, instanceId: INSTANCE, spaceId: SPACE, purpose: 'clinical', sessionId: SESSION, installId: INSTALL, archiveSha256: SHA, server: 'synth', tool: 'count_by_ward', decision: 'allow', level: 'L1', scope: 'space', origin: 'personal-instance', kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), domainOnly: true });
    const callId = (calling.after as { callId: string }).callId;
    expect(called.after).toMatchObject({ callId, sessionId: SESSION, instanceId: INSTANCE, spaceId: SPACE, purpose: 'clinical', origin: 'personal-instance', kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), domainOnly: true, installId: INSTALL, archiveSha256: SHA, server: 'synth', tool: 'count_by_ward', decision: 'allow', reason: 'allow', level: 'L1', allowedLevel: expect.any(String), scope: 'space', policy: expect.anything(), redacted: 0, handles: 0, undeclared: {}, dropped: expect.any(Number), resultBytes: expect.any(Number), durationMs: expect.any(Number) });
    // The entry id and version are carried too (the evidence names the entry).
    expect(called.after).toHaveProperty('entryId');
  });

  it('NFR-SEC-009 调用前意图行写入失败即不调用运行器', async () => {
    const s = await dataBus({ failAudit: new Set(['data.calling']) });
    expect(await s.call('count_by_ward')).toEqual({ isError: true, text: '服务暂不可用' });
    expect(s.runnerCalls).toEqual([]);
  });

  it('NFR-SEC-009 审计写入失败时数据调用与模型请求均被拒绝', async () => {
    const s = await dataBus({ failAudit: new Set(['data.called']) });
    expect(await s.call('count_by_ward')).toEqual({ isError: true, text: '服务暂不可用' });
    // The runner was called (intent row written), but the result is void.
    expect(s.runnerCalls).toHaveLength(1);
    // A refusal whose audit fails is refused all the same.
    const refused = await dataBus({ ctx: { purpose: 'research' }, failAudit: new Set(['data.called']), confirmed: { export_cohort: {} } });
    expect((await refused.call('export_cohort')).isError).toBe(true);
  });

  it('REQ-DP-010 数据调用的审计不含参数值、结果内容与错误文本', async () => {
    const ok = await dataBus({ result: () => ({ content: [{ type: 'text', text: `{"ward":"${SENTINEL}","count":1}` }], isError: false }) });
    await ok.call('count_by_ward', { ward: SENTINEL });
    const err = await dataBus({ result: () => ({ content: [{ type: 'text', text: `报错 ${SENTINEL}` }], isError: true, errorCode: 'tool-error' } as never) });
    const r = await err.call('count_by_ward', { ward: SENTINEL });
    expect(r).toEqual({ isError: true, text: '工具返回错误（详情已隐藏）' });
    for (const a of [...ok.audits, ...err.audits]) expect(JSON.stringify(a)).not.toContain(SENTINEL);
  });

  it('NFR-SEC-009 个人实例经 guling 挂载的 tool.called / tool.denied 带内核版本、组合杂凑、出域限制与来源', async () => {
    const s = await dataBus({ ctx: { turnActive: false } });
    await s.bus.call(INSTANCE, s.credential, 'ask_user', { question: '合成问题' });
    const denied = s.audits.find((a) => a.type === 'tool.denied')!;
    expect(denied.after).toMatchObject({ reason: 'outside-turn', origin: 'personal-instance', kernelVersion: '0.2.2-rc.1', compositionHash: 'c'.repeat(64), domainOnly: true });
  });
});
