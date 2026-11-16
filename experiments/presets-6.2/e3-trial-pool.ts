#!/usr/bin/env node
// Spec 036 T001 E3 (kernel side of the trial pool): a trial instance shares the space instance's launch baseline;
// crashing it and deleting its instance directory leave the space instance and its sessions untouched; an idle
// trial instance drains and stops cleanly. Run once on the fake runtime and once on real DSH (scripted model).
// The pool's per-tenant cap and idle timer are server logic that does not exist yet (spec 035's `pool` dimension
// is on hold); they have no kernel dependency and are covered by T007's unit tests, not here.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { launchPolicyFor, localDshBin } from '@guling/kernel-dsh/testing';
import type { KernelAdapter, KernelDriver, StdioChannel } from '@guling/kernel-port';
import { launchLocal } from '@guling/runtime-launcher';
import { startSimModel } from '@guling/sim-model';
import { adapter as dshAdapter, profileFor, scratchDir, version, writeResult, writeTree } from './lib.ts';

const sim = await startSimModel({ models: ['sim-orchestrator'] });
const profile = profileFor(sim.url, ['sim-orchestrator']);
const result: Record<string, unknown> = { dshVersion: version };

const strip = (p: object) => JSON.stringify(p).split('trial-1').join('X').split('space-1').join('X');
const ok = async (d: KernelDriver, sid: string, tag: string) => {
  try {
    const r = await d.prompt(sid, `${tag} [[say:ok]]`);
    return r.stopReason === 'end_turn';
  } catch {
    return false;
  }
};

async function runWith(name: string, adapter: KernelAdapter, policyFor: (args: string[]) => object) {
  const rootDir = scratchDir(`e3-${name}`);
  const ws = writeTree(join(rootDir, 'ws'), { tenant: 'TENANT-E3', space: 'SPACE-E3', member: 'MEMBER-E3', preset: 'PRESET-E3-DRAFT' });
  const spacePlan = adapter.plan({ instanceId: 'space-1', profile });
  const trialPlan = adapter.plan({ instanceId: 'trial-1', profile });
  const start = async (plan: typeof spacePlan): Promise<{ ch: StdioChannel; d: KernelDriver }> => {
    const ch = launchLocal(plan, { rootDir, secrets: { GULING_MODEL_KEY: 'synthetic-key' }, ...policyFor(plan.args) });
    return { ch, d: await adapter.connect(ch, profile) };
  };
  const space = await start(spacePlan);
  const trial = await start(trialPlan);
  const ss = await space.d.openSession({ workingDirectory: ws.m, toolMounts: [] });
  const ts = await trial.d.openSession({ workingDirectory: ws.p, toolMounts: [] });
  const r: Record<string, unknown> = {
    sameLaunchBaseline: strip(spacePlan) === strip(trialPlan),
    spaceOkBefore: await ok(space.d, ss.sessionId, 'E3-S1'),
    trialOkBefore: await ok(trial.d, ts.sessionId, 'E3-T1'),
  };
  // Crash the trial instance (process killed, directory kept), then delete its directory (state included).
  await trial.ch.kill();
  r.trialExit = await trial.ch.exited;
  r.trialPromptAfterCrashFails = !(await ok(trial.d, ts.sessionId, 'E3-T2'));
  r.spaceOkAfterTrialCrash = await ok(space.d, ss.sessionId, 'E3-S2');
  rmSync(join(rootDir, 'trial-1'), { recursive: true, force: true });
  r.trialDirDeleted = !existsSync(join(rootDir, 'trial-1'));
  r.spaceDirIntact = existsSync(join(rootDir, 'space-1')) && readdirSync(join(rootDir, 'space-1')).length > 0;
  r.spaceOkAfterTrialDirDeleted = await ok(space.d, ss.sessionId, 'E3-S3');
  // Idle drain: a fresh trial instance whose only session closes; shutdown stops the process; dir removable.
  const trial2 = await start(trialPlan);
  const t2 = await trial2.d.openSession({ workingDirectory: ws.p, toolMounts: [] });
  r.trialRelaunchedAfterDelete = await ok(trial2.d, t2.sessionId, 'E3-T3');
  await trial2.d.closeSession(t2.sessionId);
  await trial2.d.shutdown();
  r.idleShutdownExit = await Promise.race([trial2.ch.exited, new Promise((res) => setTimeout(() => res('timeout'), 15000))]);
  rmSync(join(rootDir, 'trial-1'), { recursive: true, force: true });
  r.spaceOkAfterIdleStop = await ok(space.d, ss.sessionId, 'E3-S4');
  await space.d.shutdown();
  await space.ch.kill();
  r.pass = r.sameLaunchBaseline === true && r.spaceOkBefore === true && r.trialOkBefore === true && r.trialPromptAfterCrashFails === true && r.spaceOkAfterTrialCrash === true && r.trialDirDeleted === true && r.spaceDirIntact === true && r.spaceOkAfterTrialDirDeleted === true && r.trialRelaunchedAfterDelete === true && r.idleShutdownExit !== 'timeout' && r.spaceOkAfterIdleStop === true;
  return r;
}

try {
  result.fake = await runWith('fake', new FakeKernelAdapter(), (args) => ({ allowedEntries: [args[0]!], allowedEnv: ['HOME'] }));
  const bin = localDshBin();
  result.dsh = await runWith('dsh', dshAdapter, () => launchPolicyFor(version, bin));
} catch (error) {
  result.error = String((error as Error).stack ?? error);
} finally {
  await sim.close();
}
result.pass = (result.fake as { pass?: boolean })?.pass === true && (result.dsh as { pass?: boolean })?.pass === true;
writeResult('e3-trial-pool', result);
console.log(JSON.stringify(result, null, 1));
process.exit(result.pass ? 0 : 1);
