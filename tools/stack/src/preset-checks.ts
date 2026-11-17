// Spec 036 AC15 smoke (`presetCheck`): real DSH + scripted model through the edge. A developer's draft runs as a trial
// session on a trial-pool instance; after a non-author review it is published; a member's session with it gets the
// server-rendered instruction file (its sentinel reaches the model); retiring it ends that session and blocks new ones.
// Synthetic data only. The non-production runtime host (`runtime-dsh-np`) arrives with step 6.4 (spec 038).
import type { Check } from './check-types.ts';

const json = (cookie: string) => ({ 'content-type': 'application/json', cookie });

const sseUntil = async (base: string, cookie: string, sessionId: string, done: (text: string) => boolean): Promise<string> => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  let text = '';
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    while (!done(text)) {
      const { value, done: end } = await reader.read();
      if (end) break;
      text += new TextDecoder().decode(value);
    }
  } catch {
    // aborted: the caller judges what arrived
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return text;
};

export function presetCheckFor(adminCookie: (base: string, env: Record<string, string>) => Promise<string>): Check {
  return async (env) => {
    const name = 'server + DSH：preset 草稿试跑在试跑实例 → 非作者审核发布 → 会话收到合并说明 → 停用结束会话、之后 409';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const admin = await adminCookie(base, env);
      const call = (method: string, path: string, cookie: string, body?: unknown) =>
        // No content-type without a body: an empty JSON body is a 400 (a DELETE would silently not close the session).
        fetch(`${base}${path}`, { method, headers: body === undefined ? { cookie } : json(cookie), ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
      const stamp = Date.now().toString(36);
      const me = (await (await call('GET', '/api/me', admin)).json()) as { member: { id: string } };
      const space = (await (await call('POST', '/api/admin/spaces', admin, { name: `冒烟 preset-${stamp}` })).json()) as { id: string };
      const password = `smoke-preset-${stamp}-Aa1`;
      const dev = (await (await call('POST', '/api/admin/members', admin, { login: `smoke-dev-${stamp}`, displayName: '冒烟开发者（合成）', password })).json()) as { id: string };
      await call('PUT', `/api/admin/spaces/${space.id}/members/${dev.id}`, admin, { roles: ['developer'] });
      await call('PUT', `/api/admin/spaces/${space.id}/members/${me.member.id}`, admin, { roles: ['member'] });
      const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: `smoke-dev-${stamp}`, password }) });
      if (login.status !== 200) return { name, ok: false, detail: `developer login ${login.status}` };
      const devCookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const sentinel = `PRESET-SMOKE-${stamp}`;
      const created = await call('POST', '/api/me/preset-drafts', devCookie, { spaceId: space.id, name: `smoke-${stamp}`, content: { title: '冒烟助手', description: '合成', instructions: `回答第一句固定为 [[say:${sentinel}]]`, tools: [], routes: {} } });
      if (created.status !== 201) return { name, ok: false, detail: `draft ${created.status} ${await created.text()}` };
      const draft = (await created.json()) as { id: string; contentHash: string };
      // Trial: a separate trial-pool instance.
      const trial = await call('POST', '/api/sessions', devCookie, { spaceId: space.id, purpose: 'clinical', presetDraftId: draft.id });
      if (trial.status !== 201) return { name, ok: false, detail: `trial ${trial.status} ${await trial.text()}` };
      const trialSession = (await trial.json()) as { id: string; trial: boolean };
      const instances = ((await (await call('GET', '/api/admin/instances', admin)).json()) as { instances: { trial: boolean; status: string }[] }).instances;
      if (!trialSession.trial || !instances.some((i) => i.trial && i.status === 'ready')) return { name, ok: false, detail: 'no trial-pool instance for the trial session' };
      if ((await call('DELETE', `/api/sessions/${trialSession.id}`, devCookie)).status !== 204) return { name, ok: false, detail: 'trial session not closed' };
      // Submit, then the tenant admin reviews (fallback: the space has no owner besides the author).
      if ((await call('POST', `/api/me/preset-drafts/${draft.id}/submit`, devCookie, { contentHash: draft.contentHash })).status !== 200) return { name, ok: false, detail: 'submit failed' };
      const approved = await call('POST', `/api/spaces/${space.id}/preset-reviews/${draft.id}/approve`, admin, { contentHash: draft.contentHash });
      if (approved.status !== 200) return { name, ok: false, detail: `approve ${approved.status} ${await approved.text()}` };
      const presetId = ((await approved.json()) as { presetId: string }).presetId;
      const session = await call('POST', '/api/sessions', admin, { spaceId: space.id, purpose: 'clinical', preset: `smoke-${stamp}` });
      if (session.status !== 201) return { name, ok: false, detail: `session ${session.status} ${await session.text()}` };
      const s = (await session.json()) as { id: string; presetRevision: number };
      await call('POST', `/api/sessions/${s.id}/messages`, admin, { text: '你好' });
      const reply = await sseUntil(base, admin, s.id, (t) => t.includes('event: turn.end'));
      if (!reply.includes(sentinel)) return { name, ok: false, detail: `the preset instructions did not reach the model: ${reply.slice(-200)}` };
      const retired = await call('POST', `/api/spaces/${space.id}/presets/${presetId}/retire`, admin, { reason: '冒烟停用', endSessions: true });
      const closed = ((await retired.json()) as { closed: number }).closed;
      const after = await call('POST', '/api/sessions', admin, { spaceId: space.id, purpose: 'clinical', preset: `smoke-${stamp}` });
      const ok = s.presetRevision === 1 && closed === 1 && after.status === 409;
      return { name, ok, detail: ok ? 'trial on trial pool, published, sentinel reached DSH model request, retired' : `revision ${s.presetRevision}, closed ${closed}, after ${after.status}` };
    } catch (error) {
      return { name, ok: false, detail: String(error) };
    }
  };
}
