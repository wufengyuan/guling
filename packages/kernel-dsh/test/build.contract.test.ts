// Spec 041 T005 contract (real DSH, local pnpm 12.11.2, no gVisor): the dialect's approved-build command builds exactly
// the listed name@version after an `--ignore-scripts` add, a listed-but-unallowed script fails the command, and the
// engine refusal of `add` is recognised. Synthetic packages served by an in-process registry on 127.0.0.1:18082.
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DshAdapter } from '../src/index.ts';
import { localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const adapter = new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath });
const prep = adapter.profilePreparation!;

function tgz(files: Record<string, string>): Buffer {
  const out: Buffer[] = [];
  for (const [path, text] of Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))) {
    const data = Buffer.from(text);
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
const marker = (name: string) => `require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, ${JSON.stringify(name)}), 'x')`;
const PKGS: Record<string, { manifest: Record<string, unknown>; files: Record<string, string> }> = {
  '@guling-ct/build-root': {
    manifest: { name: '@guling-ct/build-root', version: '1.0.0', license: 'UNLICENSED', files: ['cordis.patch.yml'], dependencies: { '@guling-ct/build-a': '1.0.0', '@guling-ct/build-b': '1.0.0' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } },
    files: { 'cordis.patch.yml': '- insert: []\n' },
  },
  '@guling-ct/build-a': { manifest: { name: '@guling-ct/build-a', version: '1.0.0', license: 'UNLICENSED', scripts: { postinstall: `node -e "${marker('CT-A-BUILT').replace(/"/g, '\\"')}"` } }, files: {} },
  '@guling-ct/build-b': { manifest: { name: '@guling-ct/build-b', version: '1.0.0', license: 'UNLICENSED', scripts: { postinstall: `node -e "${marker('CT-B-BUILT').replace(/"/g, '\\"')}"` } }, files: {} },
  '@guling-ct/engine-root': {
    manifest: { name: '@guling-ct/engine-root', version: '1.0.0', license: 'UNLICENSED', files: ['cordis.patch.yml'], engines: { dsh: '>=99.0.0' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } },
    files: { 'cordis.patch.yml': '- insert: []\n' },
  },
};
const tarballs = new Map(Object.entries(PKGS).map(([name, p]) => [name, tgz({ ...p.files, 'package.json': JSON.stringify(p.manifest) })]));
let server: Server;
let pnpmOk = false;

beforeAll(async () => {
  pnpmOk = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).stdout.trim() === '12.11.2';
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    const t = /^\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+\.tgz$/.exec(url);
    if (t) return void res.writeHead(tarballs.has(t[1]!) ? 200 : 404).end(tarballs.get(t[1]!) ?? '');
    const name = decodeURIComponent(url.slice(1));
    const p = PKGS[name];
    if (p === undefined) return void res.writeHead(404).end('{}');
    const bytes = tarballs.get(name)!;
    const v = { ...p.manifest, ...(p.manifest.scripts ? { hasInstallScript: true } : {}), dist: { tarball: `http://127.0.0.1:18082/${name}/-/${name.split('/')[1]}-1.0.0.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': v } }));
  });
  await new Promise<void>((r) => server.listen(18082, '127.0.0.1', r));
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r(null)));
});

function home(): { env: NodeJS.ProcessEnv; dsh: string; homeDir: string } {
  const root = tempRoot('build');
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1' };
  for (const d of [env.HOME, env.DSH_HOME, env.DSH_AGENTS_HOME, join(env.HOME, '.config/pnpm')]) mkdirSync(d, { recursive: true });
  // Same settings as production (launcher fsops `pnpmrc` writes engineStrict and fetchRetries for every generation).
  writeFileSync(join(env.HOME, '.config/pnpm/config.yaml'), 'engineStrict: true\nfetchRetries: 0\n');
  return { env, dsh: env.DSH_HOME, homeDir: env.HOME };
}
// Async: the registry is served by this process, so the child must not block the event loop (spawnSync would deadlock).
const run = (env: NodeJS.ProcessEnv, entry: string, args: string[], cwd?: string) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(entry.endsWith('.js') ? process.execPath : entry, entry.endsWith('.js') ? [entry, ...args] : args, { env, cwd: cwd ?? tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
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

describe(`DSH ${VERSION} 批准构建与引擎拒绝（规格 041 T001 E2 / E4）`, () => {
  it('NFR-SEC-010 rebuild 只重建所列的包，未许可的有脚本包使命令失败', async () => {
    expect(pnpmOk, 'pnpm 12.11.2 on PATH').toBe(true);
    const h = home();
    const boot = prep.bootstrapCommand()!;
    expect((await run(h.env, binPath, boot.args)).status).toBe(0);
    const add = prep.addCommand({ name: '@guling-ct/build-root', version: '1.0.0' }, 'http://127.0.0.1:18082/');
    const added = await run(h.env, binPath, add.args);
    expect(added.status, added.stderr).toBe(0);
    expect(existsSync(join(h.homeDir, 'CT-A-BUILT'))).toBe(false);
    const profile = join(h.dsh, prep.layout.profileDir);
    // Only A listed and allowed: A built, B not, exit 0.
    const a = prep.buildCommand([{ name: '@guling-ct/build-a', version: '1.0.0' }]);
    const r1 = await run(h.env, 'pnpm', a.args, profile);
    expect(r1.status, r1.stderr).toBe(0);
    expect(existsSync(join(h.homeDir, 'CT-A-BUILT'))).toBe(true);
    expect(existsSync(join(h.homeDir, 'CT-B-BUILT'))).toBe(false);
    // The dialect's argv has no unlisted name: a hand-made argv listing B without allowing it fails (fail closed).
    const forged = [...a.args.slice(0, 1), '@guling-ct/build-b', ...a.args.slice(1)];
    const r2 = await run(h.env, 'pnpm', forged, profile);
    expect(r2.status).not.toBe(0);
    expect(existsSync(join(h.homeDir, 'CT-B-BUILT'))).toBe(false);
    expect(execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim()).toBe('12.11.2');
  });

  it('REQ-PLG-001 engines.dsh 不兼容时 add 失败且方言识别引擎拒绝', async () => {
    const h = home();
    expect((await run(h.env, binPath, prep.bootstrapCommand()!.args)).status).toBe(0);
    const r = await run(h.env, binPath, prep.addCommand({ name: '@guling-ct/engine-root', version: '1.0.0' }, 'http://127.0.0.1:18082/').args);
    expect(r.status).not.toBe(0);
    expect(prep.engineIncompatible(`${r.stdout}\n${r.stderr}`)).toBe(true);
    expect(prep.engineIncompatible('ERR_PNPM_FETCH_404 GET http://127.0.0.1:18082/x: Not Found')).toBe(false);
  });
});
