// `PUT /v1/installs/{sha256}` (spec 044 design 4.2, AC6): the runner only streams the archive into a fresh input directory
// while hashing it — it never unpacks — then runs the one-shot install sandbox and reads one JSON line. A failed install
// or a lock file mismatch deletes the output directory. Installs are per (install id-free) archive hash and never shared
// across tenants (the runner serves one tenant).
import { createHash } from 'node:crypto';
import { dataPlugins } from '@guling/core';
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import type { Readable } from 'node:stream';
import { dataDeleteArgs, dataKillArgs, dataRunArgs, installSandboxSpec } from './oci.ts';

export const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
export const INSTALL_TIMEOUT_MS = 120_000;
const SHA = /^[0-9a-f]{64}$/;

export type InstallFailure = 'archive-mismatch' | 'archive-too-large' | 'install-failed' | 'install-timeout' | 'lockfile-mismatch' | 'busy';
export class InstallError extends Error {
  readonly code: InstallFailure;
  constructor(code: InstallFailure) {
    super(code);
    this.code = code;
  }
}

export interface InstallDeps {
  /** Root of install outputs (tmpfs): `<root>/<sha>/out` is mounted read-only into data sandboxes as /pkg. */
  root: string;
  runscRoot: string;
  /** Runs `runsc` with `args`; resolves with the exit code and stdout (stderr is discarded). */
  runSandbox(args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; timedOut: boolean }>;
  runsc(args: string[]): Promise<unknown>;
  newId?: () => string;
  timeoutMs?: number;
  /** Caps of one install output (security re-review 2); defaults OUTPUT_LIMITS. */
  outputLimits?: { bytes: number; inodes: number };
  log: (event: string, data?: Record<string, unknown>) => void;
}

const failInstall = (): never => {
  throw new InstallError('install-failed');
};

/** One install output: ≤ 512 MiB and ≤ 50 000 entries (the installs root is also a size-limited tmpfs, compose). */
export const OUTPUT_LIMITS = { bytes: 512 * 1024 * 1024, inodes: 50_000 };

/**
 * Host-side check of an install output before it is used (security re-review 2): walked with lstat, links never followed.
 * Only regular files, directories and symlinks; symlinks relative and staying inside the output; regular files with one
 * link; byte and inode caps. Modes normalised: setuid / setgid / sticky and group / other write cleared, files a+r,
 * directories a+rx. Throws InstallError('install-failed') on the first problem.
 */
export function sanitizeInstallOutput(root: string, limits = OUTPUT_LIMITS): void {
  let bytes = 0;
  let inodes = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (++inodes > limits.inodes) failInstall();
      if (st.isSymbolicLink()) {
        const target = readlinkSync(p);
        const rel = relative(root, resolvePath(dirname(p), target));
        if (isAbsolute(target) || target.includes('\0') || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) failInstall();
        continue;
      }
      if (st.isDirectory()) {
        chmodSync(p, (st.mode & 0o755) | 0o755);
        walk(p);
        continue;
      }
      if (!st.isFile() || st.nlink > 1) failInstall();
      bytes += st.size;
      if (bytes > limits.bytes) failInstall();
      chmodSync(p, (st.mode & 0o755) | 0o444);
    }
  };
  const top = lstatSync(root);
  if (!top.isDirectory()) failInstall();
  chmodSync(root, 0o755);
  walk(root);
}

export interface InstallResult {
  archiveSha256: string;
  lockfileSha256: string;
  packages: number;
}

export const outputDirOf = (root: string, sha: string) => join(root, sha, 'out');

export class Installer {
  private readonly d: InstallDeps;
  private running = 0;

  constructor(d: InstallDeps) {
    this.d = d;
  }

  installed(sha: string): InstallResult | undefined {
    if (!SHA.test(sha)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.d.root, sha, 'result.json'), 'utf8')) as InstallResult;
    } catch {
      return undefined;
    }
  }

  /** Streams `body` into a fresh input dir, checking the SHA-256 and length, then installs. Idempotent per hash. */
  async install(sha: string, body: Readable): Promise<InstallResult> {
    if (!SHA.test(sha)) throw new InstallError('archive-mismatch');
    const done = this.installed(sha);
    if (done !== undefined) {
      body.resume();
      return done;
    }
    if (this.running >= 1) throw new InstallError('busy');
    this.running++;
    const id = (this.d.newId ?? (() => dataPlugins.installSandboxIdOf(sha)))();
    const job = join(this.d.root, `.job-${id}`);
    try {
      mkdirSync(join(job, 'in'), { recursive: true, mode: 0o755 });
      const archivePath = join(job, 'in', 'archive');
      const hash = createHash('sha256');
      let size = 0;
      await new Promise<void>((resolve, reject) => {
        const file = createWriteStream(archivePath, { mode: 0o444, flags: 'wx' });
        body.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ARCHIVE_MAX_BYTES) {
            body.destroy();
            file.destroy();
            reject(new InstallError('archive-too-large'));
            return;
          }
          hash.update(chunk);
          file.write(chunk);
        });
        body.on('end', () => file.end(() => resolve()));
        body.on('error', () => reject(new InstallError('archive-mismatch')));
      });
      if (hash.digest('hex') !== sha) throw new InstallError('archive-mismatch');
      const outDir = join(job, 'out');
      // A fresh, per-job directory; the sandbox writes it as its (capability-less) root (oci.ts INSTALL_UID). Renamed
      // into place only after the lock file check.
      mkdirSync(outDir, { mode: 0o755 });
      const bundle = join(job, 'bundle');
      mkdirSync(bundle, { mode: 0o700 });
      writeFileSync(join(bundle, 'config.json'), JSON.stringify(installSandboxSpec(id, { inDir: join(job, 'in'), outDir })), { mode: 0o600 });
      const r = await this.d.runSandbox(dataRunArgs(this.d.runscRoot, bundle, id, false), this.d.timeoutMs ?? INSTALL_TIMEOUT_MS);
      await this.d.runsc(dataKillArgs(this.d.runscRoot, id));
      await this.d.runsc(dataDeleteArgs(this.d.runscRoot, id));
      if (r.timedOut) throw new InstallError('install-timeout');
      const last = r.stdout.trim().split('\n').at(-1) ?? '';
      let report: { ok?: unknown; code?: unknown; lockfileSha256?: unknown; packages?: unknown };
      try {
        report = JSON.parse(last) as typeof report;
      } catch {
        throw new InstallError('install-failed');
      }
      if (report.ok !== true) throw new InstallError(report.code === 'lockfile-mismatch' ? 'lockfile-mismatch' : 'install-failed');
      if (typeof report.lockfileSha256 !== 'string' || !SHA.test(report.lockfileSha256) || !Number.isInteger(report.packages) || (report.packages as number) < 1) throw new InstallError('install-failed');
      const result: InstallResult = { archiveSha256: sha, lockfileSha256: report.lockfileSha256, packages: report.packages as number };
      sanitizeInstallOutput(outDir, this.d.outputLimits ?? OUTPUT_LIMITS);
      const target = join(this.d.root, sha);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { mode: 0o755 });
      renameSync(outDir, outputDirOf(this.d.root, sha));
      writeFileSync(join(target, 'result.json'), JSON.stringify(result), { mode: 0o444 });
      this.d.log('data.installed', { archiveSha256: sha, packages: result.packages });
      return result;
    } catch (error) {
      this.d.log('data.install-failed', { archiveSha256: sha, code: error instanceof InstallError ? error.code : 'install-failed' });
      throw error instanceof InstallError ? error : new InstallError('install-failed');
    } finally {
      // The input, the bundle and any failed output never outlive the job.
      rmSync(job, { recursive: true, force: true });
      this.running--;
    }
  }

  remove(sha: string): void {
    if (SHA.test(sha) && existsSync(join(this.d.root, sha))) rmSync(join(this.d.root, sha), { recursive: true, force: true });
  }
}
