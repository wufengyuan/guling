// Process 1 of a data plugin install sandbox (spec 044 design 4.2, AC6; NFR-SEC-010). No network; the archive is read-only
// at /in/archive; /out is a fresh empty directory. A loopback view registry (the intake's `view-registry.ts`, copied into
// the sandbox root) serves exactly this archive's packages; pnpm installs the root package from it with scripts ignored;
// the resulting lock file must list exactly the archive's packages (name, version, integrity), each resolved in registry
// form with an integrity value (`link:`, `file:`, tarball URLs and git are refused). One JSON line on stdout. Never
// imports runner code (the sandbox root has its own copies).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CORE = process.env.GULING_CORE_DIR ?? '/opt/guling/core';
const IN = process.env.GULING_INTAKE_DIR ?? '/in';
const OUT = process.env.GULING_INSTALL_OUT ?? '/out';
const PNPM = process.env.GULING_PNPM ?? '/usr/local/bin/pnpm';
const VIEW = process.env.GULING_VIEW_REGISTRY ?? '/opt/guling/view-registry.ts';
const REGISTRY = 'http://127.0.0.1:18082/';

const out = (r: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.ok === true ? 0 : 1);
};

/** The fixed command shape (design 4.2, T001 E3): constant argv, only the registry and store point inside the sandbox. */
export const INSTALL_ARGS = ['install', '--ignore-scripts', `--registry=${REGISTRY}`, '--store-dir=/work/store', '--config.fetch-retries=0', '--config.engine-strict=false', '--reporter=silent'] as const;

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The archive's root name and version are written into package.json only when they are an npm name and an exact semver. */
export function rootSpecProblem(name: string, version: string): 'root-invalid' | undefined {
  return name.length <= 214 && NPM_NAME.test(name) && version.length <= 64 && EXACT_SEMVER.test(version) ? undefined : 'root-invalid';
}

const KEY_LINE = /^ {2}'?((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@[0-9A-Za-z.+-]+)'?:\s*$/;
const ATTR_LINE = /^ {4}[A-Za-z][A-Za-z0-9]*:(?:\s.*)?$/;

/**
 * Packages of a pnpm v9 lock file: `name@version` → { integrity, registryForm }. A resolution is in registry form only when
 * it has an integrity value and no `tarball`, `directory`, `repo`, `commit` or `type` key. Strict (security re-review 1):
 * any indented line under `packages:` that is neither a well-formed `name@version` key (two spaces) nor an attribute of
 * one (four spaces, or deeper continuation lines) makes the whole file unparsed (undefined) — a URL-form key is never skipped.
 */
export function lockPackages(text: string): Map<string, { integrity: string | null; registryForm: boolean }> | undefined {
  const found = new Map<string, { integrity: string | null; registryForm: boolean }>();
  let section = '';
  let current: string | null = null;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    if (/^\S/.test(line)) {
      section = line.replace(/:.*$/, '');
      current = null;
      continue;
    }
    if (section !== 'packages') continue;
    if (/^ {2}\S/.test(line)) {
      const key = KEY_LINE.exec(line);
      if (key === null || found.has(key[1]!)) return undefined;
      current = key[1]!;
      found.set(current, { integrity: null, registryForm: false });
      continue;
    }
    if (current === null) return undefined;
    if (/^ {4}\S/.test(line) && !ATTR_LINE.test(line)) return undefined;
    if (!/^ {4}/.test(line)) return undefined;
    const res = /^ {4}resolution:\s*\{(.*)\}\s*$/.exec(line);
    if (res) {
      const fields = Object.fromEntries(res[1]!.split(',').map((kv) => kv.split(':').map((x) => x.trim())).map(([k, ...v]) => [k, v.join(':')]));
      const integrity = typeof fields.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(fields.integrity) ? fields.integrity : null;
      const extra = Object.keys(fields).some((k) => k !== 'integrity');
      found.set(current, { integrity, registryForm: integrity !== null && !extra });
    }
  }
  return found;
}

const quoteKey = (n: string) => (/^[a-z0-9]/.test(n) && !n.includes('@') ? n : `'${n}'`);

/** `importers['.']`: exactly `dependencies: { <root>: { specifier: <v>, version: <v> } }` and nothing else (security re-review 1). */
export function importersProblem(text: string, root: { name: string; version: string }): 'importers' | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'importers:');
  if (start < 0) return 'importers';
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\S/.test(l)) break;
    if (l.trim() !== '') body.push(l);
  }
  const want = ['  .:', '    dependencies:', `      ${quoteKey(root.name)}:`, `        specifier: ${root.version}`, `        version: ${root.version}`];
  return body.length === want.length && body.every((l, i) => l === want[i]) ? undefined : 'importers';
}

/** Problem of an installed lock file against the archive's package list, or undefined (exact set, registry form). */
export function lockProblem(lockText: string, archivePackages: readonly { name: string; version: string; integrity: string }[], root?: { name: string; version: string }): string | undefined {
  if (/\b(?:link|file|git\+[a-z]+|git):/.test(lockText.replace(/^lockfileVersion:.*$/m, ''))) return 'non-registry-source';
  const got = lockPackages(lockText);
  if (got === undefined) return 'lock-unparsed';
  if (root !== undefined && importersProblem(lockText, root) !== undefined) return 'importers';
  const want = new Map(archivePackages.map((p) => [`${p.name}@${p.version}`, p.integrity]));
  if (got.size !== want.size) return 'package-set';
  for (const [k, v] of got) {
    if (!v.registryForm) return 'non-registry-source';
    if (want.get(k) !== v.integrity) return 'package-set';
  }
  return undefined;
}

async function main(): Promise<void> {
  const archive = (await import(join(CORE, 'dsh-plugins/archive.ts'))) as { readArchive(b: Buffer): { doc: { root: string; packages: { name: string; version: string; integrity: string }[] } } };
  let doc: { root: string; packages: { name: string; version: string; integrity: string }[] };
  try {
    doc = archive.readArchive(readFileSync(join(IN, 'archive'))).doc;
  } catch {
    return out({ ok: false, code: 'install-failed' });
  }
  const at = doc.root.lastIndexOf('@');
  const [rootName, rootVersion] = [doc.root.slice(0, at), doc.root.slice(at + 1)];
  if (at <= 0 || rootSpecProblem(rootName, rootVersion) !== undefined) return out({ ok: false, code: 'install-failed' });
  const view = spawn(process.execPath, [VIEW], { env: { PATH: process.env.PATH ?? '', GULING_INTAKE_DIR: IN, GULING_CORE_DIR: CORE }, stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    view.stdout.on('data', (d: Buffer) => {
      if (d.toString().includes('view-registry ready')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    view.on('exit', () => resolve(false));
  });
  if (!ready) return out({ ok: false, code: 'install-failed' });
  writeFileSync(join(OUT, 'package.json'), JSON.stringify({ name: 'guling-data-install', version: '0.0.0', private: true, dependencies: { [rootName]: rootVersion } }));
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(PNPM, [...INSTALL_ARGS], { cwd: OUT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/work/home', npm_config_update_notifier: 'false' }, stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('error', () => resolve(null));
    child.on('close', (c) => resolve(c));
  });
  view.kill('SIGKILL');
  if (code !== 0) return out({ ok: false, code: 'install-failed' });
  let lock: string;
  try {
    lock = readFileSync(join(OUT, 'pnpm-lock.yaml'), 'utf8');
  } catch {
    return out({ ok: false, code: 'lockfile-mismatch' });
  }
  const problem = lockProblem(lock, doc.packages, { name: rootName, version: rootVersion });
  if (problem !== undefined) return out({ ok: false, code: 'lockfile-mismatch', reason: problem });
  out({ ok: true, lockfileSha256: createHash('sha256').update(lock).digest('hex'), packages: doc.packages.length });
}

if (process.argv[1]?.endsWith('data-install.ts') && process.env.GULING_INSTALL_TEST !== '1') await main();
