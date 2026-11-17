import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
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
  /**
   * Secret names a plan may carry values for (`instanceSecrets`, ADR-0020), e.g. the instance-bound model gateway
   * credential. Default none. These names never fall back to host secrets.
   */
  allowedInstanceSecrets?: string[];
}

export interface LocalLaunchOptions extends Partial<LaunchPolicy> {
  /** Parent directory of all instance roots. */
  rootDir: string;
  /** Values for plan.secretEnv held by the host (names not in `allowedInstanceSecrets`). */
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
export function buildEnv(plan: LaunchPlan, root: string, secrets: Record<string, string>, allowedEnv: string[] = DEFAULT_ALLOWED_ENV, allowedInstanceSecrets: string[] = []): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  for (const [k, v] of Object.entries(plan.env)) {
    if (!allowedEnv.includes(k)) throw new KernelError('launch-failed', `env var not allowed: ${k}`);
    env[k] = substitute(v, root);
  }
  // Instance secrets come from the plan, so the host decides which names they may use (errors name, never value).
  const instance = plan.instanceSecrets ?? {};
  for (const name of Object.keys(instance)) {
    if (!allowedInstanceSecrets.includes(name)) throw new KernelError('launch-failed', `instance secret not allowed: ${name}`);
    if (name === 'PATH' || allowedEnv.includes(name) || Object.hasOwn(plan.env, name)) throw new KernelError('launch-failed', `instance secret shadows an environment variable: ${name}`);
    if (Object.hasOwn(secrets, name)) throw new KernelError('launch-failed', `instance secret shadows a host secret: ${name}`);
  }
  for (const name of plan.secretEnv) {
    if (allowedInstanceSecrets.includes(name)) {
      // Never fall back to a host value: a stale shared key would silently replace the per-instance credential.
      const value = instance[name];
      if (value === undefined) throw new KernelError('launch-failed', `missing instance secret ${name}`);
      env[name] = value;
      continue;
    }
    const value = secrets[name];
    if (value === undefined) throw new KernelError('launch-failed', `missing host secret ${name}`);
    env[name] = value;
  }
  return env;
}

/** Validates a plan against the host policy; returns the parsed plan and its instance root. */
function prepare(input: LaunchPlanInput, options: LocalLaunchOptions): { plan: LaunchPlan; root: string; env: Record<string, string>; args: string[]; launchDir: string } {
  const plan = LaunchPlan.parse(input);
  const allowedCommands = options.allowedCommands ?? [process.execPath];
  if (!allowedCommands.includes(plan.command)) throw new KernelError('launch-failed', `command not allowed: ${plan.command}`);
  checkArgs(plan.args, { allowedEntries: options.allowedEntries ?? [], allowedFlags: options.allowedFlags ?? [] });
  const root = resolveInside(options.rootDir, plan.instanceId);
  const args = plan.args.map((a) => substitute(a, root));
  const env = buildEnv(plan, root, options.secrets, options.allowedEnv, options.allowedInstanceSecrets);
  const launchDir = resolveInside(root, plan.launchDir);
  for (const file of plan.files) {
    const target = resolveInside(root, file.path);
    const rel = relative(launchDir, target);
    if (!rel.startsWith('..') && !isAbsolute(rel)) throw new KernelError('launch-failed', `files must not be written into the launch directory: ${file.path}`);
  }
  return { plan, root, env, args, launchDir };
}

/** Creates the plan's directories and files under an existing root and starts the process. */
function materializeAndSpawn(p: ReturnType<typeof prepare>, options: LocalLaunchOptions, beforeSpawn: () => void = () => undefined): StdioChannel {
  const { plan, root, env, args, launchDir } = p;
  for (const dir of plan.dirs) mkdirSync(resolveInside(root, dir), { recursive: true, mode: 0o700 });
  mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  for (const file of plan.files) {
    const target = resolveInside(root, file.path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // 'wx' = O_CREAT|O_EXCL: never follows or overwrites an existing path.
    writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' });
  }

  beforeSpawn();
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

export function launchLocal(input: LaunchPlanInput, options: LocalLaunchOptions): StdioChannel {
  const p = prepare(input, options);
  // A fresh directory per launch: reused directories could hold planted symlinks from a previous instance.
  if (existsSync(p.root)) throw new KernelError('launch-failed', `instance directory already exists: ${p.plan.instanceId}`);
  mkdirSync(p.root, { recursive: true, mode: 0o700 });
  return materializeAndSpawn(p, options);
}

/**
 * In-place restart (ADR-0017): the instance root must exist; only the plan's `stateDirs` survive (they must be
 * real directories, never symlinks); everything else is deleted and rebuilt from the plan. The caller must have
 * stopped the previous process. Guling never reads what the state directories contain.
 */
export function relaunchLocal(input: LaunchPlanInput, options: LocalLaunchOptions): StdioChannel {
  const p = prepare(input, options);
  const rootStat = lstatOrUndefined(p.root);
  if (rootStat === undefined || !rootStat.isDirectory()) throw new KernelError('launch-failed', `instance directory does not exist: ${p.plan.instanceId}`);
  // Check every state directory before deleting anything: a refusal leaves the root untouched.
  for (const dir of p.plan.stateDirs) {
    const st = lstatOrUndefined(resolveInside(p.root, dir));
    if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory())) throw new KernelError('launch-failed', `state directory is not a real directory: ${dir}`);
  }
  // Defence in depth (plans are not trusted, ADR-0009): nothing the host writes may land inside a state dir.
  const stateRoots = p.plan.stateDirs.map((d) => resolveInside(p.root, d));
  const insideState = (target: string) => stateRoots.some((s) => target === s || target.startsWith(`${s}/`));
  const created = [...p.plan.dirs.filter((d) => !p.plan.stateDirs.includes(d)), p.plan.launchDir, ...p.plan.files.map((f) => f.path)];
  for (const path of created) if (insideState(resolveInside(p.root, path))) throw new KernelError('launch-failed', `plan writes into a state directory: ${path}`);
  for (const entry of readdirSync(p.root)) {
    if (!p.plan.stateDirs.includes(entry)) rmSync(join(p.root, entry), { recursive: true, force: true });
  }
  return materializeAndSpawn(p, options, () => {
    // Re-check right before the start: a leftover process could have swapped a state dir for a symlink meanwhile.
    for (const dir of p.plan.stateDirs) {
      const st = lstatOrUndefined(resolveInside(p.root, dir));
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) throw new KernelError('launch-failed', `state directory is not a real directory: ${dir}`);
    }
  });
}

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

export { attachRemote, launchRemote, listRemote, relaunchRemote, type RemoteHost } from './remote.ts';
