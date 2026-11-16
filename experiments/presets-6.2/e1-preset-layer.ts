#!/usr/bin/env node
// Spec 036 T001 E1 (a)–(e): how the installed DSH reads a fourth AGENTS.md level, observed only from the model
// side (scripted model server) through kernel-port / kernel-dsh. E1(f) (real local model) is e1f-conflicts.ts.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { messagesText, profileFor, scratchDir, startInstance, version, writeResult, writeTree } from './lib.ts';

const sim = await startSimModel({ models: ['sim-orchestrator', 'sim-executor'] });
const root = scratchDir('e1');
const ws = join(root, 'ws');
const profile = profileFor(sim.url, ['sim-orchestrator', 'sim-executor']);
const result: Record<string, unknown> = { dshVersion: version, date: new Date().toISOString().slice(0, 10) };

/** The instruction message of the last request for a session prompt carrying `tag`. */
function lastRequest(tag: string) {
  const req = sim.requests.toReversed().find((r) => JSON.stringify(r.body.messages).includes(tag));
  if (req === undefined) throw new Error(`no request with ${tag}`);
  return { model: req.body.model, msgs: messagesText(req.body as never) };
}
const instructionMsgs = (msgs: { role: string; text: string }[]) => msgs.filter((m) => m.text.includes('Instructions from:'));

const fill = (tag: string, bytes: number) => {
  const head = `${tag}-HEAD\n`;
  const tail = `\n${tag}-TAIL`;
  const n = bytes - head.length - tail.length;
  if (n < 0) throw new Error('too small');
  return head + 'filler line for size check..\n'.repeat(Math.ceil(n / 29) + 1).slice(0, n) + tail;
};
// Alias-shaped path segments (spec 026 §6.5: 26 base32 chars; preset segment `p` + 26), so path labels have production length.
const seg = (c: string, n: number) => (c + String(n).padStart(4, '0')).padEnd(26, 'q');

let inst = await startInstance(root, 'e1-space', profile);
try {
  // (a) read order and the kernel's own framing of the levels.
  const a = writeTree(ws, { tenant: 'TENANT-MARK-A1', space: 'SPACE-MARK-A2', member: 'MEMBER-MARK-A3', preset: 'PRESET-MARK-A4' }, { t: 'ta', s: 'sa', m: 'ma', p: 'pa' });
  const sa = await inst.driver.openSession({ workingDirectory: a.p, toolMounts: [] });
  await inst.driver.prompt(sa.sessionId, 'E1A [[say:ok]]');
  const am = lastRequest('E1A').msgs;
  const ins = instructionMsgs(am);
  const text = ins[0]?.text ?? '';
  const pos = ['TENANT-MARK-A1', 'SPACE-MARK-A2', 'MEMBER-MARK-A3', 'PRESET-MARK-A4'].map((k) => ({ k, at: text.indexOf(k) }));
  result.a = {
    instructionMessages: ins.length,
    role: ins[0]?.role,
    messageIndex: am.findIndex((m) => m === ins[0]),
    promptIndex: am.findIndex((m) => m.text.includes('E1A')),
    allFourRead: pos.every((p) => p.at >= 0),
    order: pos.toSorted((x, y) => x.at - y.at).map((p) => p.k),
    deepestLast: pos[3]!.at > Math.max(pos[0]!.at, pos[1]!.at, pos[2]!.at),
    // Kernel-authored framing text (not Guling's): first lines of the wrapper.
    kernelFraming: text.split('\n').slice(0, 2).join('\n'),
    deeperTakesPrecedenceStated: /More specific instructions take precedence over broader ones/.test(text),
    pathLabels: [...text.matchAll(/Instructions from: (\S+)/g)].map((m) => m[1]),
  };

  // (b) two sessions on the same running instance, preset dirs created after the instance started.
  const b1 = writeTree(ws, { tenant: 'TENANT-MARK-B', space: 'SPACE-MARK-B', member: 'MEMBER-B1', preset: 'PRESET-B-ONE' }, { t: 'tb', s: 'sb', m: 'm1', p: 'p1' });
  const b2 = writeTree(ws, { tenant: 'TENANT-MARK-B', space: 'SPACE-MARK-B', member: 'MEMBER-B1', preset: 'PRESET-B-TWO' }, { t: 'tb', s: 'sb', m: 'm1', p: 'p2' });
  const b3 = writeTree(ws, { tenant: 'TENANT-MARK-B', space: 'SPACE-MARK-B', member: 'MEMBER-B1' }, { t: 'tb', s: 'sb', m: 'm1', p: 'unused' });
  const pidBefore = inst.channel;
  const s1 = await inst.driver.openSession({ workingDirectory: b1.p, toolMounts: [] });
  await inst.driver.prompt(s1.sessionId, 'E1B-S1-T1 [[say:ok]]');
  const s1t1 = JSON.stringify(lastRequest('E1B-S1-T1').msgs);
  const s2 = await inst.driver.openSession({ workingDirectory: b2.p, toolMounts: [] });
  await inst.driver.prompt(s2.sessionId, 'E1B-S2-T1 [[say:ok]]');
  const s2t1 = JSON.stringify(lastRequest('E1B-S2-T1').msgs);
  const s0 = await inst.driver.openSession({ workingDirectory: b3.m, toolMounts: [] });
  await inst.driver.prompt(s0.sessionId, 'E1B-S0-T1 [[say:ok]]');
  const s0t1 = JSON.stringify(lastRequest('E1B-S0-T1').msgs);
  await inst.driver.prompt(s1.sessionId, 'E1B-S1-T2 [[say:ok]]');
  const s1t2 = JSON.stringify(lastRequest('E1B-S1-T2').msgs);
  result.b = {
    s1SeesOwnPreset: s1t1.includes('PRESET-B-ONE') && s1t2.includes('PRESET-B-ONE'),
    s1SeesOtherPreset: s1t1.includes('PRESET-B-TWO') || s1t2.includes('PRESET-B-TWO'),
    s2SeesOwnPreset: s2t1.includes('PRESET-B-TWO'),
    s2SeesOtherPreset: s2t1.includes('PRESET-B-ONE'),
    memberSessionSeesAnyPreset: s0t1.includes('PRESET-B-'),
    memberSessionSeesThreeLevels: ['TENANT-MARK-B', 'SPACE-MARK-B', 'MEMBER-B1'].every((k) => s0t1.includes(k)),
    s1ContextUnchangedAfterS2: s1t2.includes('PRESET-B-ONE') && !s1t2.includes('PRESET-B-TWO'),
    instanceRestarted: inst.channel !== pidBefore,
  };

  // (b') live session: an edit of the preset file mid-session (no tool fs access) is not picked up.
  writeFileSync(join(b1.p, 'AGENTS.md'), 'PRESET-B-ONE-EDITED');
  await inst.driver.prompt(s1.sessionId, 'E1B-S1-T3 [[say:ok]]');
  const s1t3m = lastRequest('E1B-S1-T3').msgs;
  result.bLiveEdit = { editedSeen: JSON.stringify(s1t3m).includes('PRESET-B-ONE-EDITED'), how: s1t3m.filter((m) => m.text.includes('PRESET-B-ONE-EDITED')).map((m) => m.text.slice(0, 400)) };

  // (c) budget: all four files carry HEAD/TAIL markers; totals around maxBytes (65,536).
  const MAX = 65536;
  let caseNo = 0;
  const alias = (n: number) => ({ t: seg('t', n), s: seg('s', n), m: seg('m', n), p: `p${seg('p', n)}` });
  async function budgetCase(name: string, sizes: [number, number, number, number]) {
    caseNo++;
    const tags = ['TEN', 'SPA', 'MEM', 'PRE'].map((x) => `${x}${caseNo}`);
    const d = writeTree(ws, { tenant: fill(tags[0]!, sizes[0]), space: fill(tags[1]!, sizes[1]), member: fill(tags[2]!, sizes[2]), preset: fill(tags[3]!, sizes[3]) }, alias(caseNo));
    const s = await inst.driver.openSession({ workingDirectory: d.p, toolMounts: [] });
    let error: string | undefined;
    try {
      await inst.driver.prompt(s.sessionId, `E1C-${caseNo} [[say:ok]]`);
    } catch (e) {
      error = String(e);
    }
    const msgs = error ? [] : lastRequest(`E1C-${caseNo}`).msgs;
    const insText = instructionMsgs(msgs).map((m) => m.text).join('\n');
    const all = JSON.stringify(msgs);
    const levels: Record<string, { head: boolean; tail: boolean }> = Object.fromEntries(
      tags.map((t, i) => [['tenant', 'space', 'member', 'preset'][i], { head: all.includes(`${t}-HEAD`), tail: all.includes(`${t}-TAIL`) }]),
    );
    const fileBytes = sizes.reduce((x, y) => x + y, 0);
    return { name, sizes, fileBytes, error, levels, instructionMessageBytes: Buffer.byteLength(insText, 'utf8'), wrapperOverheadBytes: Buffer.byteLength(insText, 'utf8') - fileBytes, otherWarnings: msgs.filter((m) => /truncat|omitted|budget|exceed/i.test(m.text) && !m.text.includes('Instructions from:')).map((m) => m.text.slice(0, 300)), truncationNotes: [...insText.matchAll(/[^\n]*(truncat|omitted|budget|exceed|skipp)[^\n]*/gi)].map((m) => m[0].slice(0, 200)) };
  }
  const q = MAX / 4;
  const cases = [];
  cases.push(await budgetCase('small (sanity, 4×1000)', [1000, 1000, 1000, 1000]));
  cases.push(await budgetCase('Guling caps: 3×16 KiB + 8 KiB preset', [16384, 16384, 16384, 8192]));
  cases.push(await budgetCase('total = maxBytes (equal)', [q, q, q, q]));
  cases.push(await budgetCase('total = maxBytes + 1 (preset +1)', [q, q, q, q + 1]));
  cases.push(await budgetCase('total = maxBytes + 1 (tenant +1)', [q + 1, q, q, q]));
  cases.push(await budgetCase('overflow by tenant (40K+16K+4K+8K)', [40000, 16384, 4096, 8192]));
  cases.push(await budgetCase('overflow by preset (8K+8K+8K+48K)', [8192, 8192, 8192, 49152]));
  cases.push(await budgetCase('preset alone > maxBytes', [1000, 1000, 1000, 70000]));
  // Threshold search: largest equal-ish total at which all four levels are intact.
  let lo = 4000;
  let hi = 80000;
  const probes = [];
  while (hi - lo > 8) {
    const mid = Math.floor((lo + hi) / 2);
    const each = Math.floor(mid / 4);
    const r = await budgetCase(`threshold probe ${mid}`, [each, each, each, mid - 3 * each]);
    const intact = Object.values(r.levels).every((l) => l.head && l.tail);
    probes.push({ total: mid, intact });
    if (intact) lo = mid;
    else hi = mid;
  }
  result.c = { maxBytes: MAX, cases, threshold: { largestIntactTotal: lo, smallestBrokenTotal: hi, probes } };

  // (e) per-session model on the root session.
  const e = writeTree(ws, { tenant: 'TENANT-E', preset: 'PRESET-E' }, { t: 'te', s: 's', m: 'm', p: 'p' });
  const se = await inst.driver.openSession({ workingDirectory: e.p, toolMounts: [], model: 'sim-executor' });
  await inst.driver.prompt(se.sessionId, 'E1E-1 [[say:ok]]');
  const sd = await inst.driver.openSession({ workingDirectory: e.p, toolMounts: [] });
  await inst.driver.prompt(sd.sessionId, 'E1E-2 [[say:ok]]');
  result.e = { nonDefaultModelRequested: lastRequest('E1E-1').model, defaultModelRequested: lastRequest('E1E-2').model };

  // (d) in-place restart (stateDirs only) then resume: are AGENTS.md files re-read?
  const d1 = writeTree(ws, { tenant: 'TENANT-D-V1', space: 'SPACE-D', member: 'MEMBER-D', preset: 'PRESET-D1-V1' }, { t: 'td', s: 's', m: 'm', p: 'p1' });
  const d2 = writeTree(ws, { tenant: 'TENANT-D-V1', space: 'SPACE-D', member: 'MEMBER-D', preset: 'PRESET-D2-V1' }, { t: 'td', s: 's', m: 'm', p: 'p2' });
  const d3 = writeTree(ws, { tenant: 'TENANT-D-V1', space: 'SPACE-D', member: 'MEMBER-D', preset: 'PRESET-D3-V1' }, { t: 'td', s: 's', m: 'm', p: 'p3' });
  const sessions = [];
  for (const [i, dir] of [d1.p, d2.p, d3.p].entries()) {
    const s = await inst.driver.openSession({ workingDirectory: dir, toolMounts: [] });
    await inst.driver.prompt(s.sessionId, `E1D-${i}-BEFORE [[say:ok]]`);
    sessions.push(s.sessionId);
  }
  await inst.restart();
  writeFileSync(join(d1.p, 'AGENTS.md'), 'PRESET-D1-V2'); // changed
  rmSync(join(d2.p, 'AGENTS.md')); // deleted
  // d3 unchanged
  const resumed = [];
  for (const [i, dir] of [d1.p, d2.p, d3.p].entries()) {
    let error: string | undefined;
    try {
      await inst.driver.resumeSession(sessions[i]!, { workingDirectory: dir, toolMounts: [] });
      await inst.driver.prompt(sessions[i]!, `E1D-${i}-AFTER [[say:ok]]`);
    } catch (err) {
      error = String(err);
    }
    if (error) {
      resumed.push({ case: ['changed', 'deleted', 'unchanged'][i], error });
      continue;
    }
    const msgs = lastRequest(`E1D-${i}-AFTER`).msgs;
    const all = JSON.stringify(msgs);
    const tag = `PRESET-D${i + 1}`;
    resumed.push({
      case: ['changed', 'deleted', 'unchanged'][i],
      historyCarried: all.includes(`E1D-${i}-BEFORE`),
      instructionMessages: instructionMsgs(msgs).length,
      oldPresetSeen: all.includes(`${tag}-V1`),
      newPresetSeen: all.includes(`${tag}-V2`),
      presetOccurrences: all.split(`${tag}-V1`).length - 1,
      reconcileNotes: msgs.filter((m) => /AGENTS\.md/.test(m.text) && !m.text.includes('Instructions from:')).map((m) => m.text.slice(0, 400)),
      lastInstructionMessage: instructionMsgs(msgs).at(-1)?.text.slice(0, 600),
    });
  }
  result.d = resumed;
} catch (error) {
  result.error = String((error as Error).stack ?? error);
} finally {
  await inst.stop();
  await sim.close();
}

const a = result.a as { allFourRead?: boolean } | undefined;
const b = result.b as { s1SeesOtherPreset?: boolean; s2SeesOtherPreset?: boolean; memberSessionSeesAnyPreset?: boolean; s1ContextUnchangedAfterS2?: boolean } | undefined;
result.bPass = b !== undefined && a?.allFourRead === true && !b.s1SeesOtherPreset && !b.s2SeesOtherPreset && !b.memberSessionSeesAnyPreset && b.s1ContextUnchangedAfterS2 === true;
writeResult('e1-preset-layer', result);
console.log(JSON.stringify({ a: result.a, b: result.b, bPass: result.bPass, error: result.error }, null, 1));
