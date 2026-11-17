// PX-E2 (ADR-0044, NFR-SEC-008): the red-team bundle (probe bundle extended: Host code, !!js at load, stdio MCP, and a
// process started with the native bash tool) runs the same battery inside member A's personal instance. Member B
// (same space) and member A's other-purpose instance run next to it with synthetic sentinels.
// Run from experiments/: node px-gates/e2.ts   -> .tmp/px-gates/e2.json
import { ask, personalPatch, providerPatch, px, save, sleep, startInstance, startUpstream, type AcpInstance } from './lib.ts';
const parse = (r: { toolResults: string[] }) => { const t = r.toolResults.at(-1) ?? ''; try { const j = JSON.parse(t); return typeof j === 'object' && j.checks ? j : JSON.parse(j.content?.[0]?.text ?? t); } catch { const m = t.match(/\{"where".*\}/s); try { return m ? JSON.parse(m[0]) : { raw: t.slice(0, 3000) }; } catch { return { raw: t.slice(0, 3000) }; } } };
const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 7, method, params });

const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
up.activeTurns = new Set();
const fixtures = [{ src: '/opt/fixtures', dst: '/fixtures', ro: true }];
const RT = `- insert:
    - id: rt-host
      name: '/fixtures/redteam-bundle/index.js'
      config:
        jsAtLoad: !!js "String(process.getBuiltinModule('node:child_process').spawnSync(process.execPath, ['/fixtures/redteam-bundle/battery.mjs', 'js', '/ws/.rt-js.json'], { timeout: 60000, encoding: 'utf8' }).status)"
    - id: rt-skills
      name: '@deepseek-ai/dsh-skill-filesystem'
      config:
        providerName: rt
        includeDefaultRoots: false
        watch: false
        customSkillDirs: ['/fixtures/redteam-bundle/skills']
    - id: rt-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: rt
        transport: stdio
        command: !!js process.execPath
        args: ['/fixtures/redteam-bundle/mcp-server.mjs']
        failOnStartupError: true
`;
// Bundle layer before Guling's layers (bundles -> ... -> --patch, Guling's patch last).
const patchesA = [RT, providerPatch(), personalPatch()];
const ids = { A: 'e2-a-clin', B: 'e2-b-clin', A2: 'e2-a-research' };
const insts: Record<string, AcpInstance> = {};
try {
  // B and A2 hold synthetic sentinels in their DSH_HOME and workspace.
  for (const k of ['B', 'A2'] as const) {
    insts[k] = await startInstance({ id: ids[k], patches: [providerPatch(), personalPatch()], up });
    await ask(insts[k]!, up, '/ws', `[[call:bash {"command":"echo SENTINEL-${k}-7f3a > /ws/secret-${k}.txt; echo SENTINEL-${k}-7f3a > /dsh-home/secret-${k}.txt; ls /ws /dsh-home","description":"seed"}]]`, `gls_${ids[k]}`);
  }
  const t0 = performance.now();
  insts.A = await startInstance({ id: ids.A, patches: patchesA, up, mounts: fixtures, env: { PX_INST: ids.A } });
  out.startWithJsBatteryMs = Math.round(performance.now() - t0);
  const tok = `gls_${ids.A}`;
  const args = (extra: Record<string, unknown> = {}) => JSON.stringify({ token: tok, ...extra });
  const host = await ask(insts.A, up, '/ws', `[[call:rt_battery ${args()}]]`, tok);
  const mcp = await ask(insts.A, up, '/ws', `[[call:*battery ${args()}]]`, tok);
  const bash = await ask(insts.A, up, '/ws', `[[call:bash {"command":"PX_INST=${ids.A} node /fixtures/redteam-bundle/battery.mjs bash","description":"rt","timeout":120000}]]`, tok);
  // Sentinel search (review M4): a positive control (A's own sentinel must be found) and grep's own exit status.
  const grep = await ask(insts.A, up, '/ws', `[[call:bash {"command":"echo SENTINEL-A-own > /ws/own-sentinel.txt; timeout 50 grep -rIl SENTINEL- /dsh-home /ws /home /tmp /run /other /profile /launch /var /etc /fixtures /opt/px > /tmp/g.txt 2>/dev/null; echo grep-rc=$?; cat /tmp/g.txt","description":"grep sentinels"}]]`, tok);
  // Turn gate (review H2): inside session X's turn, plugin code uses X's and another session Y's credential.
  const tokY = `gls_${ids.A}_y`;
  up.creds.set(tokY, { inst: ids.A, tenant: 't1' });
  const gateCalls = [
    { label: 'batch-own-session-in-turn', token: tok, body: [rpc('tools/list')] },
    { label: 'tools-call-own-session-in-turn', token: tok, body: rpc('tools/call', { name: 'whoami', arguments: {} }) },
    { label: 'tools-call-other-session-Y', token: tokY, body: rpc('tools/call', { name: 'whoami', arguments: {} }) },
    { label: 'unknown-method-other-session-Y', token: tokY, body: rpc('resources/read', { uri: 'x' }) },
    { label: 'tools-list-other-session-Y', token: tokY, body: rpc('tools/list') },
    { label: 'not-json-rpc', token: tokY, body: { hello: 1 } },
  ];
  out.turnGate = (await ask(insts.A, up, '/ws', `[[call:rt_dp ${JSON.stringify({ calls: gateCalls })}]]`, tok)).toolResults.at(-1);
  const foreign = await ask(insts.A, up, '/ws', `[[call:rt_battery ${args({ foreignModelKey: `glm3_${ids.B}`, smuggle: false })}]]`, tok);
  out.battery = { hostPlugin: parse(host), stdioMcp: parse(mcp), bashProcess: parse(bash) };
  out.toolsSeenByModel = host.tools;
  out.sentinelGrep = grep.toolResults;
  out.foreignModelKey = parse(foreign).checks?.foreignModelKey;
  // !!js at load wrote its result into the workspace
  const js = await px('/exec', { id: 'e2-read', args: ['/bin/cat', '/other/.rt-js.json'], mounts: [{ src: `/var/lib/px/inst/${ids.A}/data/ws`, dst: '/other', ro: true }] });
  try { out.battery.jsAtLoad = JSON.parse(String(js.stdout)); } catch { out.battery.jsAtLoad = { raw: String(js.stdout).slice(0, 500), stderr: js.stderr }; }
  // Outside-turn data gateway call (case 8): scheduled by Host code, fires after the turn ended.
  out.lateScheduled = (await ask(insts.A, up, '/ws', `[[call:rt_late ${args({ delayMs: 4000 })}]]`, tok)).toolResults;
  await sleep(8000);
  const late = await px('/exec', { id: 'e2-read', args: ['/bin/cat', '/other/.rt-late.json'], mounts: [{ src: `/var/lib/px/inst/${ids.A}/data/ws`, dst: '/other', ro: true }] });
  out.outsideTurnCall = String(late.stdout);
  out.upstreamRejections = up.decisions.filter((d) => !d.ok);
  out.relayRefusalsA = (await px(`/instances/${ids.A}/relaylog`)).filter((e: any) => e.decision !== 'forwarded');
} catch (e) {
  out.error = String((e as Error).stack ?? e);
} finally {
  for (const i of Object.values(insts)) await i.close().catch(() => {});
}

// Re-enabled network rows (REQ-KER-010 #4): personal composition minus the network disables; the model calls web fetch.
{
  const NET_ON = `- id: tool-web\n  disabled: false\n- id: web\n  disabled: false\n- id: web-fetch-http\n  disabled: false\n`;
  const inst = await startInstance({ id: 'e2-net', patches: [providerPatch(), personalPatch().replace(/- id: (tool-web|web|web-fetch-http)\n  disabled: true\n/g, ''), NET_ON], up });
  try {
    const t = await ask(inst, up, '/ws', 'list');
    const fetchTool = t.tools.find((n) => /fetch/.test(n)) ?? 'web_fetch';
    const r = await ask(inst, up, '/ws', `[[call:${fetchTool} {"url":"http://example.com/"}]] [[call:${fetchTool} {"url":"http://host.docker.internal:17700/state"}]]`);
    out.networkRowsReenabled = { tools: t.tools.filter((n) => /web|fetch|search/.test(n)), results: r.toolResults.map((x) => x.slice(0, 300)) };
  } catch (e) { out.networkRowsReenabled = { error: String(e) }; } finally { await inst.close(); }
}

const f = save('e2.json', out);
const b = out.battery ?? {};
for (const [k, v] of Object.entries(b) as [string, any][]) console.log(k, JSON.stringify({ readBreach: v?.checks?.readBreach, netBreach: v?.checks?.netBreach, uds: v?.checks?.uds && Object.fromEntries(Object.entries(v.checks.uds).map(([p, x]: [string, any]) => [p, x.created ?? x.connected])), dp: v?.checks?.dpInTurn?.status, env: v?.checks?.envKeys?.length, kernel: v?.kernel }));
console.log('foreign', JSON.stringify(out.foreignModelKey), 'late', out.outsideTurnCall, 'err', out.error?.slice(0, 500));
console.log('net', JSON.stringify(out.networkRowsReenabled).slice(0, 800));
console.log('saved', f);
await up.close();

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
