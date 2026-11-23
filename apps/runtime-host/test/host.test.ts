import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { isKernelError } from '@guling/kernel-port';
import { launchRemote, relaunchRemote } from '@guling/runtime-launcher';
import { authorized, parseHostClass, secretsFromEnv, startRuntimeHost, type HostConfig, type RuntimeHost } from '../src/host.ts';
import { ProcFs } from '../src/procfs.ts';

const SECRET = 'test-secret-0123456789';
const ENTRY = join(mkdtempSync(join(tmpdir(), 'rh-entry-')), 'echo.mjs');
writeFileSync(
  ENTRY,
  "process.stdout.write('key=' + process.env.GULING_MODEL_KEY + ' leak=' + (process.env.RUNTIME_HOST_SECRET ?? 'none') + '\\n'); process.stdin.on('data', d => { const s = d.toString(); if (s.includes('quit')) process.exit(7); process.stdout.write(s.toUpperCase()); });",
);
const echoPlan = (id: string, extra: Record<string, unknown> = {}) => ({
  instanceId: id,
  command: process.execPath,
  args: [ENTRY],
  env: {},
  files: [],
  launchDir: 'launch',
  secretEnv: ['GULING_MODEL_KEY'],
  ...extra,
});
const post = (base: string, body: unknown) => fetch(`${base}/instances`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });

describe('REQ-KER-008 runtime-host', () => {
  let host: RuntimeHost;
  let rootDir: string;
  beforeAll(async () => {
    process.env.RUNTIME_HOST_SECRET = SECRET; // must never reach a child process
    rootDir = mkdtempSync(join(tmpdir(), 'rh-'));
    host = await startRuntimeHost({
      secret: SECRET,
      hostClass: 'production',
      secrets: { GULING_MODEL_KEY: 'gw-key' },
      rootDir,
      allowedCommands: [process.execPath],
      allowedEntries: [ENTRY],
      allowedFlags: [],
      allowedEnv: ['HOME'],
      maxInstances: 3,
    });
  });
  afterAll(async () => {
    await host.close();
  });

  it('compares the bearer secret exactly', () => {
    expect(authorized(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(authorized(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(authorized(undefined, SECRET)).toBe(false);
  });

  it('reads host secrets from SECRET_* variables', () => {
    expect(secretsFromEnv({ SECRET_GULING_MODEL_KEY: 'a', OTHER: 'b' })).toEqual({ GULING_MODEL_KEY: 'a' });
  });

  it('rejects unauthenticated requests; health exposes only the class and the boot nonce', async () => {
    expect(await (await fetch(`${host.url}/healthz`)).json()).toEqual({ ok: true, class: 'production', bootNonce: host.bootNonce });
    expect((await fetch(`${host.url}/instances`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('rejects invalid plans, disallowed commands, entry scripts and env vars', async () => {
    expect((await post(host.url, { instanceId: 'bad' })).status).toBe(400);
    expect((await post(host.url, echoPlan('rh-cmd', { command: '/bin/sh' }))).status).toBe(422);
    expect((await post(host.url, echoPlan('rh-eval', { args: ['-e', 'process.exit(0)'] }))).status).toBe(422);
    expect((await post(host.url, echoPlan('rh-env', { env: { NODE_OPTIONS: '--require /x.js' } }))).status).toBe(422);
  });

  it('requires the per-instance attach token in addition to the bearer secret', async () => {
    const res = await post(host.url, echoPlan('rh-token'));
    expect(res.status).toBe(201);
    const ws = new WebSocket(`${host.url.replace('http', 'ws')}/instances/rh-token/stdio`, { headers: { authorization: `Bearer ${SECRET}`, 'x-attach-token': 'wrong' } });
    await expect(new Promise((_, reject) => ws.once('error', reject))).rejects.toThrow(/403/);
    await fetch(`${host.url}/instances/rh-token`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } });
  });

  it('relays stdio both ways, injects host secrets by name, never leaks host env, and reports exit codes', async () => {
    const channel = await launchRemote({ baseUrl: host.url, secret: SECRET }, echoPlan('rh-echo-1'));
    const reader = channel.readable.getReader();
    const writer = channel.writable.getWriter();
    let out = '';
    const readUntil = async (needle: string) => {
      while (!out.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
    };
    await readUntil('\n');
    expect(out).toContain('key=gw-key');
    expect(out).toContain('leak=none');
    await writer.write(new TextEncoder().encode('hello'));
    await readUntil('HELLO');
    await writer.write(new TextEncoder().encode('quit'));
    expect(await channel.exited).toEqual({ code: 7, signal: null });
  });

  it('enforces the instance cap and removes the instance directory on delete', async () => {
    const ids = ['rh-cap-1', 'rh-cap-2', 'rh-cap-3'];
    for (const id of ids) await post(host.url, echoPlan(id));
    const running = (await (await fetch(`${host.url}/instances`, { headers: { authorization: `Bearer ${SECRET}` } })).json()) as { exit: unknown }[];
    if (running.filter((i) => i.exit === null).length >= 3) expect((await post(host.url, echoPlan('rh-cap-4'))).status).toBe(429);
    for (const id of ids) {
      expect((await fetch(`${host.url}/instances/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(204);
      expect(existsSync(join(rootDir, id))).toBe(false);
    }
  });

  it('refuses to launch when a required host secret is missing', async () => {
    await expect(launchRemote({ baseUrl: host.url, secret: SECRET }, echoPlan('rh-nokey', { secretEnv: ['MISSING_KEY'] }))).rejects.toSatisfy((e) => isKernelError(e, 'launch-failed'));
  });

  it('REQ-SES-002 restarts in place with the saved plan: state kept, rest rebuilt, new attach token, old link closed 4002', async () => {
    const remote = { baseUrl: host.url, secret: SECRET };
    const id = 'rh-restart-1';
    const plan = echoPlan(id, { env: { HOME: '${INSTANCE_ROOT}/home' }, dirs: ['home', 'state'], stateDirs: ['state'], files: [{ path: 'cfg/a.yml', content: 'a' }] });
    const first = await launchRemote(remote, plan);
    const root = join(rootDir, id);
    writeFileSync(join(root, 'state', 'kept'), 'k');
    writeFileSync(join(root, 'home', 'planted'), 'x');
    const firstExit = first.exited;
    // Running process: the host terminates it first; the old relay closes with 4002.
    const second = await relaunchRemote(remote, id);
    expect((await firstExit).signal).toBe('relay-closed:4002');
    expect(readFileSync(join(root, 'state', 'kept'), 'utf8')).toBe('k');
    expect(existsSync(join(root, 'home', 'planted'))).toBe(false);
    expect(readFileSync(join(root, 'cfg', 'a.yml'), 'utf8')).toBe('a');
    const reader = second.readable.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('key=gw-key');
    // The old process's exit must not mark the new instance exited.
    const listed = (await (await fetch(`${host.url}/instances`, { headers: { authorization: `Bearer ${SECRET}` } })).json()) as { instanceId: string; exit: unknown }[];
    expect(listed.find((i) => i.instanceId === id)?.exit).toBeNull();
    // Restart after a crash (process already exited) also works.
    await second.writable.getWriter().write(new TextEncoder().encode('quit'));
    expect((await second.exited).code).toBe(7);
    const third = await relaunchRemote(remote, id);
    expect(new TextDecoder().decode((await third.readable.getReader().read()).value)).toContain('key=gw-key');
    await fetch(`${host.url}/instances/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } });
  });

  it('restart: 404 for unknown instances, 401 without the secret, 422 when a state directory was replaced by a symlink', async () => {
    const remote = { baseUrl: host.url, secret: SECRET };
    expect((await fetch(`${host.url}/instances/rh-none/restart`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(404);
    expect((await fetch(`${host.url}/instances/rh-none/restart`, { method: 'POST' })).status).toBe(401);
    const id = 'rh-restart-2';
    const ch = await launchRemote(remote, echoPlan(id, { dirs: ['state'], stateDirs: ['state'] }));
    await ch.writable.getWriter().write(new TextEncoder().encode('quit'));
    await ch.exited;
    rmSync(join(rootDir, id, 'state'), { recursive: true });
    symlinkSync(tmpdir(), join(rootDir, id, 'state'));
    expect((await fetch(`${host.url}/instances/${id}/restart`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(422);
    await fetch(`${host.url}/instances/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } });
  });

  it('restart counts capacity excluding the instance itself', async () => {
    const remote = { baseUrl: host.url, secret: SECRET };
    const ids = ['rh-rcap-1', 'rh-rcap-2', 'rh-rcap-3'];
    for (const id of ids) await launchRemote(remote, echoPlan(id));
    // All three slots are used; restarting one of them stays within the cap.
    const again = await relaunchRemote(remote, 'rh-rcap-1');
    expect(new TextDecoder().decode((await again.readable.getReader().read()).value)).toContain('key=gw-key');
    for (const id of ids) await fetch(`${host.url}/instances/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } });
  });

  it('restart and delete of one instance are serialised: no orphan process survives a concurrent delete (review M1)', async () => {
    const remote = { baseUrl: host.url, secret: SECRET };
    const id = 'rh-race-1';
    await launchRemote(remote, echoPlan(id));
    const auth = { authorization: `Bearer ${SECRET}` };
    const [restart, del] = await Promise.all([
      fetch(`${host.url}/instances/${id}/restart`, { method: 'POST', headers: auth }),
      fetch(`${host.url}/instances/${id}`, { method: 'DELETE', headers: auth }),
    ]);
    expect([restart.status, del.status]).toEqual([201, 204]);
    // The delete ran after the restart and took the new process with it.
    expect(host.instances.has(id)).toBe(false);
    expect(existsSync(join(rootDir, id))).toBe(false);
    const list = (await (await fetch(`${host.url}/instances`, { headers: auth })).json()) as { instanceId: string }[];
    expect(list.map((i) => i.instanceId)).not.toContain(id);
  });
});

describe('REQ-MOD-001 runtime-host 实例凭据（规格 013 AC2）', () => {
  let host: RuntimeHost;
  beforeAll(async () => {
    host = await startRuntimeHost({
      secret: SECRET,
      hostClass: 'production',
      secrets: {},
      rootDir: mkdtempSync(join(tmpdir(), 'rh-inst-')),
      allowedCommands: [process.execPath],
      allowedEntries: [ENTRY],
      allowedFlags: [],
      allowedEnv: ['HOME'],
      allowedInstanceSecrets: ['GULING_MODEL_KEY'],
    });
  });
  afterAll(async () => host.close());

  it('injects the plan\'s instance credential; the value never appears in responses', async () => {
    const value = 'glm_rh-inst-1.MAC-value_123';
    const res = await post(host.url, { ...echoPlan('rh-inst-1'), instanceSecrets: { GULING_MODEL_KEY: value } });
    expect(res.status).toBe(201);
    expect(await res.text()).not.toContain(value);
    const listed = await (await fetch(`${host.url}/instances`, { headers: { authorization: `Bearer ${SECRET}` } })).text();
    expect(listed).not.toContain(value);
    const channel = await launchRemote({ baseUrl: host.url, secret: SECRET }, { ...echoPlan('rh-inst-2'), instanceSecrets: { GULING_MODEL_KEY: value } });
    const reader = channel.readable.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain(`key=${value}`);
    await channel.kill();
  });

  it('refuses names the host does not allow and bad values, without echoing them', async () => {
    const r1 = await post(host.url, { ...echoPlan('rh-inst-3', { secretEnv: ['NODE_OPTIONS'] }), instanceSecrets: { NODE_OPTIONS: '--import.evil-module' } });
    expect(r1.status).toBe(422); // passes the plan schema, refused by the host's list
    expect(await r1.text()).not.toContain('evil-module');
    const r2 = await post(host.url, { ...echoPlan('rh-inst-4'), instanceSecrets: { GULING_MODEL_KEY: 'has space secret' } });
    expect(r2.status).toBe(400);
    expect(await r2.text()).not.toContain('has space secret');
    // Without the instance value there is no fallback.
    expect((await post(host.url, echoPlan('rh-inst-5'))).status).toBe(422);
  });
});

const flood = join(mkdtempSync(join(tmpdir(), 'rh-flood-')), 'flood.mjs');
writeFileSync(flood, "const b = Buffer.alloc(65536, 120); const w = () => { while (process.stdout.write(b)); process.stdout.once('drain', w); }; process.stdin.on('data', () => w()); process.stdout.write('ready\\n');");

function nonprodHost(over: Partial<HostConfig> = {}): Promise<RuntimeHost> {
  return startRuntimeHost({
    secret: SECRET,
    hostClass: 'nonprod',
    secrets: { GULING_MODEL_KEY: 'gw-key' },
    rootDir: mkdtempSync(join(tmpdir(), 'rh-np-')),
    allowedCommands: [process.execPath],
    allowedEntries: [ENTRY, flood],
    allowedFlags: [],
    allowedEnv: ['HOME'],
    maxInstances: 2,
    ...over,
  });
}
const auth = { authorization: `Bearer ${SECRET}` };
const recycle = (h: RuntimeHost, headers: Record<string, string> = auth) => fetch(`${h.url}/host/recycle`, { method: 'POST', headers });
const remove = (base: string, id: string) => fetch(`${base}/instances/${id}`, { method: 'DELETE', headers: auth });

describe('REQ-FAC-004 / REQ-TEN-002 非生产运行时宿主（规格 038 设计第 8 节）', () => {
  const hosts: RuntimeHost[] = [];
  afterAll(async () => {
    for (const h of hosts) await h.close();
  });

  it('REQ-FAC-004 HOST_CLASS 与实例上限', async () => {
    // HOST_CLASS is required; only the two classes are accepted.
    expect(parseHostClass('production')).toBe('production');
    expect(parseHostClass('nonprod')).toBe('nonprod');
    for (const bad of [undefined, '', 'prod', 'NONPROD']) expect(() => parseHostClass(bad)).toThrow(/HOST_CLASS/);
    await expect(startRuntimeHost({ secret: SECRET, hostClass: 'staging' as never, secrets: {}, rootDir: tmpdir(), allowedCommands: [], allowedEntries: [], allowedFlags: [], allowedEnv: [] })).rejects.toThrow(/HOST_CLASS/);
    // A previous tenant's leftovers in the instance root are removed when a nonprod host starts.
    const rootDir = mkdtempSync(join(tmpdir(), 'rh-np-left-'));
    writeFileSync(join(rootDir, 'left-over'), 'x');
    const np = await nonprodHost({ rootDir });
    hosts.push(np);
    expect(existsSync(join(rootDir, 'left-over'))).toBe(false);
    const health = (await (await fetch(`${np.url}/healthz`)).json()) as { ok: boolean; class: string; bootNonce: string };
    expect(health).toEqual({ ok: true, class: 'nonprod', bootNonce: np.bootNonce });
    expect(np.bootNonce).toMatch(/^[0-9a-f]{32}$/);
    // MAX_INSTANCES=2 on the nonprod host: a third instance is refused.
    for (const id of ['np-cap-1', 'np-cap-2']) expect((await post(np.url, echoPlan(id))).status).toBe(201);
    expect((await post(np.url, echoPlan('np-cap-3'))).status).toBe(429);
    for (const id of ['np-cap-1', 'np-cap-2']) expect((await remove(np.url, id)).status).toBe(204);
  });

  it('REQ-TEN-002 host/recycle 只在无实例时退出', async () => {
    let recycled = 0;
    const np = await nonprodHost({ onRecycle: () => void recycled++ });
    hosts.push(np);
    // Host secret required.
    expect((await recycle(np, {})).status).toBe(401);
    // Any instance on the host (running or exited, its directory still there): 409 instances-running, no exit.
    expect((await post(np.url, echoPlan('np-rec-1'))).status).toBe(201);
    const busy = await recycle(np);
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { code: string }).code).toBe('instances-running');
    expect(recycled).toBe(0);
    expect((await remove(np.url, 'np-rec-1')).status).toBe(204);
    // Idle: 202, then the host exits (main: process.exit → restart policy); no new instance is accepted meanwhile.
    expect((await recycle(np)).status).toBe(202);
    await expect.poll(() => recycled).toBe(1);
    expect((await post(np.url, echoPlan('np-rec-2'))).status).toBe(503);
    // Production hosts do not have the endpoint.
    const prod = await startRuntimeHost({ secret: SECRET, hostClass: 'production', onRecycle: () => void recycled++, secrets: {}, rootDir: mkdtempSync(join(tmpdir(), 'rh-p-')), allowedCommands: [process.execPath], allowedEntries: [ENTRY], allowedFlags: [], allowedEnv: [] });
    hosts.push(prod);
    expect((await recycle(prod)).status).toBe(404);
    expect(recycled).toBe(1);
  });

  it('REQ-FAC-004 子进程 oom_score_adj：宿主在启动瞬间调高并恢复自身，写入失败即拒绝启动', async () => {
    const procDir = mkdtempSync(join(tmpdir(), 'rh-proc-'));
    mkdirSync(join(procDir, 'self'));
    writeFileSync(join(procDir, 'self', 'oom_score_adj'), '0\n');
    const writes: string[] = [];
    class RecordingProc extends ProcFs {
      override writeSelf(name: 'oom_score_adj', value: string) {
        writes.push(value);
        super.writeSelf(name, value);
      }
    }
    const np = await nonprodHost({ childOomScoreAdj: 1000, proc: new RecordingProc(procDir) });
    hosts.push(np);
    expect((await post(np.url, echoPlan('np-oom-1'))).status).toBe(201);
    expect(writes).toEqual(['1000', '0']);
    expect(readFileSync(join(procDir, 'self', 'oom_score_adj'), 'utf8')).toBe('0');
    await remove(np.url, 'np-oom-1');
    // Cannot set it: the launch is refused (422), nothing runs.
    rmSync(join(procDir, 'self'), { recursive: true });
    const refused = await post(np.url, echoPlan('np-oom-2'));
    expect(refused.status).toBe(422);
    expect(np.instances.has('np-oom-2')).toBe(false);
  });

  it('REQ-FAC-004 常驻内存与输出速率上限，退出信息带 limit', async () => {
    let rss = 0;
    // The kernel process is the one child that appears across the spawn (fake: none before, one after).
    let calls = 0;
    let pid = 4242;
    const proc = {
      childrenOf: () => (calls++ % 2 === 0 ? [] : [pid]),
      treeRssBytes: () => rss,
      readSelf: () => '0',
      writeSelf: () => undefined,
    };
    const np = await nonprodHost({ proc, killGraceMs: 100, maxRssBytes: 512 * 1024 * 1024, rssCheckMs: 20, maxStdoutBytesPerSec: 64 * 1024, stdoutBurstSeconds: 1 });
    hosts.push(np);
    // Memory: VmRSS of the kernel's process tree above the cap stops it with limit memory.
    expect((await post(np.url, echoPlan('np-rss-1'))).status).toBe(201);
    expect(np.instances.get('np-rss-1')!.pid).toBe(4242);
    rss = 600 * 1024 * 1024;
    await expect.poll(() => np.instances.get('np-rss-1')!.exit, { timeout: 5000 }).toMatchObject({ limit: 'memory' });
    const listed = (await (await fetch(`${np.url}/instances`, { headers: auth })).json()) as { instanceId: string; exit: { limit?: string } | null }[];
    expect(listed.find((i) => i.instanceId === 'np-rss-1')!.exit).toMatchObject({ limit: 'memory' });
    await remove(np.url, 'np-rss-1');
    rss = 0;
    // A kernel process that cannot be identified is refused rather than run without its memory limit.
    const identify = proc.childrenOf;
    proc.childrenOf = () => [];
    expect((await post(np.url, echoPlan('np-rss-2'))).status).toBe(422);
    proc.childrenOf = identify;
    // stdout flood: stopped with limit stdout-rate; the exit reaches the client in the 4000 close reason.
    pid = 4343;
    const channel = await launchRemote({ baseUrl: np.url, secret: SECRET }, echoPlan('np-flood-1', { args: [flood] }));
    const reader = channel.readable.getReader();
    await reader.read();
    await channel.writable.getWriter().write(new TextEncoder().encode('go'));
    void (async () => {
      for (;;) if ((await reader.read()).done) return;
    })();
    expect(await channel.exited).toMatchObject({ limit: 'stdout-rate' });
    await remove(np.url, 'np-flood-1');
  }, 15_000);
});

describe('REQ-KER-003 执行者宿主（规格 024 AC21 / AC31 / AC33）', () => {
  const started: RuntimeHost[] = [];
  afterAll(async () => {
    for (const h of started) await h.close();
  });
  const T = '11111111-1111-4111-8111-111111111111';
  const X = '00000000-0000-4000-8000-0000000000e1';
  const bearer = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };

  it('REQ-KER-003 执行者宿主：类别、工作目录接口只在执行者宿主上、启动时清空工作卷、可回收', async () => {
    expect(parseHostClass('executor')).toBe('executor');
    const work = mkdtempSync(join(tmpdir(), 'rh-exec-work-'));
    mkdirSync(join(work, T, '00000000-0000-4000-8000-0000000000aa'), { recursive: true });
    const base = { secret: SECRET, secrets: {}, rootDir: mkdtempSync(join(tmpdir(), 'rh-exec-')), allowedCommands: [], allowedEntries: [], allowedFlags: [], allowedEnv: [] };
    await expect(startRuntimeHost({ ...base, hostClass: 'executor' })).rejects.toThrow(/EXECUTOR_WORK_DIR/);
    await expect(startRuntimeHost({ ...base, hostClass: 'production', executorWorkDir: work })).rejects.toThrow(/EXECUTOR_WORK_DIR/);
    const ex = await startRuntimeHost({ ...base, hostClass: 'executor', executorWorkDir: work, onRecycle: () => undefined });
    started.push(ex);
    // Leftovers of a previous process are gone before the host serves anyone.
    expect(existsSync(join(work, T, '00000000-0000-4000-8000-0000000000aa'))).toBe(false);
    expect(((await (await fetch(`${ex.url}/healthz`)).json()) as { class: string }).class).toBe('executor');
    const put = await fetch(`${ex.url}/executor-work/${T}/${X}`, { method: 'PUT', headers: bearer, body: JSON.stringify({ instructions: '固定说明', rootMarker: '.guling-root' }) });
    expect(put.status).toBe(201);
    expect(await put.json()).toEqual({ workingDirectory: join(work, T, X) });
    expect(readFileSync(join(work, T, X, 'AGENTS.md'), 'utf8')).toBe('固定说明');
    expect((await fetch(`${ex.url}/executor-work/${T}/${X}`, { method: 'PUT', headers: bearer, body: JSON.stringify({ instructions: 'x', rootMarker: '.guling-root' }) })).status).toBe(409);
    expect((await fetch(`${ex.url}/executor-work/${T}/${X}`, { method: 'PUT', headers: bearer, body: JSON.stringify({ instructions: 'x', rootMarker: '.guling-root', task: 'x' }) })).status).toBe(400);
    // 4.10a re-review 4: the server sends an age (keepNewerThanMs ≥ 60 000), the host computes the cutoff from its own
    // clock; anything else (the old absolute `before`, extra keys, a smaller age) is refused.
    const purgeWith = (body: unknown) => fetch(`${ex.url}/executor-work/purge`, { method: 'POST', headers: bearer, body: JSON.stringify(body) });
    expect((await purgeWith({ keep: [] })).status).toBe(400);
    expect((await purgeWith({ keep: [], before: Date.now() + 3_600_000 })).status).toBe(400);
    expect((await purgeWith({ keep: [], keepNewerThanMs: 60_000, x: 1 })).status).toBe(400);
    expect((await purgeWith({ keep: [], keepNewerThanMs: 59_999 })).status).toBe(400);
    // A directory modified within the age is kept; one older than it is removed.
    expect(await (await purgeWith({ keep: [], keepNewerThanMs: 60_000 })).json()).toEqual({ removed: 0 });
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(work, T, X), old, old);
    expect(await (await purgeWith({ keep: [], keepNewerThanMs: 60_000 })).json()).toEqual({ removed: 1 });
    expect((await fetch(`${ex.url}/executor-work/${T}/${X}`, { method: 'DELETE', headers: bearer })).status).toBe(204);
    expect((await fetch(`${ex.url}/executor-work/purge`, { method: 'POST' })).status).toBe(401);
    // Tenant-pinned like the nonprod host: recycle is accepted while nothing runs.
    expect((await fetch(`${ex.url}/host/recycle`, { method: 'POST', headers: bearer })).status).toBe(202);
    // Other classes never serve the executor work interface.
    const prod = await startRuntimeHost({ ...base, rootDir: mkdtempSync(join(tmpdir(), 'rh-prod-')), hostClass: 'production' });
    started.push(prod);
    expect((await fetch(`${prod.url}/executor-work/purge`, { method: 'POST', headers: bearer, body: JSON.stringify({ keep: [], keepNewerThanMs: 60_000 }) })).status).toBe(404);
    expect((await fetch(`${prod.url}/host/recycle`, { method: 'POST', headers: bearer })).status).toBe(404);
  });
});
