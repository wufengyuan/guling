// One call = one fresh gVisor sandbox (spec 038 design 3 "MCP 接口" / "清场"). Residue is checked before and after
// every call; any residue refuses the call, runs the privilege-dropped cleanup helper and makes the runner exit.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { SANDBOX_PARENT } from '@guling/gvisor';
import { ociSpec } from './oci.ts';
import { checkResidue, runKillHelper, settledResidue, type Residue, type ResidueProbe, type SpawnFn } from '@guling/gvisor';
import { deleteArgs, killArgs, runCommand } from '@guling/gvisor';

export const CALL_TIMEOUT_MS = 10_000;
export const LOAD_TIMEOUT_MS = 20_000;
export const OUTPUT_LIMIT_BYTES = 256 * 1024;
const STDERR_KEEP_BYTES = 2048;
export const MAX_CONSECUTIVE_ANOMALIES = 5;

export interface SandboxPaths {
  /** Bundle source (tmpfs), mounted read-only at /plugin. */
  sourceDir: string;
  /** Per-call directories (named volume, observed by the supervisor). */
  callsDir: string;
  /** runsc --root (named volume, observed by the supervisor). */
  runscRoot: string;
  /** Delegated cgroup namespace root. */
  cgroupRoot: string;
  rootfs?: string;
  runsc?: string;
  choom?: string;
}

export interface SandboxFs {
  mkdir(path: string, mode: number): void;
  writeFile(path: string, data: string, mode: number): void;
  rm(path: string): void;
  rmdir(path: string): void;
}

export interface SandboxDeps {
  paths: SandboxPaths;
  spawn: SpawnFn;
  /** Runs a runsc subcommand (kill / delete / list); never throws. */
  runsc(args: string[]): Promise<{ code: number | null; stdout: string }>;
  fs: SandboxFs;
  residue: ResidueProbe;
  /** Mutable set shared with the residue probe. */
  helpers: Set<number>;
  nodePath: string;
  /** Called when the runner must exit (residue, too many anomalies). Must not return normally in production. */
  exit(reason: string): void;
  log(event: string, data?: Record<string, unknown>): void;
  newCallId?: () => string;
  crypto?: string;
  helperWaitMs?: number;
}

export type SandboxFailure = 'residue' | 'timeout' | 'output-too-large' | 'sandbox-error' | 'bad-output' | 'busy' | 'unavailable';

export type SandboxOutcome = { ok: true; response: Record<string, unknown> } | { ok: false; reason: SandboxFailure };

export interface RunOptions {
  timeoutMs?: number;
  /** Self-check probe sandbox instead of the plugin bootstrap. */
  probe?: boolean;
  /** Called after the sandbox process starts and before its stdin is written (self-check reads cgroup values). */
  beforeInput?: (callId: string) => Promise<void>;
}

export const newCallId = () => `c${randomBytes(8).toString('hex')}`;

export class SandboxRunner {
  private readonly deps: SandboxDeps;
  private busy = false;
  private stopped = false;
  private anomalies = 0;

  constructor(deps: SandboxDeps) {
    this.deps = deps;
  }

  get consecutiveAnomalies(): number {
    return this.anomalies;
  }

  /** `request` is the JSON line written to the sandbox's stdin (never contains a token). */
  async run(request: unknown, options: RunOptions = {}): Promise<SandboxOutcome> {
    if (this.stopped) return { ok: false, reason: 'unavailable' };
    if (this.busy) return { ok: false, reason: 'busy' };
    this.busy = true;
    try {
      const before = await checkResidue(this.deps.residue);
      if (!before.clean) {
        await this.onResidue('pre-call', before);
        return { ok: false, reason: 'residue' };
      }
      const outcome = await this.runOnce(request, options);
      const after = await settledResidue(this.deps.residue);
      if (!after.clean) {
        await this.onResidue('post-call', after);
        return { ok: false, reason: 'residue' };
      }
      if (outcome.ok) this.anomalies = 0;
      else if (++this.anomalies >= MAX_CONSECUTIVE_ANOMALIES) this.stop('consecutive-anomalies');
      return outcome;
    } finally {
      this.busy = false;
    }
  }

  private stop(reason: string): void {
    this.stopped = true;
    this.deps.exit(reason);
  }

  private async onResidue(phase: string, residue: Residue): Promise<void> {
    this.stopped = true;
    this.deps.log('plugin.runner-residue', { phase, sandboxes: residue.sandboxes.length, cgroups: residue.cgroups.length, processes: residue.processes.length });
    // Best effort only; the supervisor decides. The runner exits whatever happens.
    await runKillHelper({ spawn: this.deps.spawn, nodePath: this.deps.nodePath, helpers: this.deps.helpers, ...(this.deps.helperWaitMs !== undefined ? { waitMs: this.deps.helperWaitMs } : {}) });
    this.deps.exit('residue');
  }

  private async runOnce(request: unknown, options: RunOptions): Promise<SandboxOutcome> {
    const { paths, fs } = this.deps;
    const id = (this.deps.newCallId ?? newCallId)();
    const dir = join(paths.callsDir, id);
    let result: SandboxOutcome = { ok: false, reason: 'sandbox-error' };
    try {
      fs.mkdir(dir, 0o700);
      const spec = ociSpec(id, { pluginSource: paths.sourceDir, ...(paths.rootfs !== undefined ? { rootfs: paths.rootfs } : {}), ...(this.deps.crypto !== undefined ? { crypto: this.deps.crypto } : {}), probe: options.probe === true });
      fs.writeFile(join(dir, 'config.json'), JSON.stringify(spec), 0o600);
      const input = `${JSON.stringify(request)}\n`;
      fs.writeFile(join(dir, 'request.json'), input, 0o600);
      result = await this.spawnSandbox(id, dir, input, options);
    } catch (error) {
      this.deps.log('plugin.sandbox-error', { phase: 'prepare', code: (error as NodeJS.ErrnoException).code ?? 'error' });
    } finally {
      await this.cleanup(id, dir);
    }
    return result;
  }

  private async spawnSandbox(id: string, dir: string, input: string, options: RunOptions): Promise<SandboxOutcome> {
    const { paths } = this.deps;
    const cmd = runCommand(paths.runscRoot, dir, id, paths.runsc, paths.choom);
    let child: ChildProcess;
    try {
      child = this.deps.spawn(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: '/' });
    } catch {
      return { ok: false, reason: 'sandbox-error' };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let failure: SandboxFailure | undefined;
    const kill = () => void this.deps.runsc(killArgs(paths.runscRoot, id));
    child.stdout?.on('data', (b: Buffer) => {
      if (failure !== undefined) return;
      size += b.length;
      if (size > OUTPUT_LIMIT_BYTES) {
        failure = 'output-too-large';
        kill();
        return;
      }
      chunks.push(b);
    });
    child.stderr?.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString('utf8')).slice(-STDERR_KEEP_BYTES);
    });
    child.stdin?.on('error', () => {});
    const timer = setTimeout(() => {
      failure ??= 'timeout';
      kill();
      child.kill('SIGKILL');
    }, options.timeoutMs ?? CALL_TIMEOUT_MS);
    const exited = new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', (code) => resolve(code));
    });
    try {
      if (options.beforeInput !== undefined) await options.beforeInput(id);
      child.stdin?.end(input);
      const code = await exited;
      if (failure !== undefined) return { ok: false, reason: failure };
      if (code !== 0) {
        // choom refusing to set oom_score_adj, runsc failing or the sandbox being killed: no output is used.
        this.deps.log('plugin.sandbox-error', { phase: 'run', exit: code, ...(options.probe === true ? { stderr } : {}) });
        return { ok: false, reason: 'sandbox-error' };
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      const last = text.slice(text.lastIndexOf('\n') + 1);
      try {
        const parsed = JSON.parse(last) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'bad-output' };
        return { ok: true, response: parsed as Record<string, unknown> };
      } catch {
        return { ok: false, reason: 'bad-output' };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async cleanup(id: string, dir: string): Promise<void> {
    const { paths, fs } = this.deps;
    await this.deps.runsc(killArgs(paths.runscRoot, id));
    await this.deps.runsc(deleteArgs(paths.runscRoot, id));
    try {
      fs.rmdir(join(paths.cgroupRoot, SANDBOX_PARENT, id));
    } catch {
      // runsc delete normally removes it; the residue check catches the rest
    }
    try {
      fs.rm(dir);
    } catch {
      // residue check catches it
    }
  }
}
