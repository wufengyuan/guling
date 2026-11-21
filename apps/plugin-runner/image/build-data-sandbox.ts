// Builds the data runner's read-only sandbox root (spec 044 design 4.1–4.3). Runs in the image build stage as root.
//
//   node apps/plugin-runner/image/build-data-sandbox.ts <repo dir> <gvisor.lock.json> <pnpm binary> <pnpm.lock.json>
//
// /opt/data-sandbox/rootfs: node and its shared libraries, the independently pinned pnpm binary (kernel L3: not the DSH
// runtime image's) and its libraries, /opt/guling/{data-init,data-install,view-registry}.ts and the core copies they use
// (archive, classify, registry-view, yaml), empty mount points (/pkg, /in, /out, /work, /run/ds, /run/mcp, /tmp, /dev, /proc,
// /sys, /etc/hosts, /etc/guling/ds-ca.pem). No runner code, no runsc. The gVisor version and the root path are recorded
// in /opt/data-sandbox/manifest.json for the runner's startup check.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharedLibraries } from './build-sandbox.ts';

const NODE_BIN = '/usr/local/bin/node';

function copyIntoRoot(root: string, path: string, mode = 0o555): void {
  const top = path.split('/')[1];
  if (top !== undefined) {
    const link = join(root, top);
    let exists = true;
    try {
      lstatSync(link);
    } catch {
      exists = false;
    }
    if (lstatSync(`/${top}`).isSymbolicLink() && !exists) symlinkSync(readlinkSync(`/${top}`), link);
  }
  const destination = join(root, relative('/', realpathSync(dirname(path))), basename(path));
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
  cpSync(realpathSync(path), destination, { dereference: true });
  chmodSync(destination, mode);
}

function main(): void {
  const [repoDir, gvisorLock, pnpmBin, pnpmLock] = process.argv.slice(2);
  if (repoDir === undefined || gvisorLock === undefined || pnpmBin === undefined || pnpmLock === undefined) throw new Error('usage: build-data-sandbox.ts <repo> <gvisor.lock.json> <pnpm> <pnpm.lock.json>');
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : process.arch;
  const lock = JSON.parse(readFileSync(pnpmLock, 'utf8')) as { version: string; binarySha256: Record<string, string> };
  const want = lock.binarySha256[arch];
  const got = createHash('sha256').update(readFileSync(pnpmBin)).digest('hex');
  if (want === undefined || got !== want) throw new Error(`pnpm binary for ${arch} not recorded or SHA-256 mismatch (${got})`);
  if (execFileSync(pnpmBin, ['--version'], { encoding: 'utf8' }).trim() !== lock.version) throw new Error('pnpm version mismatch');
  const out = '/opt/data-sandbox';
  const rootfs = join(out, 'rootfs');
  if (existsSync(out)) throw new Error(`${out} already exists`);
  mkdirSync(rootfs, { recursive: true, mode: 0o755 });
  for (const path of [NODE_BIN, ...sharedLibraries(NODE_BIN)]) copyIntoRoot(rootfs, path);
  for (const lib of sharedLibraries(pnpmBin)) copyIntoRoot(rootfs, lib);
  mkdirSync(join(rootfs, 'usr/local/bin'), { recursive: true });
  cpSync(pnpmBin, join(rootfs, 'usr/local/bin/pnpm'));
  chmodSync(join(rootfs, 'usr/local/bin/pnpm'), 0o555);
  const g = join(rootfs, 'opt/guling');
  mkdirSync(join(g, 'core/dsh-plugins'), { recursive: true });
  cpSync(join(repoDir, 'apps/plugin-runner/sandbox/data-init.ts'), join(g, 'data-init.ts'));
  cpSync(join(repoDir, 'apps/plugin-runner/sandbox/data-install.ts'), join(g, 'data-install.ts'));
  cpSync(join(repoDir, 'apps/runtime-host/sandbox/view-registry.ts'), join(g, 'view-registry.ts'));
  for (const f of ['archive.ts', 'classify.ts', 'registry-view.ts']) cpSync(join(repoDir, 'packages/core/src/dsh-plugins', f), join(g, 'core/dsh-plugins', f));
  const yamlDir = dirname(createRequire(join(repoDir, 'packages/core/package.json')).resolve('yaml/package.json'));
  cpSync(realpathSync(yamlDir), join(g, 'core/node_modules/yaml'), { recursive: true, dereference: true });
  for (const dir of ['pkg', 'in', 'out', 'work', 'run/ds', 'run/mcp', 'tmp', 'dev', 'proc', 'sys', 'etc/guling']) mkdirSync(join(rootfs, dir), { recursive: true, mode: 0o755 });
  // Empty mount points for the per-sandbox hosts file and the data source CA bundle (bind-mounted read-only).
  writeFileSync(join(rootfs, 'etc/hosts'), '');
  writeFileSync(join(rootfs, 'etc/guling/ds-ca.pem'), '');
  execFileSync('chown', ['-R', '0:0', rootfs]);
  execFileSync('chmod', ['-R', 'a+rX,go-w', rootfs]);
  for (const forbidden of ['app', 'usr/local/bin/runsc', 'opt/app']) if (existsSync(join(rootfs, forbidden))) throw new Error(`forbidden path in data sandbox root: ${forbidden}`);
  const gv = JSON.parse(readFileSync(gvisorLock, 'utf8')) as { version: string };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify({ gvisorVersion: gv.version, rootfs, pnpm: lock.version }, null, 2)}\n`, { mode: 0o444 });
  console.log(JSON.stringify({ rootfs, pnpm: lock.version }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
