// Spec 040 design 10 step 5 (reference preparation of the fixtures): runs INSIDE a throwaway runtime-image container
// (`--network none`; the fixture package source runs on this container's loopback). For each archive: a fresh HOME and
// DSH_HOME, `dsh plugin --profile acp add <root>` through the kernel adapter's own command, then `--dump-config` for each
// composition policy; prints the rows each archive adds or changes relative to the dialect's base rows. Deviation from
// ADR-0047 (intake prepares in a gVisor preparation sandbox): the fixtures are Guling's own synthetic code.
// Usage (container): node reference-prep.ts <archives-dir> <kernel-version>
import { execFile } from 'node:child_process';
import { packageJsonOf } from '@guling/core';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilePatches, DshAdapter, dialectFor } from '@guling/kernel-dsh';
import { KernelProfile, type CompositionPolicy, type KernelRow } from '@guling/kernel-port';
import { readArchive } from './build.ts';

const [archivesDir, version] = process.argv.slice(2) as [string, string];
const adapter = new DshAdapter({ version });
const prep = adapter.profilePreparation!;
// The image's DSH bin as the dialect records it (kernel review L6).
const bin = dialectFor(version)!.launch.imageBinPath;
const POLICIES: CompositionPolicy[] = ['baseline', 'personal', 'personal-no-local-tools'];
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
const PORT = 18082;
// Async: the fixture package source runs in this same process and must keep answering while DSH / pnpm run.
const run = promisify(execFile);

/** Library-form fixture package source for one archive: metadata with default-form tarball URLs, files by integrity. */
async function serve(bytes: Buffer): Promise<() => Promise<void>> {
  const { doc, files } = readArchive(bytes);
  const byName = new Map(doc.packages.map((p) => [p.name, p]));
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    if (tgz) {
      const p = byName.get(tgz[1]!);
      const data = p && p.file === tgz[2] ? files.get(`packages/${p.file}`) : undefined;
      if (!data) return void res.writeHead(404).end();
      return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(data);
    }
    const p = byName.get(decodeURIComponent(url.slice(1)));
    if (!p) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const manifest = packageJsonOf(files.get(`packages/${p.file}`)!);
    const { scripts: _s, ...rest } = manifest;
    const v = { ...rest, dist: { tarball: `http://127.0.0.1:${PORT}/${p.name}/-/${p.file}`, integrity: p.integrity } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: p.name, 'dist-tags': { latest: p.version }, versions: { [p.version]: v } }));
  });
  await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', r));
  return () => new Promise((r) => server.close(() => r()));
}

const key = (r: KernelRow) => JSON.stringify([r.id, r.bundle, r.enabled, r.condition ?? null]);
const result: Record<string, unknown> = {};
for (const file of readdirSync(archivesDir).filter((f) => f.endsWith('.archive')).toSorted()) {
  const bytes = readFileSync(join(archivesDir, file));
  const { doc } = readArchive(bytes);
  const [name, ver] = [doc.root.slice(0, doc.root.lastIndexOf('@')), doc.root.slice(doc.root.lastIndexOf('@') + 1)];
  const root = mkdtempSync(join(tmpdir(), 'refprep-'));
  const env = { PATH: `/pnpm:${process.env.PATH ?? ''}`, HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
  for (const d of ['home/.config/pnpm', 'dsh-home', 'agents-home', 'launch', 'patches']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'home/.config/pnpm/config.yaml'), 'fetchRetries: 0\nfetchRetryMintimeout: 100\nfetchRetryMaxtimeout: 200\nengineStrict: true\n');
  const stop = await serve(bytes);
  const entry: Record<string, unknown> = {};
  try {
    const add = prep.addCommand({ name, version: ver }, `http://127.0.0.1:${PORT}/`);
    try {
      await run(process.execPath, [bin, ...add.args], { cwd: join(root, 'launch'), env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    } catch (error) {
      entry.prepareFails = true;
      process.stderr.write(`reference-prep: ${doc.root} add failed: ${String((error as { stderr?: string }).stderr ?? error).slice(-400)}\n`);
    }
    if (entry.prepareFails !== true) {
      for (const policy of POLICIES) {
        const patches = compilePatches(dialectFor(version)!, profile, { policy, memberDisabledRows: [] });
        for (const p of patches) writeFileSync(join(root, p.name), p.content);
        const v = prep.verifyCommand(patches.map((p) => join(root, p.name)));
        const out = (await run(process.execPath, [bin, ...v.args], { cwd: join(root, 'launch'), env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })).stdout;
        const base = new Set(prep.baseRows(policy).map(key));
        entry[policy] = prep.parseRowList(out).filter((r) => !base.has(key(r)));
      }
    }
  } finally {
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
  result[doc.root] = entry;
}
process.stdout.write(JSON.stringify(result));
