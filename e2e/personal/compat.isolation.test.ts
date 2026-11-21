// Spec 040 AC16 (REQ-PLG-001) on the running stack: the compatibility fixture set assigned to a synthetic member runs in
// a personal instance (real preparation pipeline, gVisor sandbox, relay) and, as the baseline, in single-machine DSH
// (`harness/baseline.ts` in a throwaway runtime-image container, no gVisor, network only on its loopback). The same
// scripted prompts must give the same answers: the tools the model sees (session tool-bus mounts aside), each fixture
// tool's scripted result, the Host plugin's system-prompt section and the bundle skill. The Streamable HTTP fixture fails
// to connect on both sides without affecting the others. In-process subagents do not see the session's mounted tools
// (PX-E8, a known difference). Synthetic data only.
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { COMPOSE_DIR, ENV_PATH } from '../../tools/stack/src/compose.ts';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { dropMemberInstances } from './cleanup.ts';

const REPO = resolve(import.meta.dirname, '../..');
const env = ensureEnv(ENV_PATH);
const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
const ASSIGNMENTS = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
const ARCHIVES = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/default');
const VERSION = (JSON.parse(readFileSync(join(REPO, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;
// Spec 050 AC8 (T002 E2): `agent-preset-row` left the compatibility set — a preset row's child entries load other packages
// once a preset registry row is present, so the preset package is not allowed and the fixture is a rejection case
// (market-intake.test.ts `REQ-PLG-001 插入 agent 预设行的组合包以 kernel-package-row 拒绝`; pending user confirmation).
const SET = ['host-tool', 'js-patch', 'mcp-stdio', 'mcp-http', 'skills-md', 'probe-bundle', 'client-and-commands'];
const PROMPTS = [
  '[[say:@tools]]',
  '[[call:fixture_echo {"text":"compat-echo"}]]',
  '[[call:fixture_js_value {}]]',
  '[[call:*fixture_add {"a":2,"b":3}]]',
  '[[call:fixture_other_part {}]]',
  '[[say:@has:GULING-FIXTURE-HOST-SECTION]]',
  '[[say:@has:fixture-notes]]',
];
let original = '[]';
let cookie = '';
let admin = '';
let memberId = '';
const owner = new Database(localDbConfig());
let spaceId = '';
let sessionId = '';
let personal: string[] = [];
let baseline: string[] = [];

async function login(l: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode, login: l, password }) });
  if (r.status !== 200) throw new Error(`login ${l}: HTTP ${r.status}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
async function api(c: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie: c, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(240_000) });
  const text = await r.text();
  return { status: r.status, json: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}
let after = 0;
/** One turn; the reply text (message deltas) of this turn. */
async function turn(text: string): Promise<string> {
  await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events?after=${after}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let raw = '';
    while (!/event: turn\.(end|failed)/.test(raw)) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += new TextDecoder().decode(value);
    }
    ctrl.abort();
    let reply = '';
    for (const block of raw.split('\n\n')) {
      const id = /^id: (\d+)$/m.exec(block);
      if (id) after = Math.max(after, Number(id[1]));
      if (!/^event: message\.delta$/m.test(block)) continue;
      const data = /^data: (.*)$/m.exec(block);
      if (data) reply += (JSON.parse(data[1]!) as { text?: string }).text ?? '';
    }
    return reply;
  } finally {
    clearTimeout(timer);
  }
}
/** Tool names without the session's own mounts (the tool bus / data gateway exist only in Guling). */
const toolsOf = (reply: string) => (JSON.parse(/TOOLS:(\[.*\])/.exec(reply)?.[1] ?? '[]') as string[]).filter((n) => !n.startsWith('mcp__guling'));

beforeAll(async () => {
  original = readFileSync(ASSIGNMENTS, 'utf8');
  admin = await login('admin', env.DEMO_ADMIN_PASSWORD!);
  spaceId = (await api(admin, 'POST', '/api/admin/spaces', { name: `兼容性-${randomUUID().slice(0, 6)}` })).json.id as string;
  const l = `compat-${randomUUID().slice(0, 6)}`;
  const password = `compat-${randomUUID()}`;
  const m = await api(admin, 'POST', '/api/admin/members', { login: l, displayName: '兼容性成员（合成）', password });
  memberId = m.json.id as string;
  await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${memberId}`, { roles: ['member', 'doctor'] });
  cookie = await login(l, password);
  const tenantId = (await api(cookie, 'GET', '/api/me')).json.tenantId as string;
  const text = JSON.stringify([...(JSON.parse(original) as unknown[]), { tenantId, memberId: m.json.id, spaceId, purpose: 'research', fixtures: SET }]);
  writeFileSync(ASSIGNMENTS, text);
  for (let i = 0; i < 50 && spawnSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }).stdout !== text; i++) await new Promise((r) => setTimeout(r, 200));
  const created = await api(cookie, 'POST', '/api/sessions', { spaceId, purpose: 'research' });
  if (created.status !== 201) throw new Error(`session ${created.status} ${JSON.stringify(created.json)}`);
  sessionId = created.json.id as string;
  // stdio MCP servers connect asynchronously after the instance starts: wait until their tools are offered (the baseline
  // harness waits the same way).
  for (let i = 0; i < 30 && !(await turn('[[say:@tools]]')).includes('fixture_add'); i++) await new Promise((r) => setTimeout(r, 1000));
  for (const p of PROMPTS) personal.push(await turn(p));
  // Baseline: the same archives and prompts in single-machine DSH (runtime image, no gVisor, loopback only).
  const manifest = JSON.parse(readFileSync(join(REPO, 'e2e/fixtures/dsh-plugins/manifest.json'), 'utf8')) as { fixtures: Record<string, { sha256: string }> };
  const input = Buffer.from(JSON.stringify({ archives: SET.map((f) => `${manifest.fixtures[f]!.sha256}.archive`), prompts: PROMPTS })).toString('base64');
  const out = execFileSync('docker', ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp:size=512m,exec', '--user', '65534:65534', '-v', `${REPO}:/w:ro`, '-v', `${ARCHIVES}:/a:ro`, '--entrypoint', 'node', `guling-dsh-runtime-personal:${VERSION}-dev`, '/w/e2e/personal/harness/baseline.ts', '/a', VERSION, input], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 600_000 });
  baseline = (JSON.parse(out) as { replies: string[] }).replies;
}, 900_000);

afterAll(async () => {
  writeFileSync(ASSIGNMENTS, original);
  if (memberId !== '') await dropMemberInstances(owner, [memberId], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

describe('REQ-PLG-001 兼容性样例集（规格 040 AC16）', () => {
  it('REQ-PLG-001 兼容性样例集在个人实例中与单机 DSH 一致', () => {
    // Tools the model sees: identical (the session's tool-bus mounts aside), and the fixtures' tools are there.
    const [pTools, bTools] = [toolsOf(personal[0]!), toolsOf(baseline[0]!)];
    expect(pTools).toEqual(bTools);
    for (const t of ['fixture_echo', 'fixture_js_value', 'fixture_other_part']) expect(pTools, t).toContain(t);
    expect(pTools.some((n) => n.endsWith('fixture_add'))).toBe(true);
    // The Streamable HTTP fixture cannot connect on either side; nothing else is affected.
    expect(pTools.some((n) => n.includes('fxhttp'))).toBe(false);
    // Scripted results of each fixture tool, the Host system-prompt section and the bundle skill: identical answers.
    for (let i = 1; i < PROMPTS.length; i++) expect(personal[i], PROMPTS[i]).toBe(baseline[i]);
    expect(personal[1]).toContain('compat-echo');
    expect(personal[3]).toContain('5');
    expect(personal[5]).toBe('HAS:GULING-FIXTURE-HOST-SECTION:yes');
    expect(personal[6]).toBe('HAS:fixture-notes:yes');
  });

  it('REQ-PLG-001 进程内子 agent 看不到会话挂载的工具', async () => {
    // The parent sees the session's tool-bus mounts; a subagent's model request does not (PX-E8).
    expect(JSON.parse(/TOOLS:(\[.*\])/.exec(personal[0]!)?.[1] ?? '[]').some((n: string) => n.startsWith('mcp__guling'))).toBe(true);
    expect(await turn('[[say:@has:mcp__guling]]')).toBe('HAS:mcp__guling:yes');
    let reply = await turn('[[call:subagent {"description":"compat","prompt":"[[say:@has:mcp__guling]]"}]]');
    // A background subagent reports its closing message in a later turn of the session: read on until it is there.
    for (let i = 0; i < 20 && !/HAS:mcp__guling:(yes|no)/.test(reply); i++) reply += await turn('[[say:compat-wait]]');
    expect(/HAS:mcp__guling:(yes|no)/.exec(reply)?.[1], reply.slice(0, 400)).toBe('no');
  }, 240_000);
});
