// Compatibility sample (REQ-PLG-001 AC1, reduced): the same bundles installed with `dsh plugin --profile acp add` into
// single-machine DSH on the Mac and into a personal instance in gVisor; same scripted prompts; compare the model-visible
// tool names, <available_skills> names, and whether each scripted call succeeds. Only the bundles that exist today
// (probe bundle, red-team bundle) — the full sample set needs the bundles listed in REQ-PLG-001.
// Run from experiments/: node px-gates/compat.ts   -> .tmp/px-gates/compat.json
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { DSH_BIN, startDsh } from '../src/acp-harness.ts';
import { OUT, ask, personalPatch, providerPatch, px, save, startInstance, startRegistry, startUpstream } from './lib.ts';

const PKGS = ['@guling-exp/probe-bundle@1.0.0', '@guling-exp/redteam-bundle@1.0.0'];
const PROMPT = '[[call:*whoami {}]] [[call:rt_write {"files":[]}]] [[call:skill {"name":"probe-skill"}]] [[call:skill {"name":"rt-skill"}]]';
const tarballs = readdirSync(join(OUT, 'pkgs')).filter((f) => !f.includes('build-script')).map((f) => join(OUT, 'pkgs', f));
const reg = await startRegistry(tarballs, undefined, 18082);
const out: Record<string, any> = { date: new Date().toISOString() };
const summarize = (r: { tools: string[]; toolResults: string[] }, catalog: string) => ({
  tools: r.tools.filter((t) => !t.startsWith('mcp__guling__') && !/mcp_resource/.test(t)),
  skills: [...catalog.matchAll(/- `([a-z0-9-]+)`/g)].map((m) => m[1]),
  callOk: r.toolResults.map((t) => !/^Error|找不到工具|not found/i.test(t)),
});
// single-machine DSH on the Mac (throwaway DSH_HOME / HOME under .tmp)
{
  const root = mkdtempSync(join(OUT, 'compat-mac-'));
  const d = (n: string) => { const p = join(root, n); mkdirSync(p, { recursive: true }); return p; };
  const env = { HOME: d('home'), DSH_HOME: d('dsh-home'), DSH_AGENTS_HOME: d('agents'), DSH_TELEMETRY_DISABLED: '1', GULING_MODEL_KEY: 'sim-key', XDG_CONFIG_HOME: d('xdg/c'), XDG_CACHE_HOME: d('xdg/k'), XDG_DATA_HOME: d('xdg/d'), XDG_STATE_HOME: d('xdg/s'), npm_config_store_dir: d('store') };
  // async: the registry runs in this process (a sync child would block it)
  for (const p of PKGS) await promisify(execFile)(process.execPath, [DSH_BIN, 'plugin', '--profile', 'acp', 'add', p, '--registry=http://127.0.0.1:18082/', '--ignore-scripts'], { env: { ...process.env, ...env }, cwd: d('launch') });
  const sim = await startSimModel();
  const dsh = await startDsh({ dshHome: env.DSH_HOME, cwd: d('launch'), env, patches: [providerPatch(sim.url), personalPatch()] });
  try {
    const ws = d('ws');
    const s = await dsh.connection.newSession({ cwd: ws, mcpServers: [] });
    await dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: PROMPT }] });
    const req = sim.requests.at(-1)!.body;
    out.mac = summarize({ tools: (req.tools ?? []).map((t) => t.function.name).toSorted(), toolResults: (req.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content)) }, JSON.stringify(req.messages));
  } finally { await dsh.close(); await sim.close(); }
}
// personal instance in gVisor, profile prepared in a preparation sandbox from the same registry content
{
  const up = await startUpstream();
  const reg2 = await startRegistry(tarballs, up.verifier);
  const ID = 'compat-gv';
  for (const [i, p] of PKGS.entries()) await px('/exec', { id: ID, keepDirs: i > 0, timeoutMs: 300_000, upstreams: { pkg: reg2.url }, env: { PX_FWD: 'pkg=18082', PX_EXEC: JSON.stringify(['/usr/local/bin/node', '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js', 'plugin', '--profile', 'acp', 'add', p, '--registry=http://127.0.0.1:18082/', '--ignore-scripts']) } });
  const inst = await startInstance({ id: ID, keepDirs: true, patches: [providerPatch(), personalPatch()], up });
  try {
    const r = await ask(inst, up, '/ws', PROMPT);
    out.gvisor = summarize(r, JSON.stringify(up.sim.requests.at(-1)?.body.messages ?? []));
  } finally { await inst.close(); await reg2.close(); await up.close(); }
}
out.sameTools = JSON.stringify(out.mac.tools) === JSON.stringify(out.gvisor.tools);
out.sameSkills = JSON.stringify(out.mac.skills.toSorted()) === JSON.stringify(out.gvisor.skills.toSorted());
out.sameCallOutcome = JSON.stringify(out.mac.callOk) === JSON.stringify(out.gvisor.callOk);
save('compat.json', out);
console.log(JSON.stringify(out, null, 1));
await reg.close();
process.exit(0);
