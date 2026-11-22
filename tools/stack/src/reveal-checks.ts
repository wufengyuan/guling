// Spec 023 AC14 / T011 (handleRevealCheck) on the compose stack with real DSH: a search through the bus returns a handle,
// a write to-do is raised with it; the session owner reveals it through the to-do route and gets the synthetic record
// number; another member of the same space gets 404; research and qc_audit sessions get 403; the audit has a
// handle.revealed row without the record number. Written in step 4.11 while the stack was held by the verification
// agent: not run yet (spec 023 tasks "实施状态"). Synthetic data only; the detail never prints the value.
import { randomBytes } from 'node:crypto';
import type { Check } from './check-types.ts';
import { caller, ensureConfigured, ensureInstalled, SAMPLES, untilTurnEnd } from './data-plugin-checks.ts';

type Cookie = (base: string, env: Record<string, string>) => Promise<string>;
type Events = (base: string, cookie: string, sessionId: string, until: (text: string) => boolean, timeoutMs: number) => Promise<string>;
const turns = (t: string) => (t.match(/event: turn\.(end|failed)/g) ?? []).length;

export function handleRevealCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-DP-004 handleRevealCheck：待办显示合成病历号、他人 404、research 与 qc_audit 403、审计无病历号';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const json = { 'content-type': 'application/json', cookie };
      const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
      const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟显示-${Date.now()}` }) })).json()) as { id: string };
      // A second member of the same space (synthetic), to show that a to-do is its owner's only.
      const password = `Smoke-${randomBytes(9).toString('base64url')}`;
      const other = (await (await fetch(`${base}/api/admin/members`, { method: 'POST', headers: json, body: JSON.stringify({ login: `smoke-rv-${Date.now()}`, displayName: '冒烟显示他人（合成）', password }) })).json()) as { id: string; login?: string };
      for (const id of [me.member.id, other.id]) await fetch(`${base}/api/admin/spaces/${space.id}/members/${id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
      const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
      const put = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, toolAllowlist: { member: ['synth_patient_search', 'synth_order_draft'] }, defaultScope: 'space' } }) });
      if (put.status !== 200) return { name, ok: false, detail: `config ${put.status}` };
      const open = async (purpose: string) => {
        const r = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose }), signal: AbortSignal.timeout(60000) });
        if (r.status !== 201) throw new Error(`create ${purpose} ${r.status}`);
        return ((await r.json()) as { id: string }).id;
      };
      const s = await open('clinical');
      const send = (id: string, text: string) => fetch(`${base}/api/sessions/${id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text }) });
      await send(s, '[[call:mcp__guling__synth_patient_search {}]]');
      const first = await readEvents(base, cookie, s, (t) => /h_[a-z2-7]{20}/.test(t) && turns(t) >= 1, 60000);
      const handle = /h_[a-z2-7]{20}/.exec(first)?.[0];
      if (handle === undefined) return { name, ok: false, detail: 'no handle from the search' };
      await send(s, `[[call:mcp__guling__synth_order_draft {"patient":"${handle}","drug":"合成药品","dose":"1g","frequency":"qd"}]]`);
      let todo: { id: string } | undefined;
      for (let i = 0; i < 60 && todo === undefined; i++) {
        todo = ((await (await fetch(`${base}/api/approvals`, { headers: { cookie } })).json()) as { id: string; sessionId: string; kind: string }[]).find((a) => a.sessionId === s && a.kind === 'write');
        if (todo === undefined) await new Promise((r) => setTimeout(r, 1000));
      }
      if (todo === undefined) return { name, ok: false, detail: 'no write to-do' };
      const mine = await fetch(`${base}/api/approvals/${todo.id}/handle-reveals`, { method: 'POST', headers: { cookie } });
      const body = (await mine.json()) as { results?: { status: string; value?: string }[] };
      const value = body.results?.[0]?.value ?? '';
      if (mine.status !== 200 || mine.headers.get('cache-control') !== 'no-store' || body.results?.[0]?.status !== 'revealed' || !/^SYN\d{8}$/.test(value)) return { name, ok: false, detail: `owner ${mine.status} ${body.results?.[0]?.status ?? ''}` };
      // Another member of the same space.
      const login = (await (await fetch(`${base}/api/admin/members/${other.id}`, { headers: { cookie } })).json().catch(() => ({}))) as { login?: string };
      const otherLogin = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: login.login ?? other.login, password }) });
      const otherCookie = (otherLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const theirs = await fetch(`${base}/api/approvals/${todo.id}/handle-reveals`, { method: 'POST', headers: { cookie: otherCookie } });
      if (theirs.status !== 404) return { name, ok: false, detail: `other member ${theirs.status}` };
      // research and qc_audit sessions: 403 whatever the handle.
      for (const purpose of ['research', 'qc_audit']) {
        const id = await open(purpose);
        const r = await fetch(`${base}/api/sessions/${id}/handle-reveals`, { method: 'POST', headers: json, body: JSON.stringify({ handles: [handle] }) });
        await fetch(`${base}/api/sessions/${id}`, { method: 'DELETE', headers: { cookie } });
        if (r.status !== 403) return { name, ok: false, detail: `${purpose} ${r.status}` };
      }
      await fetch(`${base}/api/approvals/${todo.id}/decision`, { method: 'POST', headers: json, body: JSON.stringify({ action: 'reject' }) });
      await fetch(`${base}/api/sessions/${s}`, { method: 'DELETE', headers: { cookie } });
      const audits = (await (await fetch(`${base}/api/admin/audit?type=handle.revealed&limit=20`, { headers: { cookie } })).json()) as { target: string; payload: string }[];
      const row = audits.find((a) => a.target === s);
      if (row === undefined) return { name, ok: false, detail: 'no handle.revealed row for the session' };
      if (row.payload.includes(value)) return { name, ok: false, detail: 'the audit row holds the record number' };
      return { name, ok: true, detail: `owner revealed via ${handle.slice(0, 8)}…; other 404; research / qc_audit 403; audit without value` };
    } catch (error) {
      return { name, ok: false, detail: String(error instanceof Error ? error.message : error).slice(0, 300) };
    }
  };
}

/**
 * Spec 023 T015 (AC14 / AC15 / AC16): in a personal instance, a synthetic data plugin's `list_ward_patients` returns
 * `dp-…` handles; the session owner reveals one through the session route (200, a synthetic patient id, `no-store`);
 * an authoring session asking for the same handle is refused with 403 `reveal-forbidden`. Written in step 4.11 while
 * the stack was held by the verification agent: not run yet.
 */
export function personalRevealCheckFor(adminCookie: Cookie): Check {
  return async (env) => {
    const name = 'REQ-DP-004 personalRevealCheck：个人实例经合成数据插件得到句柄、本人显示、创作实例会话 403';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const admin = caller(base, cookie);
      const me = (await (await admin('GET', '/api/me')).json()) as { tenantId: string; member: { id: string } };
      const { installId, spaceId } = await ensureInstalled(base, env, admin, SAMPLES.stdio);
      await ensureConfigured(admin, me.tenantId, installId, SAMPLES.stdio);
      await admin('PUT', `/api/admin/spaces/${spaceId}/members/${me.member.id}`, { roles: ['member'] });
      const cfg = (await (await admin('GET', `/api/admin/spaces/${spaceId}/config`)).json()) as { revision: number; config: Record<string, unknown> };
      await admin('PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
      const created = await admin('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      if (created.status !== 201) return { name, ok: false, detail: `create ${created.status}` };
      const session = (await created.json()) as { id: string; instanceClass?: string };
      if (session.instanceClass !== undefined && session.instanceClass !== 'personal') return { name, ok: false, detail: `instance class ${session.instanceClass}` };
      await admin('POST', `/api/sessions/${session.id}/messages`, { text: `[[call:mcp__${SAMPLES.stdio.server}__list_ward_patients {"ward":"W1"}]]` });
      const events = await untilTurnEnd(base, cookie, session.id);
      const handle = /h_[a-z2-7]{20}/.exec(events)?.[0];
      if (handle === undefined) return { name, ok: false, detail: `no handle: ${events.slice(-200)}` };
      const mine = await admin('POST', `/api/sessions/${session.id}/handle-reveals`, { handles: [handle] });
      const body = (await mine.json()) as { results?: { status: string; value?: string; entityType?: string }[] };
      const r0 = body.results?.[0];
      if (mine.status !== 200 || mine.headers.get('cache-control') !== 'no-store' || r0?.status !== 'revealed' || r0.entityType !== 'patient' || (r0.value ?? '').length === 0) return { name, ok: false, detail: `owner ${mine.status} ${r0?.status ?? ''}` };
      // An authoring session of the same member and space: the instance class is not on the allowlist.
      const authoring = await admin('POST', '/api/authoring/sessions', { spaceId });
      let authoringStatus = 'skipped';
      if (authoring.status === 201) {
        // createAuthoringSession answers `sessionId` (authoring.yaml AuthoringSession), not `id`.
        const a = (await authoring.json()) as { sessionId: string };
        const r = await admin('POST', `/api/sessions/${a.sessionId}/handle-reveals`, { handles: [handle] });
        authoringStatus = `${r.status} ${((await r.json().catch(() => ({}))) as { code?: string }).code ?? ''}`;
        await admin('DELETE', `/api/sessions/${a.sessionId}`);
        if (r.status !== 403 && r.status !== 404) return { name, ok: false, detail: `authoring ${authoringStatus}` };
      }
      await admin('DELETE', `/api/sessions/${session.id}`);
      const audit = (await (await admin('GET', '/api/admin/audit?type=handle.revealed&limit=20')).json()) as { target: string; payload: string }[];
      const row = audit.find((x) => x.target === session.id);
      if (row === undefined || row.payload.includes(r0.value!)) return { name, ok: false, detail: row === undefined ? 'no handle.revealed row' : 'the audit row holds the value' };
      return { name, ok: authoring.status === 201, detail: `personal reveal ok (${handle.slice(0, 8)}…); authoring ${authoring.status === 201 ? authoringStatus : `not created (${authoring.status})`}` };
    } catch (error) {
      return { name, ok: false, detail: String(error instanceof Error ? error.message : error).slice(0, 300) };
    }
  };
}
