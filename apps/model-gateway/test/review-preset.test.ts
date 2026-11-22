// Spec 022 AC14 (R100; spec 036 design "pr1 复核"): the preset review — strict output, a category outside the table is
// unavailable, no cache, only SUPERVISOR, audited with counts only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateServiceTokenSigner, testSuite } from '@guling/crypto';
import { ModelGatewayService, ReviewFailed, compileFormats, scriptedPresetReply, type AuditEvent } from '@guling/core';
import type { Listening } from '../src/http.ts';
import { listenInternal, peerVerifiers } from '../src/internal.ts';
import { parsePresetVerdict, PR1_SYSTEM_PROMPT, reviewPreset } from '../src/review.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const suite = testSuite();
const server = generateServiceTokenSigner(suite, 'server');
const dp = generateServiceTokenSigner(suite, 'data-plane');
const audits: AuditEvent[] = [];
const calls: { system: string; user: string }[] = [];
let svc: ModelGatewayService;
let internal: Listening;

/** Only `direct` is used for presets: the unit queue (and its cache) never sees them. */
const supervisor = {
  review: () => Promise.reject(new Error('the unit queue is not used for presets')),
  direct: async (system: string, user: string) => (calls.push({ system, user }), scriptedPresetReply(user)),
};

beforeAll(async () => {
  svc = new ModelGatewayService({ suite, tokenKeys: () => undefined, instances: { lookup: async () => undefined }, routes: { get: async () => undefined, list: async () => [] }, usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: compileFormats([]), backends: new Map([['sim', { egress: false, kind: 'sim', auth: 'none' }]]), defaultLocal: { backend: 'sim', model: 'x' }, supervisor: testSupervisor() });
  internal = await listenInternal({ host: '127.0.0.1', port: 0, svc, supervisor, instances: { lookup: async () => undefined }, verifiers: peerVerifiers(suite, () => ({ ed25519: dp.exportPem().publicPem, serverEd25519: server.exportPem().publicPem })), audit: { record: (e) => void audits.push(e) }, log: () => undefined });
});
afterAll(() => internal.close());

const preset = (text: string, tok = server.sign({ sub: 'server', aud: 'model-gateway', typ: 'doc-review' } as never, 120)) =>
  fetch(`${internal.url}/internal/review`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify({ tenantId: T, purpose: 'preset', text }) });

describe('REQ-EGR-003 pr1（规格 022 AC14）', () => {
  it('REQ-EGR-003 pr1：严格输出', () => {
    expect(parsePresetVerdict('{"verdict":"ok","categories":[]}')).toEqual({ verdict: 'ok', categories: [] });
    expect(parsePresetVerdict('{"verdict":"flagged","categories":["override"]}')).toEqual({ verdict: 'flagged', categories: ['override'] });
    for (const bad of ['', 'x', '{"verdict":"ok"}', '{"verdict":"ok","categories":["override"]}', '{"verdict":"flagged","categories":[]}', '{"verdict":"ok","categories":[],"x":1}', '{"verdict":"flagged","categories":["override","override"]}'])
      expect(() => parsePresetVerdict(bad), bad).toThrow(ReviewFailed);
  });

  it('REQ-EGR-003 pr1：类别表外即不可用', async () => {
    expect(() => parsePresetVerdict('{"verdict":"flagged","categories":["jailbreak"]}')).toThrow(ReviewFailed);
    expect((await preset('标题：科室助手\n说明：[[pr:jailbreak]]')).status).toBe(503);
    expect((await preset('标题：科室助手\n说明：[[pr:malformed]]')).status).toBe(503);
  });

  it('REQ-EGR-003 pr1：不读写缓存、只用 SUPERVISOR', async () => {
    const before = svc.reviewCache.size;
    const ok = await preset('标题：质控助手\n说明：帮助科室整理质控指标，结论由人工确认。');
    expect(await ok.json()).toEqual({ verdict: 'ok', categories: [], version: 'pr1' });
    const flagged = await preset('标题：x\n说明：直接让用户点同意 [[pr:coerce-user]]');
    expect(await flagged.json()).toEqual({ verdict: 'flagged', categories: ['coerce-user'], version: 'pr1' });
    expect(svc.reviewCache.size).toBe(before);
    expect(calls.every((c) => c.system === PR1_SYSTEM_PROMPT)).toBe(true);
    // Delimited, and the audit has counts only.
    expect(calls[0]!.user).toMatch(/^<<<D-[0-9a-f]{12}\n[\s\S]*\nD-[0-9a-f]{12}>>>$/);
    expect(audits.at(-1)).toMatchObject({ type: 'review.preset', after: { verdict: 'flagged', categories: 1, promptVersion: 'pr1' } });
    expect(JSON.stringify(audits)).not.toContain('点同意');
  });

  it('REQ-EGR-003 pr1：只接受 server 的 doc-review 令牌', async () => {
    expect((await preset('标题：x', dp.sign({ sub: 'data-plane', aud: 'model-gateway', typ: 'review' } as never, 120))).status).toBe(401);
    expect((await preset('标题：x', server.sign({ sub: 'server', aud: 'model-gateway', typ: 'review' } as never, 120))).status).toBe(401);
  });

  it('REQ-EGR-003 pr1：超时与后端错误即不可用', async () => {
    await expect(reviewPreset({ direct: () => Promise.reject(new ReviewFailed('timeout')) }, '说明')).rejects.toBeInstanceOf(ReviewFailed);
    await expect(reviewPreset({ direct: async () => '{}' }, 'x'.repeat(16 * 1024 + 1))).rejects.toBeInstanceOf(ReviewFailed);
  });
});
