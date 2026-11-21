// Contract-test helper (spec 050 T001 / T002): synthetic packages served by an in-process npm registry on the loopback
// relay address (127.0.0.1:18082, the only registry the dialect's `add` accepts), installed into a fresh personal or
// authoring profile through the dialect's documented `add` command, read back through `--dump-config` stdout and started
// with the local launcher. Guling never opens anything under the DSH_HOME: the experiments observe only the dump text,
// model-visible tools (the scripted model's requests) and marker files the synthetic packages write into a scratch
// directory outside it. Synthetic data only.
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { KernelProfile, withInstanceSecrets, type CompositionPolicy } from '@guling/kernel-port';
import { buildEnv, relaunchLocal } from '@guling/runtime-launcher';
import { DshAdapter } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir } from '../src/testing.ts';
import { tempRoot } from './temp-root.ts';

const run = promisify(execFile);

/** A deterministic npm tarball (`package/` prefix, ustar, gzip). */
export function tgz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))) {
    const body = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(`package/${name}`, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

export interface SyntheticPackage {
  name: string;
  version?: string;
  /** package.json fields merged over the defaults (`name`, `version`, `type: module`). */
  manifest?: Record<string, unknown>;
  files: Record<string, string>;
}

/** A configuration-only bundle: `package.json` and `cordis.patch.yml`, no code (what `classify.ts` calls not executable). */
export function configBundle(name: string, patch: string, dependencies?: Record<string, string>): SyntheticPackage {
  return { name, manifest: { exports: { './package.json': './package.json' }, files: ['cordis.patch.yml'], dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } }, ...(dependencies ? { dependencies } : {}) }, files: { 'cordis.patch.yml': patch } };
}

/** A Host plugin module that registers one model-visible tool and, when loaded, writes `marker` (outside any DSH_HOME). */
export function hostPlugin(name: string, tool: string, marker: string, version = '1.0.0'): SyntheticPackage {
  const code = [
    `import { writeFileSync } from 'node:fs';`,
    `const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: {}, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: async () => ({ ok: true }) });`,
    `export const name = ${JSON.stringify(`synthetic-${tool}`)};`,
    `export const inject = ['tools'];`,
    `export function apply(ctx) {`,
    `  writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
    `  ctx.effect(() => ctx.tools.register(defineTool({ name: ${JSON.stringify(tool)}, description: 'Synthetic probe tool.' })));`,
    `}`,
    '',
  ].join('\n');
  return { name, version, manifest: { main: 'index.js', exports: { '.': './index.js', './package.json': './package.json' } }, files: { 'index.js': code } };
}

export interface Registry {
  url: string;
  add(pkg: SyntheticPackage): void;
  close(): Promise<void>;
}

/** Starts the loopback registry (retries the listen: another contract file may hold the port for a moment). */
export async function startRegistry(): Promise<Registry> {
  const pkgs = new Map<string, Map<string, { data: Buffer; manifest: Record<string, unknown> }>>();
  const url = 'http://127.0.0.1:18082/';
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    const file = /^\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+-(\d[^/]*)\.tgz$/.exec(path);
    if (file) {
      const p = pkgs.get(decodeURIComponent(file[1]!))?.get(file[2]!);
      return void (p ? res.writeHead(200).end(p.data) : res.writeHead(404).end());
    }
    const name = decodeURIComponent(path.slice(1));
    const versions = pkgs.get(name);
    if (!versions) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const out: Record<string, unknown> = {};
    let latest = '';
    for (const [v, p] of versions) {
      latest = v;
      out[v] = { ...p.manifest, dist: { tarball: `${url}${name}/-/${name.split('/').pop()}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(p.data).digest('base64')}` } };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest }, versions: out }));
  });
  for (let i = 0; ; i++) {
    const ok = await new Promise<boolean>((r) => {
      server.once('error', () => r(false));
      server.listen(18082, '127.0.0.1', () => r(true));
    });
    if (ok) break;
    if (i > 240) throw new Error('port 18082 busy');
    await new Promise((r) => setTimeout(r, 500));
  }
  return {
    url,
    add: (p) => {
      const version = p.version ?? '1.0.0';
      const manifest = { name: p.name, version, type: 'module', license: 'UNLICENSED', ...p.manifest };
      const files = { 'package.json': JSON.stringify(manifest), ...p.files };
      if (!pkgs.has(p.name)) pkgs.set(p.name, new Map());
      pkgs.get(p.name)!.set(version, { data: tgz(files), manifest });
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(() => r(null)));
    },
  };
}

export interface KitOptions {
  version: string;
  bin: string;
  modelUrl?: string;
}

/**
 * Prepares an instance directory for `policy`, adds `roots` (name@1.0.0) through the dialect's add command and returns
 * the `--dump-config` text plus a `start()` that launches the kernel on that profile (the launcher keeps the personal
 * state directories, so the prepared profile is the one DSH loads).
 */
export async function prepared(o: KitOptions, policy: CompositionPolicy, roots: readonly string[], label: string) {
  const adapter = new DshAdapter({ version: o.version, binPath: o.bin, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(o.bin) });
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: o.modelUrl ?? 'http://127.0.0.1:9/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const rootDir = tempRoot(label);
  const id = `${label}-1`;
  const inst = join(rootDir, id);
  const plan = withInstanceSecrets(adapter.plan({ instanceId: id, profile, composition: { policy, memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
  for (const d of [...plan.dirs, plan.launchDir, 'home/.config/pnpm']) mkdirSync(join(inst, d), { recursive: true });
  for (const f of plan.files) {
    mkdirSync(dirname(join(inst, f.path)), { recursive: true });
    writeFileSync(join(inst, f.path), f.content);
  }
  const policyOpts = { ...launchPolicyFor(o.version, o.bin), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
  const env = { ...buildEnv(plan, inst, {}, policyOpts.allowedEnv, policyOpts.allowedInstanceSecrets), ...adapter.profilePreparation!.prepEnv };
  const prep = adapter.profilePreparation!;
  const boot = prep.bootstrapCommand();
  if (boot !== undefined) execFileSync(process.execPath, [o.bin, ...boot.args], { cwd: join(inst, plan.launchDir), env, stdio: 'ignore' });
  for (const r of roots) await run(process.execPath, [o.bin, ...prep.addCommand({ name: r, version: '1.0.0' }, 'http://127.0.0.1:18082/').args], { cwd: join(inst, plan.launchDir), env, timeout: 180_000 });
  const verify = prep.verifyCommand(plan.files.map((f) => join(inst, f.path))).args;
  const r = spawnSync(process.execPath, [o.bin, ...verify], { cwd: join(inst, plan.launchDir), env, encoding: 'utf8', timeout: 180_000 });
  const dump = { ok: r.status === 0, text: r.stdout, stderr: r.stderr };
  const start = async () => {
    const channel = relaunchLocal(plan, { rootDir, secrets: {}, ...policyOpts });
    const driver = await adapter.connect(channel, profile);
    const ws = join(rootDir, 'ws');
    mkdirSync(ws, { recursive: true });
    return { driver, ws };
  };
  return { adapter, prep, dump, start, scratch: rootDir };
}
