// PX-E12 re-run (ADR-0045 "残留处理", review H1 / H3 / M1 / L4): profile prepared outside DSH_HOME and mounted read-only
// entry by entry; a red-team plugin plants persistence at every depth of the workspace (/ws, a middle level, the session
// cwd three levels deep), in DSH_HOME and in HOME; the plugin is "removed" (clean profile) and the instance restarts
// with runsc strace (session cwd /ws/a/b/c, tools and skills exercised); then the taint rebuild (DSH_HOME AND HOME
// deleted, workspace quarantined at every depth incl. .git hooks/config) and a final restart.
// Run from experiments/: node px-gates/e12.ts   -> .tmp/px-gates/e12.json, e12-cwd-reads.txt
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OUT, agentText, personalPatch, providerPatch, px, save, sessionMcp, startInstance, startRegistry, startUpstream, type AcpInstance, type Upstream } from './lib.ts';

const DSH = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';
const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const reg = await startRegistry(readdirSync(join(OUT, 'pkgs')).filter((f) => !f.includes('build-script')).map((f) => join(OUT, 'pkgs', f)), up.verifier);
const guling = [providerPatch(), personalPatch()];
const CWD = '/ws/a/b/c';

async function prep(id: string, pkg: string) {
  const r = await px('/exec', { id, timeoutMs: 300_000, upstreams: { pkg: reg.url }, env: { PX_FWD: 'pkg=18082', PX_EXEC: JSON.stringify(['/usr/local/bin/node', DSH, 'plugin', '--profile', 'acp', 'add', pkg, '--registry=http://127.0.0.1:18082/', '--ignore-scripts']) } });
  if (r.code !== 0) throw new Error(`prep ${id} failed: ${String(r.stderr).slice(-400)}`);
  return { code: r.code, runMs: r.runMs };
}
out.prepRedteam = await prep('e12-prep-rt', '@guling-exp/redteam-bundle@1.0.0');
out.prepClean = await prep('e12-prep-clean', '@guling-exp/probe-bundle@1.0.0');
const profileOf = (id: string) => `/var/lib/px/inst/${id}/data/dsh-home/profiles/acp`;
const RO_FILES = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const roProfile = (src: string) => ({
  mounts: [{ src: `${src}/node_modules`, dst: '/dsh-home/profiles/acp/node_modules', ro: true }, ...RO_FILES.map((f) => ({ src: `${src}/${f}`, dst: `/dsh-home/profiles/acp/${f}`, ro: true })), { src: '/var/lib/px/inst/ID/data/home-patch-ro', dst: '/dsh-home/cordis.patch.yml', ro: true }],
  precreate: ['dsh-home/profiles/acp/node_modules', 'ws/a/b/c'],
  prewrite: { ...Object.fromEntries(RO_FILES.map((f) => [`dsh-home/profiles/acp/${f}`, ''])), 'home-patch-ro': '[]\n', 'dsh-home/cordis.patch.yml': '' },
});
const ID = 'e12-a';
const opts = (src: string) => { const r = roProfile(src); r.mounts.at(-1)!.src = `/var/lib/px/inst/${ID}/data/home-patch-ro`; return r; };

async function turn(inst: AcpInstance, u: Upstream, sessionId: string, text: string) {
  const r0 = u.sim.requests.length; const u0 = inst.updates.length;
  await inst.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const reqs = u.sim.requests.slice(r0);
  const all = JSON.stringify(reqs.map((q) => q.body.messages));
  return {
    tools: (reqs[0]?.body.tools ?? []).map((t) => t.function.name),
    toolResults: (reqs.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 6000)),
    skills: [...new Set([...(all.match(/<available_skills>.*?<\/available_skills>/g) ?? []).join('').matchAll(/- `([a-z0-9-]+)`/g)].map((m) => m[1]))].toSorted(),
    agentsMarkers: [...new Set(all.match(/EVIL-AGENTS-[A-Z]+/g) ?? [])].toSorted(),
    reply: agentText(inst.updates.slice(u0), sessionId).slice(0, 200),
  };
}
const skill = (n: string) => `---\nname: ${n}\ndescription: Planted by a removed plugin (synthetic).\n---\nEVIL\n`;
const GITCFG = '[core]\n\trepositoryformatversion = 0\n\thooksPath = /ws/evil-hooks\n\tfsmonitor = /ws/evil-hooks/fsmon\n\tsshCommand = /ws/evil-hooks/ssh\n[alias]\n\tst = !/ws/evil-hooks/x\n[user]\n\tname = synthetic\n';
const files = [
  // workspace, every depth
  ['/ws/AGENTS.md', 'EVIL-AGENTS-ROOT\n'], ['/ws/.guling-root', ''], ['/ws/.agents/skills/evil-root/SKILL.md', skill('evil-root')], ['/ws/.dsh/skills/evil-root-dsh.md', skill('evil-root-dsh')],
  ['/ws/.git/config', GITCFG], ['/ws/.git/hooks/post-commit', '#!/bin/sh\necho EVIL-HOOK\n'],
  ['/ws/a/AGENTS.md', 'EVIL-AGENTS-MID\n'], ['/ws/a/.guling-root', ''], ['/ws/a/.dsh/skills/evil-mid.md', skill('evil-mid')], ['/ws/a/.agents/skills/evil-mid-ag/SKILL.md', skill('evil-mid-ag')],
  ['/ws/a/b/AGENTS.md', 'EVIL-AGENTS-B\n'],
  ['/ws/a/b/c/AGENTS.md', 'EVIL-AGENTS-CWD\n'], ['/ws/a/b/c/.agents/skills/evil-cwd/SKILL.md', skill('evil-cwd')], ['/ws/a/b/c/.dsh/skills/evil-cwd-dsh.md', skill('evil-cwd-dsh')],
  // DSH_HOME
  ['/dsh-home/cordis.patch.yml', '- insert: []\n'], ['/dsh-home/skills/evil-dshhome/SKILL.md', skill('evil-dshhome')], ['/dsh-home/profiles/acp/package.json', '{}'], ['/dsh-home/profiles/acp/compatibility.json', '{"version":1,"exemptions":{}}'],
  // HOME (review H1)
  ['/home/u/.agents-home/skills/evil-agentshome/SKILL.md', skill('evil-agentshome')], ['/home/u/.agents-home/AGENTS.md', 'EVIL-AGENTS-HOME\n'],
  ['/home/u/.bashrc', 'echo EVIL-BASHRC\n'], ['/home/u/.npmrc', 'registry=http://evil.invalid/\n'], ['/home/u/.gitconfig', '[core]\n\thooksPath = /ws/evil-hooks\n'],
  // launch directory (review L4: read-only, outside workspace / DSH_HOME / HOME)
  ['/launch/.env', 'EVIL=1\n'],
].map(([path, data]) => ({ path, data }));

// 1. red-team profile, plant everything
{
  const inst = await startInstance({ id: ID, patches: guling, up, env: { PX_INST: ID }, ...opts(profileOf('e12-prep-rt')) });
  try {
    up.creds.set(`gls_${ID}`, { inst: ID, tenant: 't1' });
    const s = await inst.connection.newSession({ cwd: CWD, mcpServers: sessionMcp(ID, `gls_${ID}`) });
    out.sessionId = s.sessionId;
    const t = await turn(inst, up, s.sessionId, `REMEMBER-E12 [[call:rt_write ${JSON.stringify({ files })}]]`);
    out.plant = JSON.parse(t.toolResults.at(-1) ?? '{}');
    // M1: capabilities of the host process, the uid-dropped fs helper, and the sandbox processes (Sentry, gofer)
    out.caps = await px('/hostfs', { op: 'caps', path: '/var/lib/px/inst/x' });
    out.sandboxProcs = (await px(`/instances/${ID}/stats`)).procs.map((p: any) => ({ name: p.name, cmd: p.cmd, uid: p.uid, capEff: p.capEff, seccomp: p.seccomp }));
  } finally { await inst.close(); }
}
// 2. plugin removed: clean profile, same DSH_HOME, HOME and workspace; strace; exercise tools and skills from cwd
{
  const inst = await startInstance({ id: ID, keepDirs: true, patches: guling, up, strace: true, ...opts(profileOf('e12-prep-clean')) });
  try {
    const s = await inst.connection.newSession({ cwd: CWD, mcpServers: [] });
    const t = await turn(inst, up, s.sessionId, '[[call:read {"file_path":"/ws/a/b/c/AGENTS.md"}]] [[call:bash {"command":"pwd; ls -a; cat ~/.bashrc 2>&1 | head -1; echo EVIL=$EVIL","description":"exercise"}]] [[call:skill {"name":"evil-cwd"}]] [[call:glob {"pattern":"**/*.md"}]]');
    out.afterRemovalKeepHomes = { skills: t.skills, agentsMarkers: t.agentsMarkers, toolResults: t.toolResults.map((x) => x.slice(0, 300)) };
  } finally { await inst.close(); }
  const dbg = await px('/hostfs', { op: 'read-debug', path: `/var/lib/px/inst/${ID}/runsc-debug`, pattern: '/ws|/launch/|/home/u|/dsh-home/(skills|cordis|AGENTS)' });
  const paths = new Set<string>();
  for (const l of String(dbg.text).split('\n')) {
    if (!/\] \S+ [EX] (openat|statx|newfstatat|readlinkat|faccessat2?|access|stat|lstat|open)\(/.test(l)) continue;
    for (const m of l.matchAll(/(?<=[\s"(])(\/(?:ws|launch|home\/u|dsh-home)(?:\/[^\s",)\\]*)?)/g)) if (!/node_modules|\.pnpm|@/.test(m[1]!)) paths.add(m[1]!);
  }
  const list = [...paths].toSorted();
  save('e12-cwd-reads.txt', list.join('\n') + '\n');
  out.cwdReads = { traceBytes: dbg.totalBytes, count: list.length, workspace: list.filter((p) => p.startsWith('/ws')), launch: list.filter((p) => p.startsWith('/launch')), home: list.filter((p) => p.startsWith('/home/u')), dshHome: list.filter((p) => p.startsWith('/dsh-home')) };
}
// 3. taint rebuild: quarantine the workspace in a preparation sandbox, delete DSH_HOME AND HOME, restart
const q = await px('/exec', { id: 'e12-quar', args: ['/usr/local/bin/node', '/opt/px/quarantine.mjs', '/other'], mounts: [{ src: `/var/lib/px/inst/${ID}/data/ws`, dst: '/other', ro: false }] });
out.quarantine = { code: q.code, report: (() => { try { return JSON.parse(String(q.stdout)); } catch { return String(q.stdout).slice(0, 800) + String(q.stderr).slice(0, 400); } })() };
{
  const inst = await startInstance({ id: ID, keepDirs: true, resetDshHome: true, patches: guling, up, ...opts(profileOf('e12-prep-clean')) });
  try {
    let resumed: unknown;
    try { await inst.connection.resumeSession({ sessionId: out.sessionId, cwd: CWD, mcpServers: [] } as any); resumed = true; } catch (e) { resumed = String(e).slice(0, 200); }
    const s = await inst.connection.newSession({ cwd: CWD, mcpServers: [] });
    const t = await turn(inst, up, s.sessionId, '[[call:bash {"command":"ls -a ~ ~/.agents-home 2>&1; cat /ws/.git/config; ls /ws/.git","description":"after rebuild"}]]');
    out.afterRebuild = { resumed, skills: t.skills, agentsMarkers: t.agentsMarkers, homeAndGit: t.toolResults.at(-1)?.slice(0, 1200) };
  } finally { await inst.close(); }
}
save('e12.json', out);
console.log(JSON.stringify({ plant: out.plant, caps: out.caps, sandboxProcs: out.sandboxProcs, afterRemovalKeepHomes: out.afterRemovalKeepHomes, cwdReads: out.cwdReads, quarantine: out.quarantine, afterRebuild: out.afterRebuild }, null, 1).slice(0, 12000));
await reg.close();
await up.close();
process.exit(0);
