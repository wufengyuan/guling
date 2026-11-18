// Spec 040 AC16 compatibility baseline: single-machine DSH. Runs INSIDE a throwaway runtime-image container
// (`--network none`, no gVisor): a loopback fixture package source serves the given archives, `dsh plugin --profile acp
// add` installs each root package through the kernel adapter's own command into a fresh DSH_HOME, then DSH runs with the
// personal composition against an in-process scripted model and answers the same prompts as the personal instance.
// Prints `{ replies: string[] }`. Synthetic data only.
// Usage (container): node baseline.ts <archives-dir> <kernel-version> <base64 JSON { archives: string[], prompts: string[] }>
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { packageJsonOf } from '@guling/core';
import { DshAdapter, dialectFor } from '@guling/kernel-dsh';
import { launchPolicyFor } from '@guling/kernel-dsh/testing';
import { KernelProfile, withInstanceSecrets, type HarnessEvent } from '@guling/kernel-port';
import { relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel } from '@guling/sim-model';
import { readArchive } from '../../../tools/plugin-fixtures/src/build.ts';

const [archivesDir, version, input] = process.argv.slice(2) as [string, string, string];
const { archives, prompts } = JSON.parse(Buffer.from(input, 'base64').toString('utf8')) as { archives: string[]; prompts: string[] };
// The image's DSH bin as the dialect records it (kernel review L6).
const BIN = dialectFor(version)!.launch.imageBinPath;
const PORT = 18082;
const run = promisify(execFile);

// One loopback registry for all archives (metadata lists the archive's version; tarballs by file name).
const packages = new Map<string, { version: string; file: string; integrity: string; data: Buffer }>();
const roots: { name: string; version: string }[] = [];
for (const a of archives) {
  const { doc, files } = readArchive(readFileSync(join(archivesDir, a)));
  roots.push({ name: doc.root.slice(0, doc.root.lastIndexOf('@')), version: doc.root.slice(doc.root.lastIndexOf('@') + 1) });
  for (const p of doc.packages) packages.set(p.name, { version: p.version, file: p.file, integrity: p.integrity, data: files.get(`packages/${p.file}`)! });
}
const registry = createServer((req, res) => {
  const url = req.url ?? '/';
  const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
  if (tgz) {
    const p = packages.get(tgz[1]!);
    if (!p || p.file !== tgz[2]) return void res.writeHead(404).end();
    return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(p.data);
  }
  const name = decodeURIComponent(url.slice(1));
  const p = packages.get(name);
  if (!p) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  const { scripts: _s, ...manifest } = packageJsonOf(p.data);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: p.version }, versions: { [p.version]: { ...manifest, dist: { tarball: `http://127.0.0.1:${PORT}/${name}/-/${p.file}`, integrity: p.integrity } } } }));
});
await new Promise<void>((r) => registry.listen(PORT, '127.0.0.1', r));
const sim = await startSimModel();

const adapter = new DshAdapter({ version, binPath: BIN, nodeCommand: process.execPath });
const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
const rootDir = mkdtempSync(join(tmpdir(), 'compat-'));
const id = 'compat-baseline';
const plan = withInstanceSecrets(adapter.plan({ instanceId: id, profile, composition: { policy: 'personal', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
const inst = join(rootDir, id);
for (const d of [...(plan.dirs ?? []), plan.launchDir, 'home/.config/pnpm']) mkdirSync(join(inst, d), { recursive: true });
const env = { PATH: `/opt/sbxroot/usr/local/bin:${process.env.PATH ?? ''}`, HOME: join(inst, 'home'), DSH_HOME: join(inst, 'dsh-home'), DSH_AGENTS_HOME: join(inst, 'agents-home'), DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
const prep = adapter.profilePreparation!;
for (const r of roots.toSorted((a, b) => a.name.localeCompare(b.name))) {
  const add = prep.addCommand(r, `http://127.0.0.1:${PORT}/`);
  await run(process.execPath, [BIN, ...add.args], { cwd: join(inst, plan.launchDir), env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
}
const channel = relaunchLocal(plan, { rootDir, secrets: {}, ...launchPolicyFor(version, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
const driver = await adapter.connect(channel, profile);
const ws = join(rootDir, 'ws', 'u');
mkdirSync(ws, { recursive: true });
const { sessionId } = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
const ask = async (text: string) => {
  let reply = '';
  const off = driver.onEvent((e: HarnessEvent) => {
    if (e.type === 'message.delta' && e.sessionId === sessionId) reply += e.text;
  });
  await driver.prompt(sessionId, text);
  off();
  return reply;
};
// stdio MCP servers connect asynchronously after start: wait until their tools are offered (same on both sides).
for (let i = 0; i < 30 && !(await ask('[[say:@tools]]')).includes('fixture_add'); i++) await new Promise((r) => setTimeout(r, 1000));
const replies: string[] = [];
for (const text of prompts) replies.push(await ask(text));
await driver.shutdown();
await sim.close();
registry.close();
process.stdout.write(JSON.stringify({ replies }));
process.exit(0);
