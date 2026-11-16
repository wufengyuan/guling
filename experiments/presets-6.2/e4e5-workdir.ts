#!/usr/bin/env node
// Spec 036 T001 E4 + E5 on real DSH (scripted model), via kernel-port / kernel-dsh only.
// E4: with alias-shaped paths (spec 026 §6.5), where does the session working directory appear in model requests
//     of a preset session (four segments) and of a member-level session (three segments)? A reference matcher in the
//     shape of spec 026 §6.3 ('working-directory': find the deployment-format path, count distinct, match
//     `sessions.workspace_alias`) is run over every recorded request.
// E5: an executor-style session opened on the same instance at the parent's member directory (the design's
//     executor working directory) reads the three levels and not the parent's preset level.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { messagesText, profileFor, scratchDir, startInstance, version, writeResult, writeTree } from './lib.ts';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const alias = () => [...randomBytes(26)].map((b) => B32[b % 32]).join('');
const sim = await startSimModel({ models: ['sim-orchestrator', 'sim-executor'] });
const root = scratchDir('e45');
const wsRoot = join(root, 'ws');
const ids = { t: alias(), s: alias(), m: alias(), p: `p${alias()}` };
const ids2 = { ...ids, m: alias(), p: `p${alias()}` }; // a second member of the same space
const tree = writeTree(wsRoot, { tenant: 'TENANT-E45', space: 'SPACE-E45', member: 'MEMBER-E45', preset: 'PRESET-E45' }, ids);
const tree2 = writeTree(wsRoot, { tenant: 'TENANT-E45', space: 'SPACE-E45', member: 'MEMBER2-E45', preset: 'PRESET2-E45' }, ids2);

// Rows a gateway would see (spec 036 §4.1: workspace_alias = the full session working-directory alias).
const rows = [
  { session: 'root-preset', alias: `${ids.t}/${ids.s}/${ids.m}/${ids.p}` },
  { session: 'executor', alias: `${ids.t}/${ids.s}/${ids.m}` },
  { session: 'other-member-preset', alias: `${ids2.t}/${ids2.s}/${ids2.m}/${ids2.p}` },
];
const SEG = '[a-z2-7]{26}';
const matchers = {
  /** spec 026 as written today: exactly three segments. */
  threeSegments: new RegExp(`(?<=/)${SEG}/${SEG}/${SEG}(?=["/])`, 'g'),
  /** spec 036 §4.1 amendment: three or four segments, fourth `p` + 26. */
  threeOrFour: new RegExp(`(?<=/)${SEG}/${SEG}/${SEG}(?:/p${SEG})?(?=")`, 'g'),
};
function attribute(body: unknown, re: RegExp) {
  const found = new Set<string>();
  for (const m of messagesText(body as never)) for (const x of m.text.matchAll(re)) found.add(x[0]);
  if (found.size === 0) return { reason: 'no-carrier' };
  if (found.size > 1) return { reason: 'multiple', found: [...found] };
  const [path] = [...found];
  const hits = rows.filter((r) => r.alias === path);
  return hits.length === 1 ? { session: hits[0]!.session } : { reason: hits.length === 0 ? 'not-active' : 'multiple-rows' };
}

const result: Record<string, unknown> = { dshVersion: version };
const inst = await startInstance(root, 'e45-space', profileFor(sim.url, ['sim-orchestrator', 'sim-executor']));
try {
  const rootS = await inst.driver.openSession({ workingDirectory: tree.p, toolMounts: [] });
  const otherS = await inst.driver.openSession({ workingDirectory: tree2.p, toolMounts: [] });
  const execS = await inst.driver.openSession({ workingDirectory: tree.m, toolMounts: [], model: 'sim-executor' });
  const turns: { who: string; tag: string }[] = [];
  for (let i = 0; i < 3; i++) {
    for (const [who, s] of [['root-preset', rootS], ['other-member-preset', otherS], ['executor', execS]] as const) {
      const tag = `E45-${who}-${i}`;
      await inst.driver.prompt(s.sessionId, `${tag} [[say:ok]]`);
      turns.push({ who, tag });
    }
  }
  const reqFor = (tag: string) => sim.requests.find((r) => JSON.stringify(r.body.messages).includes(tag) && JSON.stringify(r.body.messages).lastIndexOf(tag) > -1 && !sim.requests.slice(sim.requests.indexOf(r) + 1).some((x) => JSON.stringify(x.body.messages).includes(tag)))!;
  const e4 = turns.map(({ who, tag }) => {
    const body = reqFor(tag).body;
    const all = JSON.stringify(body);
    const cwdLines = messagesText(body as never).flatMap((m) => [...m.text.matchAll(/Current working directory: "([^"]+)"/g)].map((x) => x[1]!.slice(wsRoot.length)));
    return {
      who,
      tag,
      cwdLines,
      absoluteAliasPathsInLabels: [...all.matchAll(/Instructions from: (\/[^\\]+)/g)].length,
      threeSegments: attribute(body, matchers.threeSegments),
      threeOrFour: attribute(body, matchers.threeOrFour),
    };
  });
  const ok = (k: 'threeSegments' | 'threeOrFour') => e4.every((r) => (r[k] as { session?: string }).session === r.who);
  result.e4 = {
    turns: e4,
    threeSegmentMatcherAttributesAll: ok('threeSegments'),
    threeOrFourMatcherAttributesAll: ok('threeOrFour'),
  };

  const execReq = JSON.stringify(reqFor('E45-executor-0').body.messages);
  result.e5 = {
    executorModel: reqFor('E45-executor-0').body.model,
    readsTenant: execReq.includes('TENANT-E45'),
    readsSpace: execReq.includes('SPACE-E45'),
    readsMember: execReq.includes('MEMBER-E45'),
    readsParentPreset: execReq.includes('PRESET-E45'),
    readsAnyPreset: /PRESET2?-E45/.test(execReq),
    parentStillHasPreset: JSON.stringify(reqFor('E45-root-preset-2').body.messages).includes('PRESET-E45'),
  };
  const e5 = result.e5 as Record<string, unknown>;
  result.e5pass = e5.readsTenant === true && e5.readsSpace === true && e5.readsMember === true && e5.readsAnyPreset === false && e5.parentStillHasPreset === true;
} catch (error) {
  result.error = String((error as Error).stack ?? error);
} finally {
  await inst.stop();
  await sim.close();
}
writeResult('e4e5-workdir', result);
console.log(JSON.stringify(result, (k, v) => (k === 'turns' ? (v as { who: string; cwdLines: string[]; threeSegments: unknown; threeOrFour: unknown }[]).slice(0, 3) : v), 1));
