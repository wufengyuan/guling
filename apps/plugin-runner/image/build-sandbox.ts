// Builds the dedicated read-only sandbox root (spec 038 design 3 "沙箱根与冷启动"). Runs in the image build stage
// as root; no secrets and no extra environment are present there.
//
//   node apps/plugin-runner/image/build-sandbox.ts <repo dir> <gvisor.lock.json>
//
// 1. /opt/app: sandbox/{hooks,child,probe}.js and @guling/mcp-kit/plugin as .js (types erased with Node's own
//    module.stripTypeScriptTypes — none of them uses relative imports), zod as a real copy (no symlinks).
// 2. Compile cache: the synthetic example plugin p-bmi at /plugin, one `list` and one `call` with exactly the runtime
//    node arguments, as uid 65534 (Node keys the cache directory by uid), NODE_COMPILE_CACHE the only variable.
// 3. /opt/plugin-sandbox/rootfs: node and its shared libraries, /opt/app, empty mount points /plugin /tmp /dev /proc
//    /sys; no /run, no runner code, no runsc, no mcp-kit main entry. The top-level listing and the gVisor version
//    are registered in /opt/plugin-sandbox/manifest.json for the runner's self-check.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPILE_CACHE_DIR, NODE_BIN, SANDBOX_NODE_ARGS } from '../src/oci.ts';

export const SANDBOX_FILES = ['hooks', 'child', 'probe'] as const;

/** TypeScript → JavaScript by erasing types only (no transforms, no bundler). */
export function stripToJs(source: string): string {
  return stripTypeScriptTypes(source, { mode: 'strip' });
}

export interface AppTreeOptions {
  repoDir: string;
  /** Where the tree goes (/opt/app in the image; a temp dir in tests). */
  appDir: string;
}

/** Writes <appDir>/sandbox/*.js, <appDir>/node_modules/@guling/mcp-kit/{package.json,plugin.js} and zod. */
export function assembleAppTree({ repoDir, appDir }: AppTreeOptions): void {
  const sandboxDir = join(appDir, 'sandbox');
  mkdirSync(sandboxDir, { recursive: true });
  for (const name of SANDBOX_FILES) {
    writeFileSync(join(sandboxDir, `${name}.js`), stripToJs(readFileSync(join(repoDir, 'apps/plugin-runner/sandbox', `${name}.ts`), 'utf8')));
  }
  const kitDir = join(appDir, 'node_modules/@guling/mcp-kit');
  mkdirSync(kitDir, { recursive: true });
  // Only the plugin entry: the kit's main entry imports node:http and is not part of the sandbox.
  writeFileSync(join(kitDir, 'package.json'), `${JSON.stringify({ name: '@guling/mcp-kit', private: true, type: 'module', exports: { './plugin': './plugin.js' } }, null, 2)}\n`);
  writeFileSync(join(kitDir, 'plugin.js'), stripToJs(readFileSync(join(repoDir, 'packages/mcp-kit/src/plugin.ts'), 'utf8')));
  // zod as the kit resolves it, copied with symlinks dereferenced.
  const zodDir = dirname(createRequire(join(repoDir, 'packages/mcp-kit/package.json')).resolve('zod/package.json'));
  cpSync(realpathSync(zodDir), join(appDir, 'node_modules/zod'), { recursive: true, dereference: true });
}

/** The synthetic example plugin as a bundle tree (bundle `src/x.ts` → `<pluginDir>/x.ts`). */
export function writeExamplePlugin(repoDir: string, pluginDir: string): void {
  const src = join(repoDir, 'packages/mcp-kit/examples/plugin-bmi/src');
  mkdirSync(pluginDir, { recursive: true });
  for (const name of readdirSync(src)) if (name.endsWith('.ts')) writeFileSync(join(pluginDir, name), readFileSync(join(src, name)), { mode: 0o444 });
}

/** Runs the sandbox bootstrap like the OCI spec does (same args, env = NODE_COMPILE_CACHE only). */
export function runBootstrap(request: unknown, options: { uid?: number; gid?: number; cacheDir?: string; args?: readonly string[] } = {}): { status: number | null; stdout: string; stderr: string } {
  const [file, ...args] = options.args ?? SANDBOX_NODE_ARGS;
  const r = spawnSync(file!, args, {
    input: `${JSON.stringify(request)}\n`,
    env: { NODE_COMPILE_CACHE: options.cacheDir ?? COMPILE_CACHE_DIR },
    encoding: 'utf8',
    timeout: 60_000,
    ...(options.uid !== undefined ? { uid: options.uid, gid: options.gid ?? options.uid } : {}),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Copies a file below `root` at its directory's real path, keeping its own name (libstdc++.so.6 stays a regular file
 * of that name), and recreates top-level symlinks of the build image such as /lib → usr/lib that the path uses.
 */
function copyIntoRoot(root: string, path: string): void {
  const top = path.split('/')[1];
  if (top !== undefined) {
    const link = join(root, top);
    if (lstatSync(`/${top}`).isSymbolicLink() && !lstatExists(link)) symlinkSync(readlinkSync(`/${top}`), link);
  }
  const destination = join(root, relative('/', realpathSync(dirname(path))), basename(path));
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
  cpSync(realpathSync(path), destination, { dereference: true });
  chmodSync(destination, 0o555);
}

const lstatExists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

export function sharedLibraries(binary: string): string[] {
  const out = execFileSync('ldd', [binary], { encoding: 'utf8' });
  const libs = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /(?:=>\s*)?(\/\S+)\s+\(0x/.exec(line);
    if (m?.[1] !== undefined) libs.add(m[1]);
  }
  return [...libs].toSorted();
}

function main(): void {
  const [repoDir, lockPath] = process.argv.slice(2);
  if (repoDir === undefined || lockPath === undefined) throw new Error('usage: build-sandbox.ts <repo dir> <gvisor.lock.json>');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { version: string };
  const appDir = '/opt/app';
  const pluginDir = '/plugin';
  const outDir = '/opt/plugin-sandbox';
  const rootfs = join(outDir, 'rootfs');
  if (existsSync('/opt/plugin-sandbox')) throw new Error('/opt/plugin-sandbox already exists');

  // 1. App tree at its sandbox path.
  rmSync(appDir, { recursive: true, force: true });
  assembleAppTree({ repoDir, appDir });
  execFileSync('chmod', ['-R', 'a+rX,go-w', appDir]);

  // 2. Compile cache, written by uid 65534 with the exact runtime arguments.
  writeExamplePlugin(repoDir, pluginDir);
  execFileSync('chmod', ['-R', 'a+rX', pluginDir]);
  mkdirSync(COMPILE_CACHE_DIR, { recursive: true, mode: 0o755 });
  chownSync(COMPILE_CACHE_DIR, 65534, 65534);
  const list = runBootstrap({ op: 'list', name: 'p-bmi' }, { uid: 65534 });
  const call = runBootstrap({ op: 'call', name: 'p-bmi', tool: 'bmi_category', args: { heightCm: 170, weightKg: 65 }, context: { purpose: 'clinical', scope: 'own' } }, { uid: 65534 });
  if (list.status !== 0 || !list.stdout.includes('"bmi_category"')) throw new Error(`warm-up list failed: ${list.stdout}${list.stderr}`);
  if (call.status !== 0 || !call.stdout.includes('"structured"')) throw new Error(`warm-up call failed: ${call.stdout}${call.stderr}`);
  if (readdirSync(COMPILE_CACHE_DIR).length === 0) throw new Error('compile cache is empty');
  execFileSync('chown', ['-R', '0:0', COMPILE_CACHE_DIR]);
  execFileSync('chmod', ['-R', 'a+rX,go-w', COMPILE_CACHE_DIR]);
  rmSync(pluginDir, { recursive: true, force: true });

  // 3. Root filesystem.
  mkdirSync(rootfs, { recursive: true, mode: 0o755 });
  for (const path of [NODE_BIN, ...sharedLibraries(NODE_BIN)]) copyIntoRoot(rootfs, path);
  cpSync(appDir, join(rootfs, 'opt/app'), { recursive: true, dereference: true });
  for (const dir of ['plugin', 'tmp', 'dev', 'proc', 'sys']) mkdirSync(join(rootfs, dir), { mode: 0o755 });
  execFileSync('chown', ['-R', '0:0', rootfs]);
  execFileSync('chmod', ['-R', 'a+rX,go-w', rootfs]);
  const topLevel = readdirSync(rootfs).toSorted();
  for (const forbidden of ['run', 'app', 'usr/local/bin/runsc']) if (existsSync(join(rootfs, forbidden))) throw new Error(`forbidden path in sandbox root: ${forbidden}`);
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify({ topLevel, gvisorVersion: lock.version }, null, 2)}\n`, { mode: 0o444 });
  rmSync(appDir, { recursive: true, force: true });
  console.log(JSON.stringify({ topLevel, gvisorVersion: lock.version }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
