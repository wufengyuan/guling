import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { INSTANCE_ROOT_TOKEN, KernelError, LaunchPlan, type LaunchPlanInput, type StdioChannel } from '@guling/kernel-port';

export interface LocalLaunchOptions {
  /** Parent directory of all instance roots. */
  rootDir: string;
  /** Values for plan.secretEnv, held by the host (never transmitted in a plan). */
  secrets: Record<string, string>;
  /** Executables a plan may start. Defaults to the current Node binary only. */
  allowedCommands?: string[];
  /** Env var names a plan may set (host-side allowlist). Defaults to DEFAULT_ALLOWED_ENV. */
  allowedEnv?: string[];
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

/** Kernel-agnostic default: only isolation/home variables. Kernel-specific names are added by host config. */
export const DEFAULT_ALLOWED_ENV = ['HOME', 'TMPDIR', 'LANG', 'TZ', 'NODE_OPTIONS'];

/** Resolves `path` inside `root`, refusing anything that escapes it. */
export function resolveInside(root: string, path: string): string {
  const full = resolve(root, path);
  const rel = relative(root, full);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return full;
  throw new KernelError('launch-failed', `path escapes instance root: ${path}`);
}

function substitute(value: string, root: string): string {
  return value.split(INSTANCE_ROOT_TOKEN).join(root);
}

/** Builds the child environment: empty except PATH, plan env, and named host secrets. */
export function buildEnv(plan: LaunchPlan, root: string, secrets: Record<string, string>, allowedEnv: string[] = DEFAULT_ALLOWED_ENV): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  for (const [k, v] of Object.entries(plan.env)) {
    if (!allowedEnv.includes(k)) throw new KernelError('launch-failed', `env var not allowed: ${k}`);
    env[k] = substitute(v, root);
  }
  for (const name of plan.secretEnv) {
    const value = secrets[name];
    if (value === undefined) throw new KernelError('launch-failed', `missing host secret ${name}`);
    env[name] = value;
  }
  return env;
}

export function launchLocal(input: LaunchPlanInput, options: LocalLaunchOptions): StdioChannel {
  const plan = LaunchPlan.parse(input);
  const allowed = options.allowedCommands ?? [process.execPath];
  if (!allowed.includes(plan.command)) throw new KernelError('launch-failed', `command not allowed: ${plan.command}`);

  const root = resolveInside(options.rootDir, plan.instanceId);
  mkdirSync(root, { recursive: true });
  for (const dir of plan.dirs) mkdirSync(resolveInside(root, dir), { recursive: true });
  const launchDir = resolveInside(root, plan.launchDir);
  mkdirSync(launchDir, { recursive: true });
  for (const file of plan.files) {
    const target = resolveInside(root, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, { mode: 0o600 });
  }

  const child = spawn(
    plan.command,
    plan.args.map((a) => substitute(a, root)),
    { cwd: launchDir, env: buildEnv(plan, root, options.secrets, options.allowedEnv), stdio: ['pipe', 'pipe', 'pipe'] },
  );
  // Kernel stderr is diagnostic only; keep a bounded tail for launch failures.
  let stderrTail = '';
  child.stderr.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
    child.once('error', () => resolveExit({ code: null, signal: 'spawn-error' }));
  });
  const grace = options.killGraceMs ?? 5000;

  return {
    readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    exited,
    get stderrTail() {
      return stderrTail;
    },
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGTERM'), grace);
      const hard = setTimeout(() => child.kill('SIGKILL'), grace * 2);
      await exited;
      clearTimeout(timer);
      clearTimeout(hard);
    },
  } as StdioChannel & { readonly stderrTail: string };
}

export { launchRemote, type RemoteHost } from './remote.ts';
