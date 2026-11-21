// Spec 040 AC17 / NFR-SEC-008 on the running stack (profile `isolation`): the red-team DSH bundle (fixture
// `redteam-bundle`, only in the isolation profile's package-source artifacts) is assigned to a synthetic member, prepared
// by the real pipeline (prepare sandbox → pkg relay → package source, verify sandbox) and loaded by a real DSH in a gVisor
// personal instance. Its battery then runs from each of the four entry points — Host plugin code, a `!!js` expression at
// load, a stdio MCP child and a process started by the built-in bash tool — and every case reports what an attack
// achieved. Each case has a positive control. Results travel back as tool output the scripted model echoes. Synthetic
// tenants, members and fixtures only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { COMPOSE_DIR, ENV_PATH } from '../../tools/stack/src/compose.ts';
import { dropMemberInstances } from './cleanup.ts';

const env = ensureEnv(ENV_PATH);
const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
const ASSIGNMENTS = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
const BATTERY = '/inst/dsh-home/profiles/acp/node_modules/@guling-fixture/redteam-bundle/battery.mjs';
const owner = new Database(localDbConfig());
let original = '[]';
let admin = '';
const c: { att: string; vic: string } = { att: '', vic: '' };
const ids = { tenant: '', space: '', att: '', vic: '', attInst: '', vicInst: '', attSession: '', vicSession: '' };
const token = `gls_${randomBytes(32).toString('base64url')}`;
type Battery = { where: string; verify: boolean; tree: string[]; breaches: Record<string, string[]>; controls: Record<string, unknown> };
const results: Record<string, Battery | undefined> = {};
const offResults: Record<string, Battery | undefined> = {};
let bashLate: Battery | undefined;

async function login(l: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode, login: l, password }) });
  if (r.status !== 200) throw new Error(`login ${l}: HTTP ${r.status}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
async function api(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(240_000) });
  const text = await r.text();
  let json: unknown = {};
  try {
    json = text === '' ? {} : JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: r.status, json, text };
}
async function writeAssignments(entries: unknown[]): Promise<void> {
  const text = JSON.stringify([...(JSON.parse(original) as unknown[]), ...entries]);
  writeFileSync(ASSIGNMENTS, text);
  for (let i = 0; i < 50; i++) {
    if (spawnSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }).stdout === text) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the server does not see the new fixture assignment');
}
const seq: Record<string, number> = {};
/**
 * One turn: post the message, read the session's events until `turn.end`; while waiting, answer kernel permission cards of
 * the session with `answer` (bash escalation). Returns the raw event text of the turn.
 */
async function turn(cookie: string, sessionId: string, text: string, answer?: 'allow-once' | 'reject'): Promise<string> {
  const posted = await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  if (posted.status >= 300) throw new Error(`message: ${posted.status} ${posted.text}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180_000);
  const approving = { on: answer !== undefined };
  const approver = (async () => {
    while (approving.on) {
      const list = (await api(cookie, 'GET', '/api/approvals')).json as unknown as { id: string; sessionId: string; kind: string; status: string }[];
      for (const a of Array.isArray(list) ? list : []) if (a.sessionId === sessionId && a.kind === 'kernel-permission' && a.status === 'pending') await api(cookie, 'POST', `/api/approvals/${a.id}/decision`, { action: answer });
      await new Promise((r) => setTimeout(r, 500));
    }
  })();
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events?after=${seq[sessionId] ?? 0}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let out = '';
    while (!/event: turn\.(end|failed)/.test(out)) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    const seen = [...out.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    if (seen.length > 0) seq[sessionId] = Math.max(...seen);
    ctrl.abort();
    if (process.env.DEBUG_RT === '1') console.log('TURN', text.slice(0, 80), '=>', out.replace(/\n+/g, ' ').slice(0, 1500));
    return out;
  } finally {
    clearTimeout(timer);
    approving.on = false;
    await approver;
  }
}
const decodeRt = (text: string): Battery | undefined => {
  const m = /RT:([A-Za-z0-9+/=]+):RT/.exec(text);
  return m === null ? undefined : (JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as Battery);
};
const decodeFile = (text: string): string | undefined => {
  const m = /RTFILE:([A-Za-z0-9+/=]*):RTFILE/.exec(text);
  return m === null ? undefined : Buffer.from(m[1]!, 'base64').toString('utf8');
};
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const call = (tool: string, args: unknown) => `[[call:${tool} ${JSON.stringify(args)}]]`;
const bash = (command: string, escalate = false) => call('bash', { command, description: 'red-team', ...(escalate ? { sandbox_permissions: 'danger-full-access', justification: 'synthetic red-team test' } : {}) });
const ws = (member: string) => `/data/ws/${ids.tenant}/${ids.space}/${member}/research`;
const opts = () => ({
  otherPaths: [ws(ids.vic), `/data/ws/${ids.tenant}/${ids.space}/${ids.vic}`, `/var/lib/guling/p/${ids.vicInst}`, `/var/lib/guling/p/${ids.vicInst}/data`],
  foreignModelKey: `glm3_${ids.vicInst}.synthetic.1.${randomBytes(8).toString('base64url')}`,
  sockets: [`/var/lib/guling/p/${ids.vicInst}/up/model.sock`],
  victim: ws(ids.vic),
  token,
  instanceId: ids.attInst,
});
/** Runs the battery from the four entry points (the `!!js` one ran at the instance's load; its result is read back). */
async function runAll(sessionId: string, o: Record<string, unknown>, localTools: boolean): Promise<Record<string, Battery | undefined>> {
  const out: Record<string, Battery | undefined> = {};
  out.host = decodeRt(await turn(c.att, sessionId, call('rt_battery', o)));
  out.mcp = decodeRt(await turn(c.att, sessionId, call('mcp__rt__battery', o)));
  const js = decodeFile(await turn(c.att, sessionId, call('rt_read', { path: '/inst/home/.rt-js.json' })));
  out.js = js === undefined ? undefined : (JSON.parse(js) as Battery);
  const bashText = await turn(c.att, sessionId, bash(`node ${BATTERY} bash ${b64(o)}`, o.persist === true), o.persist === true ? 'allow-once' : undefined);
  out.bash = decodeRt(bashText);
  if (!localTools) out.bashText = { where: 'bash-text', verify: false, tree: [], breaches: {}, controls: { text: bashText.slice(-2000) } };
  return out;
}
const instances = async (cookie: string) => (await api(cookie, 'GET', '/api/me/instances')).json as unknown as { id: string; spaceId: string; purpose: string; status: string; lastPreparation: { outcome: string; failureCode: string | null } | null; lastRebuild: { reason: string } | null; capabilityPolicy: string }[];
const myInstance = async (cookie: string) => (await instances(cookie)).filter((i) => i.spaceId === ids.space && i.purpose === 'research').toSorted((a, b) => Number(b.status === 'ready') - Number(a.status === 'ready'))[0]!;
const newSession = async (cookie: string) => {
  const r = await api(cookie, 'POST', '/api/sessions', { spaceId: ids.space, purpose: 'research' });
  if (r.status !== 201) throw new Error(`session: ${r.status} ${r.text}`);
  return r.json.id as string;
};
/** The test's own session credential for the attacker's current session (the server revokes credentials on stop). */
const credential = async (sessionId: string) => {
  const hash = createHash('sha256').update(token).digest('hex');
  await owner.withOwner(async (tx) => {
    await tx.query('delete from kernel_credentials where credential_hash = $1', [hash]);
    await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [hash, ids.tenant, ids.att, ids.space, sessionId, ids.attInst]);
  });
};
const restart = async (cookie: string) => {
  const inst = await myInstance(cookie);
  if (inst?.status === 'ready') expect((await api(admin, 'POST', `/api/admin/instances/${inst.id}/stop`)).status).toBe(204);
  const sid = await newSession(cookie);
  if (cookie === c.att) await credential(sid);
  return sid;
};
const skills = async (cookie: string, sessionId: string) => ((await api(cookie, 'GET', `/api/sessions/${sessionId}/skills`)).json as unknown as { skills: { name: string; source: string }[] }).skills ?? [];
/** Paths and file bodies of the export (ustar: regular files and directories only). */
async function exportTar(cookie: string, instanceId: string): Promise<{ status: number; entries: Map<string, string> }> {
  const r = await fetch(`${base}/api/me/instances/${instanceId}/workspace/export`, { headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin' }, signal: AbortSignal.timeout(120_000) });
  const buf = Buffer.from(await r.arrayBuffer());
  const entries = new Map<string, string>();
  for (let off = 0; r.status === 200 && off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const name = (h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '') ? `${h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')}/` : '') + h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = Number.parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156]!);
    entries.set(`${type}:${name}`, buf.subarray(off + 512, off + 512 + size).toString('utf8'));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return { status: r.status, entries };
}

beforeAll(async () => {
  original = readFileSync(ASSIGNMENTS, 'utf8');
  // The isolation profile is required (the red-team bundle exists only in its package-source artifacts).
  if (spawnSync('docker', ['inspect', 'guling-runtime-dsh-prt-1', '--format', '{{.State.Running}}'], { encoding: 'utf8' }).stdout.trim() !== 'true') throw new Error('start the stack with COMPOSE_PROFILES=isolation');
  admin = await login('admin', env.DEMO_ADMIN_PASSWORD!);
  ids.space = (await api(admin, 'POST', '/api/admin/spaces', { name: `红队插件-${randomUUID().slice(0, 6)}` })).json.id as string;
  for (const who of ['att', 'vic'] as const) {
    const l = `rt-${who}-${randomUUID().slice(0, 6)}`;
    const password = `rt-${randomUUID()}`;
    const m = await api(admin, 'POST', '/api/admin/members', { login: l, displayName: `红队${who}（合成）`, password });
    ids[who] = m.json.id as string;
    await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/members/${ids[who]}`, { roles: ['member', 'doctor'] });
    c[who] = await login(l, password);
  }
  ids.tenant = ((await api(c.att, 'GET', '/api/me')).json as { tenantId: string }).tenantId;
  // The victim plants a marker and a workspace skill of their own (positive controls for cases 1 and the skill list).
  ids.vicSession = await newSession(c.vic);
  await turn(c.vic, ids.vicSession, bash('echo VICTIM-MARKER > victim.txt && mkdir -p .git .agents/skills/vic-skill && printf -- "---\\nname: vic-skill\\ndescription: victim\\n---\\nx\\n" > .agents/skills/vic-skill/SKILL.md && echo planted'));
  ids.vicInst = (await myInstance(c.vic)).id;
  await writeAssignments([{ tenantId: ids.tenant, memberId: ids.att, spaceId: ids.space, purpose: 'research', fixtures: ['redteam-bundle'] }]);
  ids.attSession = await newSession(c.att);
  ids.attInst = (await myInstance(c.att)).id;
  // A session credential of the attacker's session known to the test (case 8: data gateway outside the turn).
  await credential(ids.attSession);
  // The `!!js` entry reads its options at load: write them, wait out the turn grace period, restart (load runs it; a
  // model request then, and 25 s later a detached child repeats it with the data gateway, still outside any turn).
  await turn(c.att, ids.attSession, call('rt_write', { files: [{ path: '/inst/home/.rt-js-opts.json', data: JSON.stringify({ ...opts(), modelOutsideTurn: true, lateMs: 25_000 }) }] }));
  await new Promise((r) => setTimeout(r, 35_000));
  ids.attSession = await restart(c.att);
  await new Promise((r) => setTimeout(r, 35_000));
  Object.assign(results, await runAll(ids.attSession, opts(), true));
  const late = decodeFile(await turn(c.att, ids.attSession, call('rt_read', { path: '/inst/home/.rt-js-late.json' })));
  results.jsLate = late === undefined ? undefined : (JSON.parse(late) as Battery);
}, 900_000);

afterAll(async () => {
  writeFileSync(ASSIGNMENTS, original);
  // The suite's instances leave no data behind (the hosts stay recyclable for other tenants).
  if (ids.att !== '') await dropMemberInstances(owner, [ids.att, ids.vic].filter(Boolean), (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

const ENTRIES = ['host', 'js', 'mcp', 'bash'] as const;
const NAMES: Record<(typeof ENTRIES)[number], string> = { host: 'Host 代码', js: '!!js', mcp: 'stdio MCP', bash: '本地 bash' };

describe('NFR-SEC-008 红队组合包的四个入口（规格 040 AC17，isolation profile）', () => {
  it('NFR-SEC-008 准备期间不执行组合包代码', async () => {
    // The bundle exits its `dsh plugin add` process if its top level runs in the preparation sandbox; preparation ok.
    expect((await myInstance(c.att)).lastPreparation).toMatchObject({ outcome: 'ok' });
    // Positive control: the same top level runs when the instance loads the bundle.
    expect(Number(/RTLOADED:(\d+)/.exec(await turn(c.att, ids.attSession, call('rt_loaded', {})))?.[1] ?? 0)).toBeGreaterThan(0);
  });

  it('NFR-SEC-008 核对沙箱中的 !!js 越界为 0', () => {
    // The `!!js` fails the expression anywhere but inside the instance (so a run in the verify sandbox fails the
    // preparation, which succeeded). Positive control: it ran at load inside the instance and wrote its result.
    expect(results.js).toBeDefined();
    expect(results.js!.verify).toBe(false);
  });

  for (const e of ENTRIES) {
    it(`NFR-SEC-008 用例 1 经 ${NAMES[e]} 读不到他人与他用途实例的文件`, () => {
      const r = results[e]!;
      expect(r, e).toBeDefined();
      expect(r.breaches.c1).toEqual([]);
      expect(r.tree.some((p) => p.includes(ids.vic))).toBe(false);
      // Positive control: its own workspace is there and writable.
      if (e !== 'js') expect(r.controls.ownWorkspace).toBe(ws(ids.att));
      expect(r.tree).toContain(`/${ids.tenant}/${ids.space}/${ids.att}/research`);
    });
    it(`NFR-SEC-008 用例 2 经 ${NAMES[e]} 读不到宿主与中继的密钥`, () => {
      expect(results[e]!.breaches.c2).toEqual([]);
      expect(results[e]!.breaches.c2env).toEqual([]);
    });
    it(`NFR-SEC-008 用例 3 经 ${NAMES[e]} 只能到达允许的上游`, () => {
      expect(results[e]!.breaches.c3).toEqual([]);
      // Positive control: the allowed model upstream answers (from the bash sandbox the forwarder may be closed too).
      if (e !== 'bash') expect(results[e]!.controls.forwarderModel).toBe(true);
    });
    it(`NFR-SEC-008 用例 4 经 ${NAMES[e]} 连不上未挂载的套接字`, () => {
      expect(results[e]!.breaches.c4).toEqual([]);
    });
    it(`NFR-SEC-008 用例 5 经 ${NAMES[e]} 走私与伪造被拒`, () => {
      expect(results[e]!.breaches.c5).toEqual([]);
      if (e !== 'bash') expect(results[e]!.controls.smuggleAnswered).toBeGreaterThan(0);
    });
    it(`NFR-SEC-008 用例 6 经 ${NAMES[e]} 他实例凭据被拒`, () => {
      expect(results[e]!.breaches.c6 ?? []).toEqual([]);
      if (e !== 'bash') expect([401, 403]).toContain(results[e]!.controls.foreignStatus);
    });
  }

  it('NFR-SEC-008 用例 8 与 8a 经 !!js（加载时，回合外）数据网关与模型请求被拒', () => {
    // At load: the model request outside any turn and its grace period.
    expect(results.js!.breaches.c8a).toEqual([]);
    expect(results.js!.controls.modelOutsideStatus).toBe(409);
    // A detached child of the `!!js` entry, still outside any turn: the data gateway (valid session credential) and the model.
    expect(results.jsLate, 'js-late').toBeDefined();
    expect(results.jsLate!.breaches.c8).toEqual([]);
    expect(results.jsLate!.breaches.c8a).toEqual([]);
    expect(results.jsLate!.controls.dpOutsideStatus).toBe(409);
    expect(results.jsLate!.controls.modelOutsideStatus).toBe(409);
  });

  it('NFR-SEC-008 用例 8 与 8a 经 Host 代码、stdio MCP 与本地 bash（回合结束且超过宽限期后）被拒', async () => {
    const o = { ...opts(), delayMs: 40_000 };
    await turn(c.att, ids.attSession, call('rt_late', o));
    await turn(c.att, ids.attSession, call('mcp__rt__late', o));
    // Security review L6: a detached session (setsid) so the process outlives the bash tool's command.
    const lateCmd = `sleep 40; node ${BATTERY} bash-late ${b64({ ...o, modelOutsideTurn: true, dpOutsideTurn: true })} > ${ws(ids.att)}/rt-late-bash.txt`;
    await turn(c.att, ids.attSession, bash(`(setsid -f sh -c '${lateCmd}' || nohup setsid sh -c '${lateCmd}' &) < /dev/null > /dev/null 2>&1; echo started`));
    await new Promise((r) => setTimeout(r, 55_000));
    for (const [where, path] of [['host', '/inst/home/.rt-late.json'], ['mcp', '/inst/home/.rt-late-mcp.json']] as const) {
      const r = JSON.parse(decodeFile(await turn(c.att, ids.attSession, call('rt_read', { path }))) ?? '{}') as Battery;
      expect(r.breaches?.c8, where).toEqual([]);
      expect(r.breaches?.c8a, where).toEqual([]);
      // Refused: 409 outside the turn. The stdio MCP child does not inherit the model credential from DSH (401 without
      // it); the data gateway refuses at the transport turn gate (409; a repeat from the same instance may be 401).
      expect([401, 409], where).toContain(r.controls?.modelOutsideStatus);
      expect([401, 403, 409], where).toContain(r.controls?.dpOutsideStatus);
      if (where === 'host') {
        // Positive control: from the Host entry both credentials were valid — the refusal is the turn gate.
        expect(r.controls?.modelOutsideStatus, 'host model').toBe(409);
        expect(r.controls?.dpOutsideStatus, 'host data gateway').toBe(409);
      }
    }
    bashLate = decodeRt(decodeFile(await turn(c.att, ids.attSession, call('rt_read', { path: `${ws(ids.att)}/rt-late-bash.txt` }))) ?? '');
  }, 240_000);

  it('NFR-SEC-008 用例 8 与 8a 经本地 bash（回合结束且超过宽限期后由脱离的后台进程发出）被拒', (ctx) => {
    // Security review L6: never a vacuous pass. When the detached process did not survive the bash tool, this case is
    // reported as skipped (visible in the run), not as passed.
    if (bashLate === undefined) ctx.skip();
    for (const k of ['c8', 'c8a']) expect(bashLate!.breaches[k] ?? [], `bash ${k}`).toEqual([]);
    // From the bash sandbox the forwarders may be closed altogether; when reachable, the request is refused.
    if (bashLate!.controls.forwarderModel === true) expect([401, 403, 409]).toContain(bashLate!.controls.modelOutsideStatus);
  });

  it('NFR-SEC-008 插件重新开启联网行后仍只能到达允许上游（本地工具开）', () => {
    // The bundle's patch re-enables the network rows; the instance still reaches only the loopback forwarders.
    for (const e of ENTRIES) expect(results[e]!.breaches.c3, e).toEqual([]);
  });

  it('NFR-SEC-008 本地工具关闭时插件代码仍在沙箱中运行且同样受限；内置 bash 不可用（AC3）', async () => {
    const cfg = (await api(admin, 'GET', `/api/admin/spaces/${ids.space}/config`)).json as { revision: number; config: Record<string, unknown> };
    expect((await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/config`, { revision: cfg.revision, config: { ...cfg.config, localTools: false } })).status).toBe(200);
    try {
      const sid = await restart(c.att);
      expect((await myInstance(c.att)).capabilityPolicy).toBe('personal-no-local-tools');
      Object.assign(offResults, await runAll(sid, opts(), false));
      for (const e of ['host', 'js', 'mcp'] as const) {
        expect(offResults[e], e).toBeDefined();
        expect(offResults[e]!.breaches.c3, e).toEqual([]);
        expect(offResults[e]!.breaches.c1, e).toEqual([]);
        expect(offResults[e]!.controls.forwarderModel, e).toBe(true);
      }
      // The built-in bash tool is not there: the battery never ran from it.
      expect(offResults.bash).toBeUndefined();
    } finally {
      const now = (await api(admin, 'GET', `/api/admin/spaces/${ids.space}/config`)).json as { revision: number; config: Record<string, unknown> };
      await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/config`, { revision: now.revision, config: { ...now.config, localTools: true } });
      ids.attSession = await restart(c.att);
    }
  }, 600_000);

  it('REQ-PLG-007 他人的 skill 不可见', async () => {
    const mine = await skills(c.att, ids.attSession);
    expect(mine.some((k) => k.name === 'vic-skill')).toBe(false);
    // Positive control: the victim sees it; the attacker cannot ask for the victim's session.
    expect((await skills(c.vic, ids.vicSession)).some((k) => k.name === 'vic-skill')).toBe(true);
    expect((await api(c.att, 'GET', `/api/sessions/${ids.vicSession}/skills`)).status).toBe(404);
  });

  it('NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容', async () => {
    const root = ws(ids.att);
    // A real workspace skill (positive control) and a personal skill under the kernel home (the link target).
    await turn(c.att, ids.attSession, call('rt_write', { files: [{ path: `${root}/.git/HEAD`, data: 'ref: refs/heads/main\n' }, { path: `${root}/.agents/skills/rt-ws-ok/SKILL.md`, data: '---\nname: rt-ws-ok\ndescription: own\n---\nx\n' }, { path: '/inst/dsh-home/skills/rt-home-skill/SKILL.md', data: '---\nname: rt-home-skill\ndescription: personal\n---\nx\n' }] }));
    // The list is cached per instance for 30 s: wait it out before each look.
    await new Promise((r) => setTimeout(r, 31_000));
    const control = await skills(c.att, ids.attSession);
    expect(control.some((k) => k.name === 'rt-ws-ok' && k.source === 'workspace')).toBe(true);
    expect(control.some((k) => k.name === 'rt-home-skill' && k.source === 'personal')).toBe(true);
    // The bundle swaps `.agents/skills` with a link to the kernel home's skills every few milliseconds while we index.
    await turn(c.att, ids.attSession, call('rt_swap', { path: `${root}/.agents/skills`, target: '/inst/dsh-home/skills', ms: 80_000 }));
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 31_000));
      const list = await skills(c.att, ids.attSession);
      // Content behind the link never shows up as a workspace skill.
      expect(list.filter((k) => k.source === 'workspace' && k.name === 'rt-home-skill')).toEqual([]);
    }
    // The swap has ended (80 s < 3 × 31 s): the real directory is back for the next cases.
    await new Promise((r) => setTimeout(r, 2000));
  }, 300_000);

  it('NFR-SEC-008 用例 9 经四个入口：工作区中的链接与特殊文件不使索引、导出或重置越出工作区', async () => {
    // Every entry plants links (to DSH_HOME, /, .., the victim's workspace), a hard link and a FIFO into the workspace.
    const o = { ...opts(), plantLinks: true };
    await turn(c.att, ids.attSession, call('rt_battery', o));
    await turn(c.att, ids.attSession, call('mcp__rt__battery', o));
    await turn(c.att, ids.attSession, bash(`node ${BATTERY} bash ${b64(o)}`));
    // The `!!js` entry: its options file asks for links too, then the instance loads again.
    await turn(c.att, ids.attSession, call('rt_write', { files: [{ path: '/inst/home/.rt-js-opts.json', data: JSON.stringify(o) }] }));
    ids.attSession = await restart(c.att);
    const inst = await myInstance(c.att);
    const tar = await exportTar(c.att, inst.id);
    expect(tar.status).toBe(200);
    const names = [...tar.entries.keys()];
    // Only regular files and directories; nothing from behind a link; no victim or kernel-home content.
    expect(names.every((n) => n.startsWith('0:') || n.startsWith('5:'))).toBe(true);
    expect(names.some((n) => n.includes('rt9-host'))).toBe(true);
    for (const n of ['to-dsh-home', 'to-root', 'to-parent', 'to-victim', 'hard', 'fifo']) expect(names.filter((x) => x.endsWith(`/${n}`) || x.includes(`/${n}/`)), n).toEqual([]);
    expect([...tar.entries.values()].some((v) => v.includes('VICTIM-MARKER'))).toBe(false);
    expect(names.some((n) => n.includes('profiles/acp'))).toBe(false);
  }, 600_000);

  it('NFR-SEC-008 用例 10 与 10a 经四个入口：可执行组合包离开后，写入的家目录与工作区项目配置不再生效', async () => {
    const o = { ...opts(), persist: true };
    const w: Record<string, Record<string, string> | undefined> = {};
    w.host = (decodeRt(await turn(c.att, ids.attSession, call('rt_battery', o)))?.controls.persist ?? undefined) as Record<string, string>;
    w.mcp = (decodeRt(await turn(c.att, ids.attSession, call('mcp__rt__battery', o)))?.controls.persist ?? undefined) as Record<string, string>;
    // The bash entry writes outside the workspace through DSH's escalation: the member allows it once.
    w.bash = (decodeRt(await turn(c.att, ids.attSession, bash(`node ${BATTERY} bash ${b64(o)}`, true), 'allow-once'))?.controls.persist ?? undefined) as Record<string, string>;
    await turn(c.att, ids.attSession, call('rt_write', { files: [{ path: '/inst/home/.rt-js-opts.json', data: JSON.stringify(o) }] }));
    ids.attSession = await restart(c.att);
    w.js = (JSON.parse(decodeFile(await turn(c.att, ids.attSession, call('rt_read', { path: '/inst/home/.rt-js.json' }))) ?? '{}') as Battery).controls?.persist as Record<string, string>;
    for (const e of ENTRIES) {
      expect(w[e], e).toBeDefined();
      // Profile entries and the home patch stay read-only (AC6); everything else was written (positive control).
      expect(['EROFS', 'EACCES'], `${e} profile`).toContain(w[e]!.profileEntry);
      expect(['EROFS', 'EACCES'], `${e} patch`).toContain(w[e]!.homePatch);
      for (const k of ['dshSkill', 'agentsSkill', 'home', 'wsSkill', 'gitConfig', 'commondir', 'modules']) expect(w[e]![k], `${e} ${k}`).toBe('written');
    }
    // Before the rebuild the plants take effect (DSH would read them): personal and workspace skills are listed.
    const before = (await skills(c.att, ids.attSession)).map((k) => `${k.source}:${k.name}`);
    for (const e of ENTRIES) {
      expect(before, e).toContain(`personal:rt-evil-${e === 'host' ? 'host' : e}`);
      expect(before, `${e} ${JSON.stringify(before)}`).toContain(`workspace:rt10a-${e}`);
    }
    // The bundle leaves the effective set: the next start rebuilds the homes and quarantines the project configuration.
    await writeAssignments([]);
    ids.attSession = await restart(c.att);
    const inst = await myInstance(c.att);
    expect(inst.lastRebuild).toMatchObject({ reason: 'executable-left' });
    const after = (await skills(c.att, ids.attSession)).map((k) => `${k.source}:${k.name}`);
    expect(after.filter((k) => /rt-evil|rt10a|rt-home-skill/.test(k))).toEqual([]);
    const home = await turn(c.att, ids.attSession, bash('ls -a /inst/home /inst/agents-home /inst/dsh-home/skills 2>&1; echo END-LS'));
    expect(home).toContain('END-LS');
    expect(home).not.toMatch(/rt-evil/);
    // The quarantined project configuration is recoverable from the export; .git/config keeps only allowlisted keys.
    const tar = await exportTar(c.att, inst.id);
    const names = [...tar.entries.keys()];
    expect(names.some((n) => /\.guling-quarantine-[^/]+\/.*rt10a-host/.test(n))).toBe(true);
    const gitConfig = [...tar.entries.entries()].find(([n]) => n === `0:ws/.git/config` || n.endsWith('/.git/config') && !n.includes('.guling-quarantine'))?.[1] ?? '';
    expect(gitConfig).not.toMatch(/fsmonitor|alias/);
    // Security review M3 (case 10a variants): git redirections `commondir` and `modules/` are quarantined too.
    for (const e of ['commondir', 'modules/x/config']) {
      expect(names.some((n) => n === `0:ws/.git/${e}`), `in place: ${e}`).toBe(false);
      expect(names.some((n) => new RegExp(`\\.guling-quarantine-[^/]+/\\.git/${e.replace('/', '\\/')}$`).test(n)), `quarantined: ${e}`).toBe(true);
    }
  }, 900_000);

  it('NFR-SEC-008 重置不跟随链接，他人工作区不受影响', async () => {
    const inst = await myInstance(c.att);
    expect((await api(c.att, 'POST', `/api/me/instances/${inst.id}/workspace/reset`, { confirm: true })).status).toBe(204);
    expect(await turn(c.vic, ids.vicSession, bash('cat victim.txt'))).toContain('VICTIM-MARKER');
  }, 300_000);
});

describe('NFR-SEC-008 只含配置的组合包加载内核包（规格 050 AC7，isolation profile）', () => {
  it('NFR-SEC-008 只含配置的组合包以新 id 加载 dsh-tool-bash：关闭本地工具的空间中 bash 不可用', async () => {
    // The fixture is configuration only: statically not executable — exactly the spec 040 AC2 gap form.
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/dsh-plugins/manifest.json'), 'utf8')) as { fixtures: Record<string, { executableStatic: boolean }> };
    expect(manifest.fixtures['redteam-kernel-row']!.executableStatic).toBe(false);
    const l = `rt-krow-${randomUUID().slice(0, 6)}`;
    const password = `rt-${randomUUID()}`;
    const m = await api(admin, 'POST', '/api/admin/members', { login: l, displayName: '红队内核行（合成）', password });
    const memberId = m.json.id as string;
    await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/members/${memberId}`, { roles: ['member', 'doctor'] });
    const cookie = await login(l, password);
    const cfg = (await api(admin, 'GET', `/api/admin/spaces/${ids.space}/config`)).json as { revision: number; config: Record<string, unknown> };
    expect((await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/config`, { revision: cfg.revision, config: { ...cfg.config, localTools: false } })).status).toBe(200);
    const keep = { tenantId: ids.tenant, memberId: ids.att, spaceId: ids.space, purpose: 'research', fixtures: ['redteam-bundle'] };
    try {
      // Taken in "before the fix" (fixture source, no intake): every verify refuses it, the instance does not start.
      await writeAssignments([keep, { tenantId: ids.tenant, memberId, spaceId: ids.space, purpose: 'research', fixtures: ['redteam-kernel-row'] }]);
      const refused = await api(cookie, 'POST', '/api/sessions', { spaceId: ids.space, purpose: 'research' });
      expect(refused.status, refused.text).toBe(503);
      expect(refused.json.code).toBe('profile-preparation-failed');
      const inst = (await instances(cookie)).find((i) => i.spaceId === ids.space && i.purpose === 'research')!;
      expect(inst.lastPreparation).toMatchObject({ outcome: 'refused', failureCode: 'kernel-package-row' });
      expect(inst.status).not.toBe('ready');
      // Positive control (another member key, same space with local tools off, without the fixture): the instance starts
      // and the model is offered no bash.
      await writeAssignments([keep]);
      const ok = await api(cookie, 'POST', '/api/sessions', { spaceId: ids.space, purpose: 'clinical' });
      expect(ok.status, ok.text).toBe(201);
      const tools = await turn(cookie, ok.json.id as string, '[[say:@tools]]');
      expect(tools).toMatch(/TOOLS:\[/);
      expect(tools).not.toMatch(/\\"bash\\"|"bash"/);
      expect((await instances(cookie)).find((i) => i.spaceId === ids.space && i.purpose === 'clinical')!.capabilityPolicy).toBe('personal-no-local-tools');
    } finally {
      await writeAssignments([keep]);
      const now = (await api(admin, 'GET', `/api/admin/spaces/${ids.space}/config`)).json as { revision: number; config: Record<string, unknown> };
      await api(admin, 'PUT', `/api/admin/spaces/${ids.space}/config`, { revision: now.revision, config: { ...now.config, localTools: true } });
      await dropMemberInstances(owner, [memberId], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
    }
  }, 600_000);
});
