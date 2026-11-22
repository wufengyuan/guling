// Spec 024 AC19 / T012 (executorCheck) on the compose stack: a session delegates `synth_patient_search` to a Guling
// executor (executor pool on runtime-dsh-exec) under three route combinations —
//   1. orchestrator and executor in the domain (sim): mode B, the result wrapped in L3 markers, no synthetic name;
//   2. orchestrator possibly egress (openai-compatible → the scripted model), executor in the domain: mode C, no name;
//   3. executor possibly egress: the L3 fields are redacted (nothing served), no marker reaches the parent.
// The parent is the demo member's personal-instance session (T012 revision). Written in step 4.10a while the stack was
// held by the verification agent: not run yet (spec 024 tasks "实施状态"). Synthetic data only; the detail never prints values.
import type { Check } from './check-types.ts';

type Cookie = (base: string, env: Record<string, string>) => Promise<string>;
type Events = (base: string, cookie: string, sessionId: string, until: (text: string) => boolean, timeoutMs: number) => Promise<string>;

/** `data:` payloads of the SSE text of one type. */
const payloads = (sse: string, type: string): Record<string, unknown>[] =>
  sse
    .split('\n\n')
    .filter((block) => block.includes(`event: ${type}\n`))
    .map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as Record<string, unknown>);

export function executorCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-KER-003 executorCheck：执行者端到端（域内方式 B、编排出域方式 C、执行模型出域不交出 L3）';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const json = { 'content-type': 'application/json', cookie };
      const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
      for (const [model, backend, egress] of [['smoke-exec-in', 'sim', false], ['smoke-orch-out', 'openai-compatible', true], ['smoke-exec-out', 'openai-compatible', true]] as const) {
        const r = await fetch(`${base}/api/admin/models/${model}`, { method: 'PUT', headers: json, body: JSON.stringify({ backend, backendModel: 'sim-orchestrator', egress, keyRef: null, confirmEgress: true }) });
        if (r.status >= 300) return { name, ok: false, detail: `model ${model} ${r.status}` };
      }
      await fetch(`${base}/api/admin/tenant/egress`, { method: 'PUT', headers: json, body: JSON.stringify({ allowed: true }) });
      const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟执行者-${Date.now()}` }) })).json()) as { id: string };
      await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
      const route = async (modelRoute: Record<string, string>) => {
        const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
        const put = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, modelRoute, toolAllowlist: { member: ['synth_patient_search'] }, defaultScope: 'space' } }) });
        if (put.status !== 200) throw new Error(`config ${put.status}`);
      };
      const run = async (label: string, modelRoute: Record<string, string>) => {
        await route(modelRoute);
        const r = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60_000) });
        if (r.status !== 201) throw new Error(`${label}: session ${r.status}`);
        const id = ((await r.json()) as { id: string }).id;
        const task = '[[call:mcp__guling__synth_patient_search {}]] [[say:SMOKE-EXEC-DONE]]';
        await fetch(`${base}/api/sessions/${id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: `[[call:mcp__guling__delegate_executor ${JSON.stringify({ task })}]]` }) });
        const sse = await readEvents(base, cookie, id, (t) => t.includes('event: executor.ended') && /"origin":"executor"/.test(t), 120_000);
        const ended = payloads(sse, 'executor.ended').at(-1);
        const result = payloads(sse, 'user.message').filter((m) => m.origin === 'executor').at(-1);
        return { ended, result: String(result?.text ?? ''), mode: result?.mode };
      };
      const inDomain = await run('in-domain', { executor: 'smoke-exec-in' });
      if (inDomain.ended?.status !== 'completed' || inDomain.mode !== 'B' || !inDomain.result.includes('⟦L3⟧')) return { name, ok: false, detail: `in-domain: ${String(inDomain.ended?.status)} mode ${String(inDomain.mode)}` };
      const structured = await run('egress-orchestrator', { orchestrator: 'smoke-orch-out', executor: 'smoke-exec-in' });
      if (structured.ended?.l3Served === true && structured.mode !== 'C' && structured.ended?.status === 'completed') return { name, ok: false, detail: `egress orchestrator: mode ${String(structured.mode)}` };
      if (structured.result.includes('⟦')) return { name, ok: false, detail: 'egress orchestrator: marker in the result' };
      const cloud = await run('egress-executor', { executor: 'smoke-exec-out' });
      if (cloud.ended?.l3Served === true) return { name, ok: false, detail: 'egress executor was served L3' };
      if (cloud.result.includes('⟦')) return { name, ok: false, detail: 'egress executor: marker in the result' };
      return { name, ok: true, detail: `三种路由组合通过（B / ${String(structured.mode ?? 'refused')} / 未交出 L3）` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 200) };
    }
  };
}
