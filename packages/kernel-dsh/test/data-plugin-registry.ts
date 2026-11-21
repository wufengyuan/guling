// Contract-test helper (spec 044): serves the synthetic data plugin fixtures (no dependencies) as an npm registry on a
// loopback port and installs them into a fresh DSH_HOME through the dialect's own documented `add` command.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ProfilePreparation } from '@guling/kernel-port';

export const FIXTURES = join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins');

function tgz(files: Record<string, Buffer>): Buffer {
  const out: Buffer[] = [];
  for (const [path, data] of Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))) {
    const h = Buffer.alloc(512);
    h.write(`package/${path}`, 0, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write('0', 156, 'latin1');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    out.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(out));
}

function filesOf(dir: string): Record<string, Buffer> {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { files?: string[] };
  const out: Record<string, Buffer> = { 'package.json': readFileSync(join(dir, 'package.json')) };
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
    else out[relative(dir, p)] = readFileSync(p);
  };
  for (const f of manifest.files ?? []) walk(join(dir, f));
  return out;
}

export interface FixtureRegistry {
  url: string;
  close(): Promise<void>;
}

export async function startFixtureRegistry(fixtures: readonly string[]): Promise<FixtureRegistry> {
  const pkgs = new Map<string, { manifest: Record<string, unknown>; bytes: Buffer }>();
  for (const f of fixtures) {
    const files = filesOf(join(FIXTURES, f));
    const manifest = JSON.parse(files['package.json']!.toString()) as Record<string, unknown>;
    pkgs.set(manifest.name as string, { manifest, bytes: tgz(files) });
  }
  let port = 0;
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    const t = /^\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+\.tgz$/.exec(url);
    if (t) {
      const p = pkgs.get(decodeURIComponent(t[1]!));
      return void res.writeHead(p ? 200 : 404).end(p?.bytes ?? '');
    }
    const name = decodeURIComponent(url.slice(1));
    const p = pkgs.get(name);
    if (p === undefined) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const version = p.manifest.version as string;
    const v = { ...p.manifest, dist: { tarball: `http://127.0.0.1:${port}/${name}/-/${name.split('/').pop()}-${version}.tgz`, integrity: `sha512-${createHash('sha512').update(p.bytes).digest('base64')}` } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: v } }));
  });
  // The dialect's add command only accepts the package view address (PACKAGE_VIEW_URL); contract files run one at a time.
  await new Promise<void>((r) => server.listen(18082, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(() => r(null)));
    },
  };
}

/** Async run (the registry is served by this process). */
export function run(env: NodeJS.ProcessEnv, entry: string, args: string[], cwd?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], { env, cwd: cwd ?? tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => process.kill(-child.pid!, 'SIGKILL'), 120_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** A fresh HOME / DSH_HOME pair under `root` (or a new temp dir) with the production pnpm settings. */
export function freshHome(root = mkdtempSync(join(tmpdir(), 'guling-dsh-data-'))): NodeJS.ProcessEnv {
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1', npm_config_update_notifier: 'false' };
  for (const d of [env.HOME, env.DSH_HOME, env.DSH_AGENTS_HOME, join(env.HOME, '.config/pnpm')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(env.HOME, '.config/pnpm/config.yaml'), 'engineStrict: true\nfetchRetries: 0\n');
  return env;
}

/** Installs `packages` (name@version) into the profile through the dialect's add command; throws with the tail on failure. */
export async function addAll(prep: ProfilePreparation, bin: string, env: NodeJS.ProcessEnv, registry: string, packages: readonly { name: string; version: string }[]): Promise<void> {
  const boot = prep.bootstrapCommand();
  if (boot !== undefined) await run(env, bin, boot.args);
  for (const p of packages) {
    const r = await run(env, bin, prep.addCommand(p, registry).args);
    if (r.status !== 0) throw new Error(`add ${p.name} failed: ${r.stderr.slice(-600)}`);
  }
}
