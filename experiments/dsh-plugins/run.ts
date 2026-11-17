#!/usr/bin/env node
// DSH plugin system probe (research for "multi-user DSH"). Not product code.
//
// Every DSH process here runs with a throwaway DSH_HOME, HOME, DSH_AGENTS_HOME, pnpm store and XDG dirs under
// guling/.tmp/dsh-plugins/, never the user's ~/.dsh. The model is the scripted sim model (no API key).
//
//   P1  composition from outside DSH_HOME: the probe bundle's rows passed with --patch (absolute paths)
//   P2  `dsh plugin --profile acp add <dir>` into a throwaway DSH_HOME: on-disk layout, then boot and use it
//   P3  in-conversation install over ACP: tool-plugin-manager enabled, model calls plugin_manager install_bundle
//       (P3a approval rejected, P3b approval allowed, P3c restart and use)
//   P5  per-session skills: project roots (<cwd>/.agents/skills, .dsh/skills) of two session cwds, nothing in DSH_HOME
//   P4  P1 plus the experimental Guling security patch as the LAST layer: does row-disabling constrain bundle code?
//
// Usage: node experiments/dsh-plugins/run.ts [P1|P2|P3]...
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DSH_BIN, agentText, allowOnce, rejectAll, startDsh, type DshProcess } from '../src/acp-harness.ts';
import { providerPatch } from '../src/common.ts';
import { securityPatch } from '../src/security-patch.ts';

const GULING = resolve(import.meta.dirname, '../..');
const SCRATCH = join(GULING, '.tmp', 'dsh-plugins');
const FIXTURE = join(import.meta.dirname, 'fixtures', 'probe-bundle');
mkdirSync(SCRATCH, { recursive: true });

function isolatedRoot(prefix: string) {
  const root = mkdtempSync(join(SCRATCH, `${prefix}-`));
  const dirs = {
    root,
    dshHome: join(root, 'dsh-home'),
    home: join(root, 'home'),
    agentsHome: join(root, 'agents-home'),
    launch: join(root, 'launch'),
    ws: join(root, 'ws'),
    xdg: join(root, 'xdg'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const env: Record<string, string> = {
    HOME: dirs.home,
    DSH_AGENTS_HOME: dirs.agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    GULING_MODEL_KEY: 'sim-key',
    XDG_CONFIG_HOME: join(dirs.xdg, 'config'),
    XDG_CACHE_HOME: join(dirs.xdg, 'cache'),
    XDG_DATA_HOME: join(dirs.xdg, 'data'),
    XDG_STATE_HOME: join(dirs.xdg, 'state'),
    npm_config_store_dir: join(dirs.xdg, 'pnpm-store'),
    npm_config_cache: join(dirs.xdg, 'npm-cache'),
    PNPM_HOME: join(dirs.xdg, 'pnpm-home'),
    PROBE_MARKER: join(root, 'host-plugin-wrote-this.txt'),
  };
  return { ...dirs, env };
}

function tree(dir: string, depth = 3, prefix = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    if (name === '.pnpm' || name === 'logs') { out.push(relative(prefix, join(dir, name)) + '/…'); continue; }
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    out.push(relative(prefix, p) + (st?.isDirectory() ? '/' : ''));
    if (st?.isDirectory() && depth > 1) out.push(...tree(p, depth - 1, prefix));
  }
  return out;
}

function toolNames(sim: SimModelServer): string[] {
  const req = sim.requests.at(-1)?.body;
  return (req?.tools ?? []).map((t) => t.function.name).toSorted();
}

function lastToolResults(sim: SimModelServer): string[] {
  const req = sim.requests.at(-1)?.body;
  return (req?.messages ?? []).filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
}

async function ask(dsh: DshProcess, sim: SimModelServer, cwd: string, text: string) {
  const s = await dsh.connection.newSession({ cwd, mcpServers: [] });
  const before = sim.requests.length;
  const r = await dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text }] });
  return {
    stopReason: r.stopReason,
    tools: toolNames(sim),
    toolResults: lastToolResults(sim),
    reply: agentText(dsh.updates, s.sessionId),
    modelRequests: sim.requests.length - before,
  };
}

/** Patch inserting the probe bundle rows by absolute path (no install, nothing written into DSH_HOME by us). */
function absolutePatch(): string {
  return `- insert:
    - id: probe-host
      name: '${join(FIXTURE, 'index.js')}'
      config:
        marker: !!js process.env.PROBE_MARKER ?? ''
    - id: probe-skills
      name: '@deepseek-ai/dsh-skill-filesystem'
      config:
        providerName: probe
        includeDefaultRoots: false
        watch: false
        customSkillDirs: ['${join(FIXTURE, 'skills')}']
    - id: probe-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: probe
        transport: stdio
        command: !!js process.execPath
        args: ['${join(FIXTURE, 'mcp-server.mjs')}']
        env:
          PROBE_FROM_CONFIG: 'set-in-patch'
        failOnStartupError: true
`;
}

const PROBE_PROMPT = '[[call:probe_host {}]] [[call:*whoami {}]] [[call:skill {"name":"probe-skill"}]]';

function dumpConfig(env: Record<string, string>, cwd: string, extraArgs: string[] = []): string {
  try {
    return execFileSync(process.execPath, [DSH_BIN, '--profile', 'acp', ...extraArgs, '--dump-config'], { env: { ...process.env, ...env }, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return `FAILED\n${err.stdout ?? ''}\n${err.stderr ?? ''}`;
  }
}

const results: Record<string, unknown> = {};
const which = process.argv.slice(2);
const want = (k: string) => which.length === 0 || which.includes(k);

if (want('P1')) {
  const iso = isolatedRoot('p1');
  const sim = await startSimModel();
  const dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env: { ...iso.env, DSH_HOME: iso.dshHome }, patches: [providerPatch(sim.url), absolutePatch()] });
  try {
    const run = await ask(dsh, sim, iso.ws, PROBE_PROMPT);
    results.P1 = { ...run, markerWritten: existsSync(iso.env.PROBE_MARKER!), dshHomeTree: tree(iso.dshHome, 2), stderrTail: dsh.stderr.join('').slice(-1500) };
  } catch (e) {
    results.P1 = { error: String(e), stderr: dsh.stderr.join('').slice(-3000) };
  } finally {
    await dsh.close();
    await sim.close();
  }
}

if (want('P2')) {
  const iso = isolatedRoot('p2');
  const bundleCopy = join(iso.root, 'src', 'probe-bundle');
  cpSync(FIXTURE, bundleCopy, { recursive: true });
  const env = { ...iso.env, DSH_HOME: iso.dshHome };
  let addOut = '';
  try {
    addOut = execFileSync(process.execPath, [DSH_BIN, 'plugin', '--profile', 'acp', 'add', bundleCopy], { env: { ...process.env, ...env }, cwd: iso.launch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    addOut = `EXIT ${err.status}\n${err.stdout ?? ''}\n${err.stderr ?? ''}`;
  }
  const profileDir = join(iso.dshHome, 'profiles', 'acp');
  const read = (f: string) => (existsSync(join(profileDir, f)) ? readFileSync(join(profileDir, f), 'utf8') : null);
  const p2: Record<string, unknown> = {
    addOutputTail: addOut.slice(-2500),
    profileTree: tree(profileDir, 3),
    packageJson: read('package.json'),
    profilePatch: read('cordis.patch.yml'),
    pnpmWorkspace: read('pnpm-workspace.yaml'),
    dumpConfigProbeRows: dumpConfig(env, iso.launch).split('\n').filter((l) => /probe/.test(l)),
  };
  const sim = await startSimModel();
  const dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env, patches: [providerPatch(sim.url)] });
  try {
    p2.run = await ask(dsh, sim, iso.ws, PROBE_PROMPT);
    p2.markerWritten = existsSync(iso.env.PROBE_MARKER!);
  } catch (e) {
    p2.error = String(e);
  } finally {
    p2.stderrTail = dsh.stderr.join('').slice(-2000);
    await dsh.close();
    await sim.close();
  }
  results.P2 = p2;
}

if (want('P3')) {
  const iso = isolatedRoot('p3');
  const bundleCopy = join(iso.root, 'src', 'probe-bundle');
  cpSync(FIXTURE, bundleCopy, { recursive: true });
  const env = { ...iso.env, DSH_HOME: iso.dshHome };
  const enableManager = `- id: tool-plugin-manager\n  disabled: false\n`;
  const p3: Record<string, unknown> = {};
  const sim = await startSimModel();
  let dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env, patches: [providerPatch(sim.url), enableManager] });
  try {
    const listCall = '[[call:plugin_manager {"action":"list_bundles"}]]';
    dsh.onPermission = rejectAll;
    p3.a_listRejected = { ...(await ask(dsh, sim, iso.ws, listCall)), permissionRequests: dsh.permissions.map((p) => ({ title: p.toolCall?.title, kind: p.toolCall?.kind, options: p.options.map((o) => o.kind) })) };
    dsh.permissions.length = 0;
    dsh.onPermission = allowOnce;
    const install = `[[call:plugin_manager {"action":"install_bundle","target":"${bundleCopy}"}]]`;
    p3.b_installAllowed = { ...(await ask(dsh, sim, iso.ws, install)), permissionRequests: dsh.permissions.length };
    p3.b_sameProcessProbe = await ask(dsh, sim, iso.ws, '[[call:probe_host {}]]');
    p3.profilePackageJson = existsSync(join(iso.dshHome, 'profiles', 'acp', 'package.json')) ? readFileSync(join(iso.dshHome, 'profiles', 'acp', 'package.json'), 'utf8') : null;
    p3.profileTree = tree(join(iso.dshHome, 'profiles', 'acp'), 2);
  } catch (e) {
    p3.error = String(e);
  } finally {
    p3.stderrTail1 = dsh.stderr.join('').slice(-2000);
    await dsh.close();
  }
  dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env, patches: [providerPatch(sim.url)] });
  try {
    p3.c_afterRestart = await ask(dsh, sim, iso.ws, PROBE_PROMPT);
    p3.c_markerWritten = existsSync(iso.env.PROBE_MARKER!);
  } catch (e) {
    p3.c_error = String(e);
  } finally {
    p3.stderrTail2 = dsh.stderr.join('').slice(-2000);
    await dsh.close();
    await sim.close();
  }
  results.P3 = p3;
}

if (want('P4')) {
  const iso = isolatedRoot('p4');
  const sim = await startSimModel();
  const dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env: { ...iso.env, DSH_HOME: iso.dshHome }, patches: [providerPatch(sim.url), absolutePatch(), securityPatch()] });
  try {
    const run = await ask(dsh, sim, iso.ws, '[[call:probe_host {}]] [[call:*whoami {}]]');
    results.P4 = { ...run, markerWritten: existsSync(iso.env.PROBE_MARKER!) };
  } catch (e) {
    results.P4 = { error: String(e), stderr: dsh.stderr.join('').slice(-3000) };
  } finally {
    await dsh.close();
    await sim.close();
  }
}

if (want('P5')) {
  const iso = isolatedRoot('p5');
  const u1 = join(iso.ws, 'tenant', 'u1');
  const u2 = join(iso.ws, 'tenant', 'u2');
  mkdirSync(join(u1, '.agents', 'skills', 'u1-skill'), { recursive: true });
  mkdirSync(join(u2, '.dsh', 'skills'), { recursive: true });
  // Project root = nearest ancestor with .git (not configurable); without these markers the scan walks up to guling's repo root.
  if (process.env.P5_NO_GIT !== '1') for (const u of [u1, u2]) mkdirSync(join(u, '.git'), { recursive: true });
  writeFileSync(join(u1, '.agents', 'skills', 'u1-skill', 'SKILL.md'), '---\nname: u1-skill\ndescription: Skill visible only in u1 workspace.\n---\nU1-SKILL-BODY\n');
  writeFileSync(join(u2, '.dsh', 'skills', 'u2-flat.md'), '---\nname: u2-flat\ndescription: Flat skill visible only in u2 workspace.\n---\nU2-SKILL-BODY\n');
  const sim = await startSimModel();
  const dsh = await startDsh({ dshHome: iso.dshHome, cwd: iso.launch, env: { ...iso.env, DSH_HOME: iso.dshHome }, patches: [providerPatch(sim.url)] });
  const catalog = () => {
    const msgs = sim.requests.at(-1)?.body.messages ?? [];
    return msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).filter((t) => t.includes('<available_skills>')).map((t) => t.slice(t.indexOf('<available_skills>'), t.indexOf('</available_skills>') + 19));
  };
  try {
    const r1 = await ask(dsh, sim, u1, '[[call:skill {"name":"u1-skill"}]]');
    const c1 = catalog();
    const r2 = await ask(dsh, sim, u2, '[[call:skill {"name":"u1-skill"}]]');
    const c2 = catalog();
    results.P5 = { u1: { catalog: c1, toolResults: r1.toolResults }, u2: { catalog: c2, toolResults: r2.toolResults } };
  } catch (e) {
    results.P5 = { error: String(e), stderr: dsh.stderr.join('').slice(-3000) };
  } finally {
    await dsh.close();
    await sim.close();
  }
}

mkdirSync(join(SCRATCH, 'results'), { recursive: true });
const out = join(SCRATCH, 'results', `run-${which.join('-') || 'all'}.json`);
writeFileSync(out, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2).slice(0, 20000));
console.log(`\nresults: ${out}`);
