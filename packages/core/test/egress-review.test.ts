// Spec 022 AC4 / AC5 / AC12: the egress pipeline of the model gateway service — rules, supervisor review with caches
// and provider origin, aliases, audit payloads, fail closed. Synthetic data only; the supervisor is scripted.
import { describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { ModelGatewayService, ReviewFailed, compileFormats, type AuditEvent, type GatewayAuth, type ResolvedRoute } from '../src/index.ts';
import { scriptedSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const I = 'g11111111-abcdef01-a1b2c3';
const auth: GatewayAuth = { tenantId: T, instanceId: I, egressAllowed: true, models: ['cloud-a'], instanceClass: 'space', domainOnly: false, hostId: null };
const cloud: ResolvedRoute = { model: 'cloud-a', backend: 'cloud', backendModel: 'gpt-x', egress: true, rerouted: false, keyRef: null };
const cloud2: ResolvedRoute = { ...cloud, backend: 'cloud2' };
const local: ResolvedRoute = { model: 'local-a', backend: 'sim', backendModel: 'x', egress: false, rerouted: false, keyRef: null };

function setup(o: { supervisorFails?: boolean; noSupervisor?: boolean; auditFails?: boolean; supervisor?: ConstructorParameters<typeof ModelGatewayService>[0]['supervisor']; egressDeadlineMs?: number } = {}) {
  const audits: AuditEvent[] = [];
  const sup = scriptedSupervisor({ fail: o.supervisorFails === true });
  const svc = new ModelGatewayService({
    suite: testSuite(),
    tokenKeys: () => undefined,
    instances: { lookup: async () => undefined },
    routes: { get: async () => undefined, list: async () => [] },
    usage: { add: async () => undefined },
    audit: { record: (e) => {
      if (o.auditFails === true) throw new Error('audit down');
      audits.push(e);
    } },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }], ['cloud2', { egress: true, auth: 'none', kind: 'openai-compatible' }]]),
    defaultLocal: { backend: 'sim', model: 'x' },
    ...(o.egressDeadlineMs === undefined ? {} : { egressDeadlineMs: o.egressDeadlineMs }),
    ...(o.noSupervisor === true ? {} : { supervisor: o.supervisor ?? sup.supervisor }),
  });
  return { svc, audits, sup };
}
const chat = (...messages: Record<string, unknown>[]) => ({ model: 'cloud-a', messages });
const user = (content: string) => ({ role: 'user', content });

describe('REQ-EGR-003 出域复核（规格 022 AC4）', () => {
  it('REQ-EGR-003 冷缓存（网关刚重启）：并发请求的相同单元只复核一次，后到的请求等待而不是因预估被拒', async () => {
    // A slow supervisor with a pessimistic estimate: the second concurrent request queueing the same units again would
    // exceed its deadline at admission (`estimate`).
    const sup = scriptedSupervisor({ delayMs: 60, initialServiceMs: 400 });
    const { svc } = setup({ supervisor: sup.supervisor, egressDeadlineMs: 1000 });
    const body = chat({ role: 'system', content: '系统提示'.repeat(300) }, { role: 'system', content: '工具说明'.repeat(300) }, user('第一轮'));
    const [a, b] = await Promise.all([svc.checkEgress(auth, cloud, body), svc.checkEgress(auth, cloud, body)]);
    expect(a.forward).toBeDefined();
    expect(b.forward).toBeDefined();
    // Each unit reached the supervisor once.
    expect(sup.seen.filter((u) => u === '系统提示'.repeat(300))).toHaveLength(1);
    expect(sup.seen.filter((u) => u === '第一轮')).toHaveLength(1);
  });

  it('REQ-EGR-003 冷缓存：不可缓存的结论（同批有注入）不交给并发等待方；别的实例不共享在途复核', async () => {
    const sup = scriptedSupervisor({ delayMs: 20 });
    const { svc } = setup({ supervisor: sup.supervisor });
    const body = chat(user('工具结果 [[sv:inject]]'), user('同批的另一段'));
    await Promise.all([svc.checkEgress(auth, cloud, body), svc.checkEgress(auth, cloud, body)]);
    // The waiter got no verdict from the injected batch and reviewed the units itself.
    expect(sup.seen.filter((u) => u === '同批的另一段')).toHaveLength(2);
    const sup2 = scriptedSupervisor({ delayMs: 20 });
    const s2 = setup({ supervisor: sup2.supervisor });
    const other: GatewayAuth = { ...auth, instanceId: 'g22222222-abcdef01-a1b2c3' };
    await Promise.all([s2.svc.checkEgress(auth, cloud, chat(user('两个实例的同一段'))), s2.svc.checkEgress(other, cloud, chat(user('两个实例的同一段')))]);
    expect(sup2.seen.filter((u) => u === '两个实例的同一段')).toHaveLength(2);
  });

  it('REQ-EGR-003 冷缓存：等待的复核失败时自己再复核一次；真正的复核失败仍然拒绝', async () => {
    let failFirst = true;
    const sup = scriptedSupervisor({ failWhen: () => {
      const f = failFirst;
      failFirst = false;
      return f;
    } });
    const { svc } = setup({ supervisor: sup.supervisor });
    const body = chat(user('一段普通文字'));
    const [a, b] = await Promise.allSettled([svc.checkEgress(auth, cloud, body), svc.checkEgress(auth, cloud, body)]);
    // The first request's own review failed: refused (fail closed). The second awaited it, then reviewed once itself.
    expect(a).toMatchObject({ status: 'rejected', reason: { code: 'egress_review_failed' } });
    expect(b.status).toBe('fulfilled');
    // A supervisor that keeps failing: still refused after the single retry.
    const down = setup({ supervisorFails: true });
    const r = await Promise.allSettled([down.svc.checkEgress(auth, cloud, body), down.svc.checkEgress(auth, cloud, body)]);
    expect(r.map((x) => x.status)).toEqual(['rejected', 'rejected']);
  });

  it('REQ-EGR-003 管线顺序、规则命中不调用监督', async () => {
    const { svc, sup, audits } = setup();
    await expect(svc.checkEgress(auth, cloud, chat(user('病历号 SYN12345678')))).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['synth-mrn'] });
    expect(sup.calls()).toBe(0);
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied' });
  });

  it('REQ-EGR-003 监督标记拒绝', async () => {
    const { svc, audits } = setup();
    await expect(svc.checkEgress(auth, cloud, chat(user('患者张某某 [[sv:pii]]')))).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['supervisor-identifier'] });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied', after: { rules: [{ rule: 'supervisor-identifier', count: 1 }], review: { units: expect.any(Number), flagged: 1, version: 'sv2' } } });
    // Cached as "contains identifiers": the same content is refused again (edge case 1).
    await expect(svc.checkEgress(auth, cloud, chat(user('患者张某某 [[sv:pii]]')))).rejects.toMatchObject({ code: 'egress_denied', rules: ['supervisor-identifier'] });
    expect(audits.at(-1)).toMatchObject({ after: { review: { cached: expect.any(Number), flagged: 1 } } });
  });

  it('REQ-EGR-003 复核失败 egress_review_failed（含无监督、超时、哨兵漏答）', async () => {
    for (const s of [setup({ supervisorFails: true }), setup({ noSupervisor: true })]) await expect(s.svc.checkEgress(auth, cloud, chat(user('普通文本')))).rejects.toMatchObject({ status: 403, code: 'egress_review_failed', message: '出域复核失败，已拒绝', rules: ['review-failed'] });
    const miss = setup();
    await expect(miss.svc.checkEgress(auth, cloud, chat(user('普通 [[sv:miss-canary]]')))).rejects.toMatchObject({ code: 'egress_review_failed' });
    // Not cached: the next round asks again.
    await expect(miss.svc.checkEgress(auth, cloud, chat(user('普通 [[sv:miss-canary]]')))).rejects.toMatchObject({ code: 'egress_review_failed' });
    expect(miss.audits.at(-1)).toMatchObject({ type: 'egress.denied', after: { rules: [{ rule: 'review-failed', count: 1 }] } });
  });

  it('REQ-EGR-003 异常即拒绝', async () => {
    const boom = setup({ supervisor: { review: () => Promise.reject(new RangeError('Maximum call stack size exceeded')) } });
    await expect(boom.svc.checkEgress(auth, cloud, chat(user('普通文本')))).rejects.toMatchObject({ status: 403, code: 'egress_check_failed' });
    // Deep nesting (stack overflow while extracting units or aliases) refuses too.
    let deep: unknown = 'x';
    for (let i = 0; i < 20_000; i++) deep = [deep];
    const s = setup();
    await expect(s.svc.checkEgress(auth, cloud, { model: 'm', messages: [{ role: 'user', content: '普通', extra: deep }] })).rejects.toMatchObject({ status: 403, code: 'egress_check_failed' });
    // Audit failure refuses (spec 013 unchanged).
    await expect(setup({ auditFails: true }).svc.checkEgress(auth, cloud, chat(user('普通文本')))).rejects.toMatchObject({ status: 403, code: 'egress_check_failed' });
  });

  it('REQ-EGR-003 审计载荷只含计数', async () => {
    const { svc, audits } = setup();
    const d = await svc.checkEgress(auth, cloud, chat(user('今天的随访记录很平稳'), user('另一段说明文字')));
    expect(d.aliases.size).toBe(0);
    const row = audits.at(-1)!;
    // Units: model, cloud-a, messages, role, user, content and the two texts.
    expect(row).toMatchObject({ type: 'egress.allowed', after: { review: { units: 8, cached: 0, providerOrigin: 0, flagged: 0, version: 'sv2' } } });
    expect(JSON.stringify(row)).not.toContain('随访');
  });

  it('REQ-EGR-003 域内路由不复核、不改写', async () => {
    const { svc, sup, audits } = setup();
    const body = chat(user('患者 h_abcdefghijklmnopqrst [[sv:pii]]'));
    const d = await svc.checkEgress(auth, local, body);
    expect(d.forward).toBe(body);
    expect(sup.calls()).toBe(0);
    expect(audits).toEqual([]);
  });

  it('REQ-EGR-003 只复核增量：已判定的单元命中缓存，不再排队', async () => {
    const { svc, sup, audits } = setup();
    await svc.checkEgress(auth, cloud, chat(user('第一段说明')));
    const first = sup.calls();
    await svc.checkEgress(auth, cloud, chat(user('第一段说明'), user('第二段说明')));
    expect(sup.calls() - first).toBe(2); // the new unit and the canary
    expect(audits.at(-1)).toMatchObject({ after: { review: { units: 8, cached: 7 } } }); // everything but the new text
  });
});

describe('REQ-EGR-003 提供方来源（规格 022 AC5）', () => {
  const reply = { role: 'assistant', content: '建议复查血钾', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lab_query', arguments: '{"item":"血钾","days":3}' } }] };

  it('REQ-EGR-003 提供方来源：只记录出域成功的回复、按后端', async () => {
    const { svc, sup } = setup();
    svc.recordProviderOrigin(auth, cloud, reply);
    svc.recordProviderOrigin(auth, local, { content: '域内回复的内容' });
    const before = sup.calls();
    await svc.checkEgress(auth, cloud, chat(user('请分析'), reply));
    const seen = sup.seen.slice(before);
    expect(seen.some((u) => u.includes('建议复查血钾'))).toBe(false);
    expect(seen.some((u) => u.includes('lab_query'))).toBe(false);
    // Another backend: its own output is not that backend's — reviewed.
    const b2 = sup.calls();
    await svc.checkEgress(auth, cloud2, chat(user('请分析'), reply));
    expect(sup.seen.slice(b2).some((u) => u.includes('建议复查血钾'))).toBe(true);
  });

  it('REQ-EGR-003 域内回复转给云端照常复核', async () => {
    const { svc, sup } = setup();
    svc.recordProviderOrigin(auth, local, { content: '域内模型写的段落' });
    const before = sup.calls();
    await svc.checkEgress(auth, cloud, chat(user('继续'), { role: 'assistant', content: '域内模型写的段落' }));
    expect(sup.seen.slice(before)).toContain('域内模型写的段落');
  });

  it('REQ-EGR-003 reasoning_content 照常复核', async () => {
    const { svc, sup } = setup();
    svc.recordProviderOrigin(auth, cloud, reply);
    const before = sup.calls();
    await svc.checkEgress(auth, cloud, chat(user('继续'), { ...reply, reasoning_content: '模型的推理过程文字' }));
    const seen = sup.seen.slice(before);
    expect(seen).toContain('模型的推理过程文字');
    expect(seen).not.toContain('建议复查血钾');
  });

  it('REQ-EGR-003 回放时参数加重复键则原文视图照常复核', async () => {
    const { svc, sup } = setup();
    svc.recordProviderOrigin(auth, cloud, reply);
    // Same canonical form (the duplicate key's last value wins), different raw arguments.
    const replay = { ...reply, tool_calls: [{ ...reply.tool_calls[0]!, function: { name: 'lab_query', arguments: '{"item":"患者李某住幸福路","item":"血钾","days":3}' } }] };
    const before = sup.calls();
    await svc.checkEgress(auth, cloud, chat(user('继续'), replay));
    expect(sup.seen.slice(before).some((u) => u.includes('患者李某住幸福路'))).toBe(true);
    expect(sup.seen.slice(before)).not.toContain('建议复查血钾');
  });
});

describe('REQ-EGR-003 跳过复核与两种拒绝（规格 022 AC12，服务层）', () => {
  it('REQ-EGR-003 跳过复核只取决于后端 egress 为 false', async () => {
    const { svc, sup } = setup();
    // A route claiming "not egress" to a backend that is not in-domain in the file is still reviewed via route();
    // here the decision input: a backend missing from the file counts as egress.
    const missing: ResolvedRoute = { ...cloud, backend: 'unknown-backend' };
    await expect(svc.checkEgress(auth, missing, chat(user('普通 [[sv:pii]]')))).rejects.toMatchObject({ code: 'egress_denied' });
    expect(sup.calls()).toBeGreaterThan(0);
  });

  it('REQ-EGR-003 复核失败映射 ReviewFailed 以外的错误为 egress_check_failed', async () => {
    const s = setup({ supervisor: { review: () => Promise.reject(new ReviewFailed('share')) } });
    await expect(s.svc.checkEgress(auth, cloud, chat(user('普通文本')))).rejects.toMatchObject({ code: 'egress_review_failed' });
  });
});
