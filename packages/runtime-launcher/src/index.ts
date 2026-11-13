import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { INSTANCE_ROOT_TOKEN, KernelError, LaunchPlan, type LaunchPlanInput, type StdioChannel } from '@guling/kernel-port';

/**
 * Host-side launch policy. The host never trusts a plan's command line: the executable, the entry script and
 * every flag must be allow-listed here, and every path argument must stay inside the instance root.
 */
export interface LaunchPolicy {
  /** Executables a plan may start (e.g. `node`). */
  allowedCommands: string[];
  /** Entry scripts allowed as args[0] (absolute paths inside the image). */
  allowedEntries: string[];
  /** Flags allowed after the entry script (e.g. `--profile`, `--patch`). Values follow their flag. */
  allowedFlags: string[];
  /** Env var names a plan may set. */
  allowedEnv: string[];
}

export interface LocalLaunchOptions extends Partial<LaunchPolicy> {
  /** Parent directory of all instance roots. */
  rootDir: string;
  /** Values for plan.secretEnv, held by the host (never transmitted in a plan). */
  secrets: Record<string, string>;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs?: number;
}

/** Kernel-agnostic default: isolation/home variables only. NODE_OPTIONS is deliberately absent (code injection). */
export const DEFAULT_ALLOWED_ENV = ['HOME', 'TMPDIR', 'LANG', 'TZ'];

/** Resolves `path` inside `root`, refusing anything that escapes it. */
export function resolveInside(root: string, path: string): string {
  const full = resolve(root, path);
  const rel = relative(root, full);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return full;
  throw new KernelError('launch-failed', `path escapes instance root: ${path}`);
}

/** Replaces ${INSTANCE_ROOT}; a value that becomes a path must stay inside the root. */
function substitute(value: string, root: string): string {
  if (!value.includes(INSTANCE_ROOT_TOKEN)) return value;
  const replaced = value.split(INSTANCE_ROOT_TOKEN).join(root);
  if (!value.startsWith(INSTANCE_ROOT_TOKEN)) throw new KernelError('launch-failed', `\${INSTANCE_ROOT} must prefix the value: ${value}`);
  resolveInside(root, relative(root, normalize(replaced)));
  return replaced;
}

/** Validates args against the policy: entry script first, then allow-listed flags and their values. */
export function checkArgs(args: string[], policy: Pick<LaunchPolicy, 'allowedEntries' | 'allowedFlags'>): void {
  const [entry, ...rest] = args;
  if (entry === undefined || !policy.allowedEntries.includes(entry)) throw new KernelError('launch-failed', `entry script not allowed: ${String(entry)}`);
  for (const arg of rest) {
    if (arg.startsWith('-') && !policy.allowedFlags.includes(arg)) throw new KernelError('launch-failed', `flag not allowed: ${arg}`);
  }
}

/** Builds the child environment: empty except PATH, allow-listed plan env, and named host secrets. */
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
  const allowedCommands = options.allowedCommands ?? [process.execPath];
  if (!allowedCommands.includes(plan.command)) throw new KernelError('launch-failed', `command not allowed: ${plan.command}`);
  checkArgs(plan.args, { allowedEntries: options.allowedEntries ?? [], allowedFlags: options.allowedFlags ?? [] });

  const root = resolveInside(options.rootDir, plan.instanceId);
  // A fresh directory per launch: reused directories could hold planted symlinks from a previous instance.
  if (existsSync(root)) throw new KernelError('launch-failed', `instance directory already exists: ${plan.instanceId}`);
  const args = plan.args.map((a) => substitute(a, root));
  const env = buildEnv(plan, root, options.secrets, options.allowedEnv);
  const launchDir = resolveInside(root, plan.launchDir);
  for (const file of plan.files) {
    const target = resolveInside(root, file.path);
    const rel = relative(launchDir, target);
    if (!rel.startsWith('..') && !isAbsolute(rel)) throw new KernelError('launch-failed', `files must not be written into the launch directory: ${file.path}`);
  }

  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of plan.dirs) mkdirSync(resolveInside(root, dir), { recursive: true, mode: 0o700 });
  mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  for (const file of plan.files) {
    const target = resolveInside(root, file.path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // 'wx' = O_CREAT|O_EXCL: never follows or overwrites an existing path.
    writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' });
  }

  const child = spawn(plan.command, args, { cwd: launchDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  // Kernel stderr is diagnostic only and may contain sensitive data: drain it, never store it.
  child.stderr.resume();
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
    child.once('error', () => resolveExit({ code: null, signal: 'spawn-error' }));
  });
  const grace = options.killGraceMs ?? 5000;

  return {
    readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    exited,
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGTERM'), grace);
      const hard = setTimeout(() => child.kill('SIGKILL'), grace * 2);
      await exited;
      clearTimeout(timer);
      clearTimeout(hard);
    },
  };
}

export { launchRemote, type RemoteHost } from './remote.ts';
