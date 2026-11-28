// Spec 056 package D: the 评测与反馈 / 产物中心 demo seed — synthetic cases that pass the server's own case rules, idempotent
// creation, the doctor's feedback and artifact on an ended turn read from the event stream. fetch is stubbed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normaliseCases } from '../../../packages/core/src/evaluation/index.ts';
import { DEMO_ARTIFACT, DEMO_EVAL_CASES, DEMO_EVAL_SET, seedQualityDemo } from '../src/demo-seed-quality.ts';

afterEach(() => vi.unstubAllGlobals());

const SPACE = '33333333-3333-4333-8333-333333333333';
const SESSION = '44444444-4444-4444-8444-444444444444';
const ART = '55555555-5555-4555-8555-555555555555';

function stub(routes: Record<string, (body: unknown) => { status: number; body?: unknown; sse?: string }>) {
  const calls: { key: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${url.replace('http://edge', '')}`;
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ key, body });
      const r = routes[key]?.(body) ?? { status: 404, body: { code: 'not-found' } };
      if (r.sse !== undefined) return new Response(r.sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
    }),
  );
  return calls;
}

describe('规格 056 评测与产物演示数据', () => {
  it('REQ-EVL-001 演示用例符合服务端的用例规则（合成、无疑似真实标识）', () => {
    expect(normaliseCases(DEMO_EVAL_CASES)).toHaveLength(3);
  });

  it('REQ-ART-001 建评测集、医生对已结束的一轮点踩并沉淀为空间产物；再次运行不重复', async () => {
    let sets: { name: string }[] = [];
    let artifacts: { title: string }[] = [];
    const calls = stub({
      'GET /api/admin/spaces': () => ({ status: 200, body: [{ id: SPACE, name: '演示内科', status: 'active' }] }),
      [`GET /api/admin/spaces/${SPACE}/eval-sets`]: () => ({ status: 200, body: { sets } }),
      [`POST /api/admin/spaces/${SPACE}/eval-sets`]: (b) => ((sets = [{ name: (b as { name: string }).name }]), { status: 201, body: {} }),
      'GET /api/artifacts?view=mine': () => ({ status: 200, body: { artifacts } }),
      'GET /api/sessions': () => ({ status: 200, body: [{ id: SESSION, spaceId: SPACE, status: 'active' }] }),
      [`GET /api/sessions/${SESSION}/events`]: () => ({ status: 200, sse: 'id: 1\nevent: session.started\ndata: {}\n\nid: 2\nevent: user.message\ndata: {}\n\nid: 3\nevent: message.delta\ndata: {}\n\nid: 4\nevent: turn.end\ndata: {}\n\n' }),
      [`PUT /api/sessions/${SESSION}/feedback/2`]: () => ({ status: 200, body: {} }),
      'POST /api/artifacts': (b) => ((artifacts = [{ title: (b as { title: string }).title }]), { status: 201, body: { id: ART } }),
      [`POST /api/artifacts/${ART}/submit`]: () => ({ status: 200, body: {} }),
    });
    const log: string[] = [];
    await seedQualityDemo({ base: 'http://edge', adminCookie: 'guling_session=a', doctorCookie: 'guling_session=d' }, (s) => void log.push(s));
    expect(calls.find((c) => c.key === `POST /api/admin/spaces/${SPACE}/eval-sets`)!.body).toEqual({ name: DEMO_EVAL_SET, cases: DEMO_EVAL_CASES });
    expect(calls.find((c) => c.key === `PUT /api/sessions/${SESSION}/feedback/2`)!.body).toMatchObject({ rating: 'down' });
    // The artifact request carries no content: the server takes it from the session's events.
    expect(calls.find((c) => c.key === 'POST /api/artifacts')!.body).toEqual({ sessionId: SESSION, seq: 2, title: DEMO_ARTIFACT, scope: 'space' });
    expect(calls.some((c) => c.key === `POST /api/artifacts/${ART}/submit`)).toBe(true);
    const n = calls.length;
    await seedQualityDemo({ base: 'http://edge', adminCookie: 'guling_session=a', doctorCookie: 'guling_session=d' }, (s) => void log.push(s));
    expect(calls.slice(n).filter((c) => c.key.startsWith('POST') || c.key.startsWith('PUT'))).toEqual([]);
    expect(log.at(-1)).toContain('已存在');
  });

  it('没有演示空间时跳过', async () => {
    stub({ 'GET /api/admin/spaces': () => ({ status: 200, body: [] }) });
    const log: string[] = [];
    await seedQualityDemo({ base: 'http://edge', adminCookie: 'guling_session=a' }, (s) => void log.push(s));
    expect(log).toEqual(['评测与产物演示：没有空间 演示内科，跳过']);
  });
});
