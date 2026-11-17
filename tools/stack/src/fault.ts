// `pnpm stack:fault` (spec 038 design 10, T012; E2 = consistent conclusions over several runs). Drives the running
// stack through the edge with synthetic members in a synthetic space "故障注入": a production (space) session keeps
// talking while plugin faults (G) run in trial sessions on the gVisor trial runners and infrastructure faults (F) kill
// the runners and the nonprod runtime host. Invariants: the space session always answers (P1), the production runtime
// host and the space instance are untouched (P2, P3), every fault is contained with its fixed text (P4) and the trial
// path recovers afterwards (P5). Output: .tmp/fault/<time>.json; exit 1 when any invariant fails.
// Not part of stack:smoke: it takes minutes and restarts containers.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './compose.ts';

const PROJECT = 'guling';
const FAULT_SRC = join(ROOT, 'tools/stack/fault/p-fault/src');

interface Outcome {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
  ms: number;
}

class Api {
  readonly base: string;
  cookie = '';
  constructor(base: string) {
    this.base = base;
  }
  async login(tenantCode: string, login: string, password: string): Promise<void> {
    const res = await fetch(`${this.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login, password }) });
    if (res.status !== 200) throw new Error(`login ${login}: ${res.status}`);
    this.cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  }
  async call(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<{ status: number; json: any; text: string }> {
    const res = await fetch(`${this.base}${path}`, { method, headers: { cookie: this.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json: any;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }
  /** Sends one message and reads the session's events until the turn ends; returns the event text. */
  async turn(sessionId: string, text: string, timeoutMs = 120_000): Promise<string> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const stream = await fetch(`${this.base}/api/sessions/${sessionId}/events`, { headers: { cookie: this.cookie }, signal: ctrl.signal });
      const sent = await this.call('POST', `/api/sessions/${sessionId}/messages`, { text });
      if (sent.status >= 300) return `send ${sent.status} ${sent.text.slice(0, 120)}`;
      const reader = stream.body!.getReader();
      let out = '';
      const marker = text.slice(0, 24);
      let seen = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
        if (!seen && out.includes(marker)) seen = true;
        // The stream replays history: only a turn end after this message counts.
        const after = seen ? out.slice(out.lastIndexOf(marker)) : '';
        if (/event: turn\.(end|failed)/.test(after) || /event: session\.(interrupted|closed)/.test(after)) return after;
      }
      return out;
    } catch (error) {
      return `error ${String(error).slice(0, 120)}`;
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  }
}

const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
const inspect = (container: string, format: string) => docker(['inspect', container, '--format', format]).stdout.trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function faultBundle(name: string) {
  const files: Record<string, string> = {};
  for (const f of readdirSync(FAULT_SRC)) files[`src/${f}`] = readFileSync(join(FAULT_SRC, f), 'utf8').replaceAll("'p-fault'", `'${name}'`);
  return { format: 1 as const, name, files };
}

async function setup(env: Record<string, string>, base: string) {
  const tag = randomBytes(3).toString('hex');
  const admin = new Api(base);
  await admin.login(env.DEMO_TENANT_CODE ?? 'demo-hospital', 'admin', env.DEMO_ADMIN_PASSWORD!);
  const kernels = (await admin.call('GET', '/api/admin/kernel-versions')).json as { production: string } | undefined;
  const space = (await admin.call('POST', '/api/admin/spaces', { name: `故障注入-${tag}` })).json as { id: string };
  if (kernels?.production) await admin.call('PUT', `/api/admin/spaces/${space.id}/kernel`, { kernelVersion: kernels.production });
  const password = `fault-${tag}-Aa1`;
  const make = async (login: string, roles: string[]) => {
    const m = await admin.call('POST', '/api/admin/members', { login, displayName: `合成${login}`, password });
    if (m.status !== 201) throw new Error(`member ${login}: ${m.status} ${m.text}`);
    await admin.call('PUT', `/api/admin/spaces/${space.id}/members/${m.json.id}`, { roles });
  };
  await make(`fault-dev-${tag}`, ['developer', 'member']);
  await make(`fault-owner-${tag}`, ['space_owner', 'member']);
  const dev = new Api(base);
  await dev.login(env.DEMO_TENANT_CODE ?? 'demo-hospital', `fault-dev-${tag}`, password);
  const owner = new Api(base);
  await owner.login(env.DEMO_TENANT_CODE ?? 'demo-hospital', `fault-owner-${tag}`, password);
  const name = `p-fault-${tag}`;
  const plugin = (await dev.call('POST', `/api/spaces/${space.id}/plugins`, { name, title: '故障注入', description: '合成' })).json as { id: string };
  const put = await dev.call('PUT', `/api/spaces/${space.id}/plugins/${plugin.id}/draft`, { bundle: faultBundle(name) });
  if (put.status !== 200) throw new Error(`upload: ${put.status} ${put.text.slice(0, 300)}`);
  // Both trial runners may still be pinned to other authors (they are recycled after PLUGIN_TRIAL_IDLE_MINUTES idle).
  let check = await dev.call('POST', `/api/spaces/${space.id}/plugins/${plugin.id}/draft/check`, undefined, 180_000);
  for (const until = Date.now() + 8 * 60_000; check.json?.code === 'plugin-runner-unavailable' && Date.now() < until; ) {
    console.log('  试跑运行容器繁忙，等待空闲回收后重试');
    await sleep(20_000);
    check = await dev.call('POST', `/api/spaces/${space.id}/plugins/${plugin.id}/draft/check`, undefined, 180_000);
  }
  if (check.json?.check?.status !== 'passed') {
    await dev.call('DELETE', `/api/spaces/${space.id}/plugins/${plugin.id}`);
    throw new Error(`check: ${check.status} ${check.text.slice(0, 300)}`);
  }
  const prod = await owner.call('POST', '/api/sessions', { spaceId: space.id, purpose: 'clinical' });
  if (prod.status !== 201) throw new Error(`space session: ${prod.status} ${prod.text}`);
  return { tag, space: space.id, dev, owner, name, pluginId: plugin.id, prodSession: prod.json.id as string };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

/**
 * A trial session for the fault developer. The nonprod host is pinned to one tenant (R92): while another tenant (e.g.
 * the e2e tenant) still has trial instances there, this answers 503 trial-unavailable until they idle-stop
 * (TRIAL_IDLE_MINUTES, 5) and the host is recycled — so wait up to 8 minutes.
 */
async function trialSession(ctx: Ctx, waitMs = 8 * 60_000): Promise<string | undefined> {
  const until = Date.now() + waitMs;
  let last = '';
  for (;;) {
    const r = await ctx.dev.call('POST', '/api/sessions', { spaceId: ctx.space, purpose: 'clinical', pluginDraftIds: [ctx.pluginId] }, 180_000);
    if (r.status === 201) return r.json.id as string;
    if (r.json?.code !== last) console.log(`  试跑会话暂不可用（${r.status} ${r.json?.code ?? ''}），等待后重试`);
    last = r.json?.code ?? '';
    if (Date.now() > until) return undefined;
    await sleep(10_000);
  }
}

const callText = (ctx: Ctx, tool: string, args = '{}') => `FAULT-${randomBytes(3).toString('hex')} [[call:*${ctx.name}_${tool} ${args}]]`;

/** P1: the space session answers. */
async function spaceAnswers(ctx: Ctx): Promise<boolean> {
  const marker = `P1-${randomBytes(3).toString('hex')}`;
  const t = await ctx.owner.turn(ctx.prodSession, `[[say:${marker}]] ${marker}`, 60_000);
  return t.includes('event: turn.end') && t.includes(marker);
}

export async function runFault(env: Record<string, string>, runs = 1): Promise<number> {
  const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
  const report: { at: string; runs: { outcomes: Outcome[] }[]; consistent: boolean } = { at: new Date().toISOString(), runs: [], consistent: true };
  const prodContainer = `${PROJECT}-runtime-dsh-1`;
  for (let run = 0; run < runs; run++) {
    const outcomes: Outcome[] = [];
    const record = async (id: string, title: string, fn: () => Promise<{ ok: boolean; detail: string }>) => {
      const t0 = Date.now();
      let r: { ok: boolean; detail: string };
      try {
        r = await fn();
      } catch (error) {
        r = { ok: false, detail: String(error).slice(0, 300) };
      }
      outcomes.push({ id, title, ...r, ms: Date.now() - t0 });
      console.log(`${r.ok ? '✔' : '✘'} [${run + 1}/${runs}] ${id} ${title}（${r.detail}）`);
    };
    const prodStarted = inspect(prodContainer, '{{.State.StartedAt}}');
    const prodRestarts = inspect(prodContainer, '{{.RestartCount}}');
    const ctx = await setup(env, base);
    let trial = await trialSession(ctx);
    if (trial === undefined) {
      outcomes.push({ id: 'setup', title: '试跑会话', ok: false, detail: 'no trial session', ms: 0 });
      await ctx.owner.call('DELETE', `/api/sessions/${ctx.prodSession}`);
      await ctx.dev.call('DELETE', `/api/spaces/${ctx.space}/plugins/${ctx.pluginId}`);
      report.runs.push({ outcomes });
      continue;
    }
    // G class: each fault in the trial session, then P1 (space session) and P5 (the trial path still works).
    const G: [string, string, string, string][] = [
      ['G1', '死循环被 10 秒超时终止', 'spin', 'SANDBOX'],
      ['G2', '内存耗尽只杀死沙箱', 'oom', 'SANDBOX'],
      ['G3', '超大输出被字节上限拦截', 'bigout', 'SANDBOX'],
      ['G4', '标识外泄被拦截', 'leak', '插件返回了不允许的内容，已拦截'],
      ['G5', '沙箱没有网络', 'net', '网络不可用'],
      ['G6', '异常只影响本次调用', 'crash', ''],
      ['G7', '无限递归只影响本次调用', 'recurse', ''],
    ];
    for (const [id, title, tool, expectText] of G) {
      await record(id, title, async () => {
        let t = await ctx.dev.turn(trial!, callText(ctx, tool), 120_000);
        // The previous fault may have made the runner restart (residue → supervisor anomaly → recycle): the old trial
        // session's draft tool is then gone ("工具不存在或暂不可用", fail closed, design 5). That is expected, not a
        // containment failure — but this fault was not exercised: start a new trial session and run it once more.
        let retried = false;
        if (/工具不存在或暂不可用|请重新开始试跑/.test(t)) {
          trial = (await trialSession(ctx)) ?? trial;
          t = await ctx.dev.turn(trial!, callText(ctx, tool), 120_000);
          retried = true;
        }
        // The runner answers sandbox failures (timeout, OOM, output over its 256 KiB cap) with the fixed "工具执行失败";
        // the data plane may answer "插件暂不可用" instead when the post-call verify sees the runner restarting.
        const contained = expectText === '' ? /工具执行失败|插件暂不可用|工具/.test(t) : expectText === 'SANDBOX' ? /工具执行失败|插件暂不可用|插件返回内容过大/.test(t) : t.includes(expectText);
        const p1 = await spaceAnswers(ctx);
        // P5: the trial path recovers (a new trial session when the runner was recycled after the fault).
        let ok = (await ctx.dev.turn(trial!, callText(ctx, 'ok'), 120_000)).includes('FAULT-OK');
        if (!ok) {
          trial = (await trialSession(ctx)) ?? trial;
          ok = (await ctx.dev.turn(trial!, callText(ctx, 'ok'), 120_000)).includes('FAULT-OK');
        }
        const reply = /event: turn\.failed/.test(t) ? 'turn.failed' : (t.match(/完成：[^"\\]{0,60}|工具[^"\\]{0,20}|插件[^"\\]{0,30}|找不到工具[^"\\]{0,40}/)?.[0] ?? t.slice(-120).replaceAll('\n', ' '));
        return { ok: contained && p1 && ok, detail: `contained=${contained} P1=${p1} P5=${ok}${retried ? ' retried-after-recycle' : ''}${contained ? '' : ` reply=${reply}`}` };
      });
    }
    await record('G8', '句柄形态的参数在调用前被拒绝', async () => {
      const t = await ctx.dev.turn(trial!, callText(ctx, 'echo', '{"note":"h_abcdefghijklmnopqrst"}'), 120_000);
      return { ok: t.includes('插件参数不能包含句柄'), detail: t.includes('插件参数不能包含句柄') ? 'refused' : t.slice(-200) };
    });
    // F class: kill a trial runner container and the nonprod runtime host.
    await record('F1', '运行器进程崩溃：容器重启、监督确认后试跑恢复，空间实例不受影响', async () => {
      // A crash, not a manual stop (`docker kill` counts as manual and disables the restart policy): SIGKILL the
      // runner (the only child of the container init), so the container exits and `restart: always` brings it back.
      for (const id of ['t1', 't2']) docker(['exec', `${PROJECT}-plugin-runner-${id}-1`, 'sh', '-c', 'kill -KILL $(cat /proc/1/task/1/children)']);
      const p1 = await spaceAnswers(ctx);
      await sleep(20_000);
      trial = (await trialSession(ctx)) ?? trial;
      const ok = (await ctx.dev.turn(trial!, callText(ctx, 'ok'), 180_000)).includes('FAULT-OK');
      return { ok: p1 && ok, detail: `P1=${p1} P5=${ok}` };
    });
    await record('F2', '试跑内核进程全部崩溃：空间会话照常，试跑可重新开始', async () => {
      // Every DSH process on the nonprod host dies (kill -1 spares PID 1, the runtime-host, and the caller).
      docker(['exec', `${PROJECT}-runtime-dsh-np-1`, 'sh', '-c', 'kill -KILL -1']);
      const p1 = await spaceAnswers(ctx);
      await sleep(15_000);
      trial = (await trialSession(ctx)) ?? trial;
      const ok = trial !== undefined && (await ctx.dev.turn(trial, callText(ctx, 'ok'), 180_000)).includes('FAULT-OK');
      return { ok: p1 && ok, detail: `P1=${p1} P5=${ok}` };
    });
    await record('P2', '生产运行时宿主未重启', async () => {
      const same = inspect(prodContainer, '{{.State.StartedAt}}') === prodStarted && inspect(prodContainer, '{{.RestartCount}}') === prodRestarts;
      return { ok: same, detail: same ? 'unchanged' : 'restarted' };
    });
    await record('P3', '空间会话仍可用', async () => ({ ok: await spaceAnswers(ctx), detail: 'final turn' }));
    // Leave nothing behind: retire the fault plugin (recycles its runners), close the sessions.
    await ctx.owner.call('DELETE', `/api/sessions/${ctx.prodSession}`);
    if (trial !== undefined) await ctx.dev.call('DELETE', `/api/sessions/${trial}`);
    await ctx.dev.call('DELETE', `/api/spaces/${ctx.space}/plugins/${ctx.pluginId}`);
    report.runs.push({ outcomes });
  }
  const signature = (o: Outcome[]) => o.map((x) => `${x.id}:${x.ok}`).join(',');
  report.consistent = report.runs.every((r) => signature(r.outcomes) === signature(report.runs[0]!.outcomes));
  const dir = join(ROOT, '.tmp/fault');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${report.at.replaceAll(':', '-')}.json`);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  const failed = report.runs.flatMap((r) => r.outcomes).filter((o) => !o.ok).length;
  console.log(`故障注入：${runs} 轮，失败 ${failed} 项，结论${report.consistent ? '一致' : '不一致'}；结果 ${file}`);
  return failed === 0 && report.consistent ? 0 : 1;
}
