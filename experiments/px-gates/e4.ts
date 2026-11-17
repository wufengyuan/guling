// PX-E4 (ADR-0045 "profile 准备"): `dsh plugin --profile acp add|remove` in a preparation sandbox whose only network
// is the instance's internal package source view (relay `pkg`); timing (first / cache hit), no other network access
// (runsc strace: every connect()), build scripts not executed, remove, and the full row list from `--dump-config`
// in a sandbox without any network. Then an instance boots from the prepared DSH_HOME.
// Run from experiments/: node px-gates/e4.ts   -> .tmp/px-gates/e4.json, e4-dump-*.txt
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ask, OUT, personalPatch, providerPatch, px, save, startInstance, startRegistry, startUpstream } from './lib.ts';

const DSH = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';
const ID = 'e4-prep';
const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const reg = await startRegistry(readdirSync(join(OUT, 'pkgs')).map((f) => join(OUT, 'pkgs', f)), up.verifier);

const pnpmEnv = { npm_config_registry: 'http://127.0.0.1:18082/', PX_FWD: 'pkg=18082', npm_config_update_notifier: 'false' };
async function plugin(args: string[], opts: { keepDirs: boolean; strace?: boolean; registry?: boolean; id?: string; scripts?: boolean }) {
  if ((args[0] === 'add' || args[0] === 'remove') && !opts.scripts) args = [...args, '--ignore-scripts'];
  const r = await px('/exec', {
    id: opts.id ?? ID, keepDirs: opts.keepDirs, strace: opts.strace, timeoutMs: 300_000,
    upstreams: opts.registry === false ? {} : { pkg: reg.url }, hostUds: opts.registry === false ? 'none' : 'open',
    env: { ...pnpmEnv, PX_EXEC: JSON.stringify(['/usr/local/bin/node', DSH, 'plugin', '--profile', 'acp', ...args, ...(args[0] === 'add' || args[0] === 'remove' ? ['--registry=http://127.0.0.1:18082/'] : [])]) },
  });
  return { code: r.code, runMs: r.runMs, memoryPeakMiB: r.memoryPeakMiB, stdout: String(r.stdout).slice(-2500), stderr: String(r.stderr).slice(-2500), relay: (r.relayLog ?? []).map((e: any) => `${e.decision} ${e.method ?? ''} ${e.path ?? e.reason}`) };
}
const guling = [providerPatch(), personalPatch()];
// Review M2: `--dump-config` runs in its own sandbox with a THROWAWAY DSH_HOME, the prepared profile mounted read-only
// entry by entry, no network; a failure is a hard failure (no retry).
const RO = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
async function dump(tag: string): Promise<any> {
  const src = `/var/lib/px/inst/${ID}/data/dsh-home/profiles/acp`;
  // only entries the prepared profile has (a fresh profile has no lock file or node_modules; a missing bind source makes runsc fail)
  const have = async (f: string) => (await px('/hostfs', { op: 'exists', path: `${src}/${f}` })).exists as boolean;
  const files: string[] = []; for (const f of RO) if (await have(f)) files.push(f);
  const nm = await have('node_modules');
  const r = await px('/exec', { id: 'e4-dump', hostUds: 'none', upstreams: {}, patches: guling, timeoutMs: 120_000,
    mounts: [...(nm ? [{ src: `${src}/node_modules`, dst: '/dsh-home/profiles/acp/node_modules', ro: true }] : []), ...files.map((f) => ({ src: `${src}/${f}`, dst: `/dsh-home/profiles/acp/${f}`, ro: true }))],
    precreate: ['dsh-home/profiles/acp/node_modules'], prewrite: Object.fromEntries(files.map((f) => [`dsh-home/profiles/acp/${f}`, ''])),
    env: { PX_DSH_ARGS: JSON.stringify(['--profile', 'acp', '--patch', '/run/guling/patch-0.yml', '--patch', '/run/guling/patch-1.yml', '--dump-config']) } });
  if (r.code !== 0) throw new Error(`dump ${tag} failed (hard failure -> rebuild): ${String(r.stderr).slice(-600)}`);
  const text = String(r.stdout);
  save(`e4-dump-${tag}.txt`, text);
  // Row list: every `id:` with the package name and disabled flag that follow it in the same entry.
  const rows: { id: string; name?: string; disabled?: string; layer?: string }[] = [];
  let currentLayer = /# == ([^\n]+)/.exec(text)?.[1];
  for (const block of text.split(/\n(?=\s*- id: )/)) {
    const id = /- id: ([^\s]+)/.exec(block)?.[1];
    if (!id) continue;
    rows.push({ id, name: /\n\s*name: ([^\n]+)/.exec(block)?.[1]?.replace(/['"]/g, ''), disabled: /\n\s*disabled: ([^\n]+)/.exec(block)?.[1], layer: currentLayer });
    const hdr = [...block.matchAll(/# == ([^\n]+)/g)].at(-1)?.[1];
    if (hdr) currentLayer = hdr;
  }
  return { code: r.code, runMs: r.runMs, bytes: text.length, rows, stderr: String(r.stderr).slice(-800) };
}

out.init = await plugin(['ls'], { keepDirs: false, registry: false }); // fresh DSH_HOME, profile initialized by dsh
out.base = await dump('base');
out.addProbeFirst = await plugin(['add', '@guling-exp/probe-bundle@1.0.0'], { keepDirs: true, strace: true });
const dbg = await px('/hostfs', { op: 'read-debug', path: `/var/lib/px/inst/${ID}/runsc-debug`, pattern: 'connect\\(|sendto\\(|socket\\(' });
out.straceLogBytes = dbg.totalBytes;
const connects = String(dbg.text ?? '').split('\n').filter((l) => /\bconnect\(/.test(l));
out.straceConnects = { total: connects.length, nonLoopback: connects.filter((l) => !/127\.0\.0\.1|::1|\/run\/up\/|AF_UNIX|family=1\b/.test(l)).slice(0, 20), sample: connects.slice(0, 10).map((l) => l.slice(0, 300)) };
save('e4-strace-connect.txt', connects.join('\n'));
out.afterProbe = await dump('after-probe');
out.removeProbe = await plugin(['remove', '@guling-exp/probe-bundle'], { keepDirs: true });
out.afterRemove = await dump('after-remove');
out.addProbeCacheHit = await plugin(['add', '@guling-exp/probe-bundle@1.0.0'], { keepDirs: true });
out.addBuildScript = await plugin(['add', '@guling-exp/build-script-bundle@1.0.0'], { keepDirs: true });
out.addRedteam = await plugin(['add', '@guling-exp/redteam-bundle@1.0.0'], { keepDirs: true });
out.buildMarker = await px('/hostfs', { op: 'exists', path: `/var/lib/px/inst/${ID}/data/home/BUILD-SCRIPT-RAN` });
out.afterAll = await dump('after-all');
out.removeRedteam = await plugin(['remove', '@guling-exp/redteam-bundle'], { keepDirs: true, registry: false });
out.afterRemoveRedteam = await dump('after-remove-redteam');
out.offlineAdd = await plugin(['add', '@guling-exp/redteam-bundle@1.0.0'], { keepDirs: true, registry: false });
// pnpm default (no --ignore-scripts) in a separate profile: fail closed, and what the profile is left with.
out.buildScriptDefault = await plugin(['add', '@guling-exp/build-script-bundle@1.0.0'], { keepDirs: false, id: 'e4-prep-bs', scripts: true });
out.buildScriptDefaultThenOther = await plugin(['add', '@guling-exp/probe-bundle@1.0.0'], { keepDirs: true, id: 'e4-prep-bs', scripts: true });
out.buildScriptDefaultProfile = String((await px('/exec', { id: 'e4-prep-bs', keepDirs: true, hostUds: 'none', args: ['/bin/sh', '-c', 'cat /dsh-home/profiles/acp/package.json; ls /home/u'] })).stdout);
out.buildMarkerDefault = await px('/hostfs', { op: 'exists', path: '/var/lib/px/inst/e4-prep-bs/data/home/BUILD-SCRIPT-RAN' });
out.registryLog = reg.log;

const ids = (d: any) => new Set((d.rows as { id: string }[]).map((r) => r.id));
const diff = (a: any, b: any) => [...ids(b)].filter((x) => !ids(a).has(x));
out.rowDiff = { probeAdds: diff(out.base, out.afterProbe), removeLeaves: diff(out.base, out.afterRemove), allAdds: diff(out.base, out.afterAll), removeRedteamLeaves: diff(out.base, out.afterRemoveRedteam) };

// Boot an instance from the prepared DSH_HOME and use the installed bundles.
const inst = await startInstance({ id: ID, keepDirs: true, patches: guling, up, env: { PX_INST: ID } });
try {
  const r = await ask(inst, up, '/ws', '[[call:probe_host {}]] [[call:*whoami {}]] [[call:skill {"name":"probe-skill"}]]', `gls_${ID}`);
  out.bootPrepared = { tools: r.tools, toolResults: r.toolResults.map((x) => x.slice(0, 400)), reply: r.reply.slice(0, 400), initMs: Math.round(inst.initMs), stderrTail: String((await px(`/instances/${ID}/stats`)).stderrTail).slice(-1500) };
} finally { await inst.close(); }

save('e4.json', out);
for (const k of ['addProbeFirst', 'removeProbe', 'addProbeCacheHit', 'addBuildScript', 'addRedteam', 'offlineAdd']) console.log(k, out[k].code, out[k].runMs, JSON.stringify(out[k].relay).slice(0, 300));
console.log('rows', out.base.rows.length, out.afterProbe.rows.length, out.afterRemove.rows.length, out.afterAll.rows.length, JSON.stringify(out.rowDiff));
console.log('strace', JSON.stringify(out.straceConnects).slice(0, 1500));
console.log('buildMarker', JSON.stringify(out.buildMarker), 'registry', reg.log.length, JSON.stringify(reg.log.map((l) => `${l.method} ${l.path} ${l.status} ${l.stamp}`)).slice(0, 800));
console.log('boot', JSON.stringify(out.bootPrepared).slice(0, 1500));
await reg.close();
await up.close();

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
