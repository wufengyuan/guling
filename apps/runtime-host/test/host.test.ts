import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { isKernelError } from '@guling/kernel-port';
import { launchRemote } from '@guling/runtime-launcher';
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
});
