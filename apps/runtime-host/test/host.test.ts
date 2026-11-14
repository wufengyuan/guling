import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { isKernelError } from '@guling/kernel-port';
import { launchRemote, relaunchRemote } from '@guling/runtime-launcher';
import { authorized, secretsFromEnv, startRuntimeHost, type RuntimeHost } from '../src/host.ts';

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

  it('rejects unauthenticated requests; health exposes nothing else', async () => {
    expect(await (await fetch(`${host.url}/healthz`)).json()).toEqual({ ok: true });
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
