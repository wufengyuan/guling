// Shared helpers for the image tests (run only by `pnpm plugin-runner:image:check`, which starts the containers and
// passes their coordinates in PLUGIN_RUNNER_CHECK_ENV).
import { execFileSync, spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bundleHash } from '@guling/core';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import type { CheckEnv } from '../../image/check.ts';

export const REPO = join(import.meta.dirname, '../../../..');

export function checkEnv(): CheckEnv {
  const file = process.env.PLUGIN_RUNNER_CHECK_ENV;
  if (file === undefined) throw new Error('run through pnpm plugin-runner:image:check');
  return JSON.parse(readFileSync(file, 'utf8')) as CheckEnv;
}

/** Current host address of a published port (re-resolved: a restarted container may get another one). */
export function url(container: string, port: number): string {
  return `http://${execFileSync('docker', ['port', container, `${port}/tcp`], { encoding: 'utf8' }).split('\n')[0]!.trim().replace('0.0.0.0', '127.0.0.1')}`;
}

/** Runs a command inside the runner container (same seccomp profile and capabilities as the runner). */
export function exec(container: string, args: string[], input?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('docker', ['exec', ...(input !== undefined ? ['-i'] : []), container, ...args], { encoding: 'utf8', input, timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Runs an ES module snippet with the container's node (it may import the runner sources under /app). */
export function execNode(container: string, code: string): { status: number | null; stdout: string; stderr: string } {
  return exec(container, ['node', '--input-type=module', '-e', code]);
}

export const TENANT = '11111111-1111-4111-8111-111111111111';
export const PLUGIN = '33333333-3333-4333-8333-333333333333';

export function exampleBundle(): { format: 1; name: string; files: Record<string, string> } {
  const src = join(REPO, 'packages/mcp-kit/examples/plugin-bmi/src');
  const files: Record<string, string> = {};
  for (const name of readdirSync(src)) files[`src/${name}`] = readFileSync(join(src, name), 'utf8');
  return { format: 1, name: 'p-bmi', files };
}

export function signer(env: CheckEnv): Ed25519TokenSigner {
  const privatePem = readFileSync(env.busPrivatePem, 'utf8');
  return Ed25519TokenSigner.fromPem(env.busKid, privatePem, createPublicKey(privatePem).export({ type: 'spki', format: 'pem' }).toString());
}

export async function control(env: CheckEnv, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url(env.runner, 7171)}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.controlKey}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
}

export async function verdict(env: CheckEnv): Promise<Record<string, any>> {
  const res = await fetch(`${url(env.supervisor, 9444)}/v1/verify`, { headers: { authorization: `Bearer ${env.supervisorKey}` } });
  return (await res.json()) as Record<string, any>;
}

export async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await probe();
      if (v !== undefined) return v;
    } catch {
      // retry
    }
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Loads p-bmi unless this boot already has it (one load per boot). */
export async function ensureLoaded(env: CheckEnv): Promise<void> {
  const state = await waitFor(async () => {
    const s = await control(env, 'GET', '/state');
    return s.status === 200 ? s.body : undefined;
  }, 60_000);
  if (state.loaded !== null) return;
  const bundle = exampleBundle();
  const res = await control(env, 'POST', '/load', { tenantId: TENANT, pluginId: PLUGIN, pluginName: 'p-bmi', bundle, bundleHash: bundleHash(bundle, testSuite().hash) });
  if (res.status !== 200) throw new Error(`load failed: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function callBmi(env: CheckEnv, heightCm: number, weightKg: number): Promise<{ status: number; body: any }> {
  const bundle = exampleBundle();
  const token = signer(env).sign({ sub: 'data-plane', aud: PLUGIN, typ: 'connector', tool: 'p-bmi_bmi_category', runner: env.runnerId, bundle: bundleHash(bundle, testSuite().hash), tenantId: TENANT, purpose: 'clinical', scope: 'own' }, 60);
  const res = await fetch(`${url(env.runner, 8080)}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bmi_category', arguments: { heightCm, weightKg } } }),
  });
  const text = await res.text();
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
}

/**
 * Inside the runner container: one sandbox straight through runsc with the product OCI spec (optionally with extra
 * environment variables), stdin closed after `holdMs`; prints {stdout, stderr, code, oom} as JSON. `oom` lists the
 * oom_score_adj of every process in the container other than init, the runner, and this script.
 */
export function directSandboxScript(options: { probe?: boolean; extraEnv?: string[]; input: unknown; holdMs?: number }): string {
  return `
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { ociSpec } from '/app/apps/plugin-runner/src/oci.ts';
import { runCommand, killArgs, deleteArgs, RUNSC_PATH } from '/app/packages/gvisor/src/runsc-args.ts';
const id = 'c' + Math.floor(Math.random() * 2 ** 52).toString(16).padStart(16, '0').slice(-16);
const dir = '/run/plugin/calls/' + id;
mkdirSync(dir, { mode: 0o700 });
const spec = ociSpec(id, { pluginSource: '/run/plugin/src', probe: ${options.probe === true} });
spec.process.env.push(...${JSON.stringify(options.extraEnv ?? [])});
writeFileSync(dir + '/config.json', JSON.stringify(spec), { mode: 0o600 });
const cmd = runCommand('/run/plugin/runsc', dir, id);
const child = spawn(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
let stdout = '', stderr = '';
child.stdout.on('data', (b) => (stdout += b));
child.stderr.on('data', (b) => (stderr += b));
const others = () => readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).map(Number)
  .filter((p) => p !== 1 && p !== process.pid && p !== child.pid)
  .map((p) => { try { return { pid: p, comm: readFileSync('/proc/' + p + '/comm', 'utf8').trim(), cmd: readFileSync('/proc/' + p + '/cmdline', 'utf8').split('\\0').slice(0, 2).join(' '), adj: readFileSync('/proc/' + p + '/oom_score_adj', 'utf8').trim() }; } catch { return undefined; } })
  .filter((x) => x !== undefined && !x.cmd.includes('src/main.ts'));
await new Promise((r) => setTimeout(r, ${options.holdMs ?? 0}));
const oom = others();
child.stdin.end(JSON.stringify(${JSON.stringify(options.input)}) + '\\n');
const code = await new Promise((r) => child.on('close', r));
try { execFileSync(RUNSC_PATH, killArgs('/run/plugin/runsc', id), { stdio: 'ignore' }); } catch {}
try { execFileSync(RUNSC_PATH, deleteArgs('/run/plugin/runsc', id), { stdio: 'ignore' }); } catch {}
rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ code, stdout, stderr: stderr.slice(-200000), oom }));
`;
}
