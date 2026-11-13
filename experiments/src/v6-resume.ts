#!/usr/bin/env node
// V6 (step 2.12, ADR-0017): does ACP session/resume work after the DSH process restarts in the same instance
// directory, keeping only some sub-directories? Does it fail with a fresh directory or an unknown session id?
// Guling never reads the preserved directories; it only decides what to keep.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { CREDENTIAL_HEADER, startToolServer } from '@guling/kernel-contract';
import { DshAdapter } from '@guling/kernel-dsh';
import { launchPolicyFor, localDshBin, productionVersion } from '@guling/kernel-dsh/testing';
import { KernelProfile, LaunchPlan, type StdioChannel } from '@guling/kernel-port';
import { buildEnv, launchLocal, resolveInside } from '@guling/runtime-launcher';
import { startSimModel } from '@guling/sim-model';
import { writeResult } from './common.ts';

const version = productionVersion();
const bin = localDshBin();
const policy = launchPolicyFor(version, bin);
const adapter = new DshAdapter({ version, binPath: bin, nodeCommand: process.execPath });
const sim = await startSimModel({ models: ['sim-orchestrator'] });
const tools = await startToolServer();
const rootDir = mkdtempSync(join(tmpdir(), 'v6-resume-'));
const ws = join(rootDir, 'ws', 'u1');
mkdirSync(ws, { recursive: true });
writeFileSync(join(rootDir, 'ws', '.guling-root'), '');
const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator', contextWindow: 131072 }], defaultModel: 'sim-orchestrator' } });
const secrets = { GULING_MODEL_KEY: 'k' };
const mount = (credential: string) => [{ name: 'guling', url: tools.url, headers: { [CREDENTIAL_HEADER]: credential } }];

/** Minimal in-place restart for the experiment: keep `keep`, rebuild the rest, start again. */
function relaunch(input: LaunchPlan, keep: string[]): StdioChannel {
  const plan = LaunchPlan.parse(input);
  const root = resolveInside(rootDir, plan.instanceId);
  for (const entry of readdirSync(root)) if (!keep.includes(entry)) rmSync(join(root, entry), { recursive: true, force: true });
  for (const d of plan.dirs) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(join(root, plan.launchDir), { recursive: true });
  for (const f of plan.files) {
    mkdirSync(dirname(join(root, f.path)), { recursive: true });
    writeFileSync(join(root, f.path), f.content, { flag: 'wx' });
  }
  const args = plan.args.map((a) => a.split('${INSTANCE_ROOT}').join(root));
  const child = spawn(plan.command, args, { cwd: join(root, plan.launchDir), env: buildEnv(plan, root, secrets, policy.allowedEnv), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => child.once('exit', (code, signal) => r({ code, signal })));
  return {
    readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    exited,
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

const result: Record<string, unknown> = { dshVersion: version, date: new Date().toLocaleDateString('sv-SE') };
const plan = adapter.plan({ instanceId: 'inst-a', profile });
let channel = launchLocal(plan, { rootDir, secrets, ...policy });
let driver = await adapter.connect(channel, profile);
const s = await driver.openSession({ workingDirectory: ws, toolMounts: mount('gls_before') });
await driver.prompt(s.sessionId, 'REMEMBER-MARKER-1 [[say:first]]');
result.dirsAfterFirst = readdirSync(join(rootDir, 'inst-a'));
await channel.kill(); // crash: process gone, directory kept

for (const keep of [['dsh-home'], ['dsh-home', 'home', 'agents-home']]) {
  const started = Date.now();
  channel = relaunch(plan, keep);
  driver = await adapter.connect(channel, profile);
  const key = `keep:${keep.join('+')}`;
  try {
    await driver.resumeSession(s.sessionId, { workingDirectory: ws, toolMounts: mount(`gls_after_${keep.length}`) });
    const resumeMs = Date.now() - started;
    const before = tools.calls.length;
    await driver.prompt(s.sessionId, `AFTER-RESUME-${keep.length} [[call:${adapter.mountedToolName('guling', 'whoami')} {}]]`);
    const req = sim.requests.toReversed().find((r) => JSON.stringify(r.body).includes(`AFTER-RESUME-${keep.length}`));
    result[key] = { resumed: true, resumeMs, historyCarried: JSON.stringify(req?.body.messages ?? []).includes('REMEMBER-MARKER-1'), credentialsSeen: tools.calls.slice(before).map((c) => c.credential) };
  } catch (error) {
    result[key] = { resumed: false, error: String(error) };
  }
  await channel.kill();
}

const fresh = adapter.plan({ instanceId: 'inst-b', profile });
channel = launchLocal(fresh, { rootDir, secrets, ...policy });
driver = await adapter.connect(channel, profile);
for (const [key, id] of [['fresh', s.sessionId], ['unknown', '00000000-0000-0000-0000-000000000000']] as const) {
  try {
    await driver.resumeSession(id, { workingDirectory: ws, toolMounts: [] });
    result[key] = { resumed: true };
  } catch (error) {
    result[key] = { resumed: false, error: String(error) };
  }
}
await channel.kill();
await sim.close();
await tools.close();

const ok = (result['keep:dsh-home'] as { resumed: boolean; historyCarried?: boolean }).historyCarried === true && (result.fresh as { resumed: boolean }).resumed === false;
result.pass = ok;
writeResult('v6-resume', result);
console.log(JSON.stringify(result, null, 2));
process.exit(ok ? 0 : 1);
