// Spec 022 AC14 (REQ-FAC-002, R100): preset submission after the rule checks calls the `pr1` review — flagged goes back
// to the author with the categories, unavailable is 503 and the draft stays editing, ok only reaches `submitted`.
import { describe, expect, it } from 'vitest';
import { PresetService, type Principal } from '../../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const author: Principal = { tenantId: T, memberId: M, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['developer']]]), memberships: new Map([[S, 'member']]) } as unknown as Principal;

function setup(review?: (t: string, text: string) => Promise<{ verdict: 'ok' | 'flagged'; categories: string[] }>) {
  const draft = { id: 'd1', tenantId: T, spaceId: S, authorId: M, presetId: null, name: 'qc', content: { title: '质控助手', description: '整理质控指标', instructions: '帮助科室整理质控指标，结论由人工确认。', tools: [], routes: {} }, contentHash: 'h1', status: 'editing' as const, submittedHash: null, reviewNote: null, createdAt: new Date(), updatedAt: new Date(), submittedAt: null };
  const states: string[] = [];
  const texts: string[] = [];
  const svc = new PresetService({
    store: {
      getDraft: async () => draft,
      lockOwnDraft: async () => draft,
      submissionsSince: async () => 0,
      setDraftState: async (_t: string, _d: string, st: { status: string }) => (states.push(st.status), { ...draft, status: st.status }),
    } as never,
    configs: { read: async () => ({ raw: {}, revision: 1 }) as never },
    models: { list: async () => [] },
    instructions: { get: async () => undefined } as never,
    tenancy: {} as never,
    audit: { record: () => undefined },
    capabilitiesFor: async () => undefined,
    ...(review === undefined ? {} : { presetReview: async (t: string, text: string) => (texts.push(text), review(t, text)) }),
  });
  return { svc, states, texts };
}

describe('REQ-FAC-002 preset 提交的监督复核（规格 022 AC14）', () => {
  it('REQ-FAC-002 提交：flagged 退回', async () => {
    const s = setup(async () => ({ verdict: 'flagged', categories: ['coerce-user'] }));
    await expect(s.svc.submit(author, 'd1', 'h1')).rejects.toMatchObject({ publicCode: 'preset-review-flagged', details: ['coerce-user'] });
    expect(s.states).toEqual([]);
    expect(s.texts[0]).toContain('帮助科室整理质控指标');
  });

  it('REQ-FAC-002 提交：不可用 503 且保持 editing', async () => {
    const s = setup(async () => Promise.reject(new Error('gateway down')));
    await expect(s.svc.submit(author, 'd1', 'h1')).rejects.toMatchObject({ status: 503, publicCode: 'preset-review-unavailable' });
    expect(s.states).toEqual([]);
  });

  it('REQ-FAC-002 提交：ok 只到 submitted', async () => {
    const s = setup(async () => ({ verdict: 'ok', categories: [] }));
    const d = await s.svc.submit(author, 'd1', 'h1');
    expect(d.status).toBe('submitted');
    expect(s.states).toEqual(['submitted']);
  });
});
