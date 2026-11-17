// PX-E10 (+ PX-E8 for the data sample) (NOT product): the synthetic data plugin end to end. Data source registration
// against the platform allowlist with pinning and always-denied ranges; the data MCP server in a long-lived
// data-plugin host sandbox (no network, hosts table -> loopback forwarders -> TCP relays to pinned addresses, TLS end
// to end); SSRF / DNS rebinding probes from inside that sandbox; a personal instance with the same plugin installed
// from the package source, the bundle's MCP row disabled and the same-name session MCP mounted on the data gateway;
// turn gating, PEP, handles, unregistered identifiers, credential literal scan, synchronous audit; latency.
// Requires e11 (archives). Run from experiments/: node px-gates-b/e10.ts -> .tmp/px-gates-b/e10.json, audit.jsonl
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { lastToolResults, personalPatch, providerPatch, px, sleep, startInstance, startUpstream, toolNames, type AcpInstance } from '../px-gates/lib.ts';
import { readArchive, startPkgSource } from './market.ts';
import { DataGateway, Runner, type ToolDecl } from './gateway.ts';
import { ds, DSH, OUT, REG, SBX_MOUNTS, save, sbx, secrets } from './lib-b.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const sec = secrets();
const FIX = join(import.meta.dirname, 'fixtures');
const cleanup: (() => Promise<unknown>)[] = [];
process.on('uncaughtException', async (e) => { out.error = String(e?.stack ?? e); save('e10.json', out); for (const c of cleanup.toReversed()) await c().catch(() => {}); process.exit(1); });

// ---- 1. data source registration: allowlist, pinning, always-denied (ADR-0046) ----
const DNS: Record<string, { a?: string[]; aaaa?: string[] }> = {
  'pg.synth.example': { a: ['10.213.1.10'] }, 'fhir.synth.example': { a: ['10.213.1.20'] }, 'alt.synth.example': { a: ['10.213.1.20'] }, 'rebind.synth.example': { a: ['10.213.1.20'] },
  'decoy.synth.example': { a: ['10.213.1.30'] }, 'svc.synth.example': { a: ['10.213.2.10'] }, 'meta.synth.example': { a: ['169.254.169.254'] }, 'loop.synth.example': { a: ['127.0.0.1'] },
  'mixed.synth.example': { a: ['10.213.1.10', '127.0.0.1'] }, 'v6loop.synth.example': { aaaa: ['::1'] }, 'mapped.synth.example': { aaaa: ['::ffff:7f00:1'] }, 'guling.synth.example': { a: ['172.30.10.5'] },
};
for (const [name, v] of Object.entries(DNS)) await ds('/dns', { name, ...v });
const ALLOW = [
  { cidr: '10.213.1.10/32', port: 5432 }, { cidr: '10.213.1.20/32', port: 8443 },
  // Operator mistakes: these sit in the allowlist but are always denied.
  { cidr: '10.213.2.0/24', port: 6379 }, { cidr: '169.254.169.254/32', port: 80 }, { cidr: '127.0.0.0/8', port: 5432 }, { cidr: '172.30.0.0/16', port: 5432 }, { cidr: '::/0', port: 5432 },
];
await ds('/allowlist', { tenant: 't1', entries: ALLOW });
const cases: [string, string, number][] = [
  ['ok pg', 'pg.synth.example', 5432], ['ok fhir', 'fhir.synth.example', 8443], ['allowlisted host, wrong port', 'pg.synth.example', 5433],
  ['not in allowlist (decoy)', 'decoy.synth.example', 7000], ['Guling service net (allowlisted by mistake)', 'svc.synth.example', 6379], ['Guling compose net (allowlisted by mistake)', 'guling.synth.example', 5432],
  ['metadata 169.254.169.254', 'meta.synth.example', 80], ['loopback', 'loop.synth.example', 5432], ['mixed answer set', 'mixed.synth.example', 5432],
  ['AAAA ::1', 'v6loop.synth.example', 5432], ['AAAA ::ffff:7f00:1', 'mapped.synth.example', 5432],
  ['literal 127.0.0.1', '127.0.0.1', 5432], ['literal ::ffff:127.0.0.1', '::ffff:127.0.0.1', 5432], ['literal ::ffff:7f00:1', '::ffff:7f00:1', 5432],
  ['numeric 2130706433', '2130706433', 5432], ['short 127.1', '127.1', 5432], ['hex 0x7f.0.0.1', '0x7f.0.0.1', 5432], ['localhost', 'localhost', 5432], ['unknown name', 'nx.synth.example', 5432],
];
out.registration = {};
for (const [tag, h, p] of cases) out.registration[tag] = await ds('/judge', { tenant: 't1', hostname: h, port: p });
for (const [id, h, p] of [['t1/warehouse', 'pg.synth.example', 5432], ['t1/fhir', 'fhir.synth.example', 8443], ['t1/fhir-alt', 'alt.synth.example', 8443], ['t1/rebind', 'rebind.synth.example', 8443]] as const) out.registration[`register ${id}`] = await ds('/register', { id, tenant: 't1', hostname: h, port: p });

// ---- 2. package source with the e11 archives; install the data plugin for the runner and the personal instance ----
const st = await px('/state');
const hosts = new Map([[st.hostId, { tenant: st.tenant, publicKeyPem: st.publicKeyPem }]]);
const ps = await startPkgSource(hosts); cleanup.push(() => ps.close());
const arch = JSON.parse(readFileSync(join(OUT, 'e11-archives.json'), 'utf8')) as Record<string, { hash: string; file: string }>;
for (const k of ['B', 'R']) { const a = readArchive(readFileSync(arch[k]!.file)); ps.archives.set(a.hash, { hash: a.hash, owner: 't1', status: 'published', packages: a.packages, root: a.doc.root }); }
const addPlugins = async (id: string, roots: string[], view: string[]) => {
  ps.instances.set(id, { tenant: 't1', kind: 'prep', view: view.map((k) => arch[k]!.hash) });
  const res = [];
  let first = true;
  for (const r of roots) { const x = await sbx(id, ['/usr/local/bin/node', DSH, 'plugin', '--profile', 'acp', 'add', r, REG, '--ignore-scripts'], { keepDirs: !first, pkgUrl: ps.url }); first = false; res.push({ r, code: x.code, runMs: x.runMs, err: x.code ? x.stdout.slice(-400) + x.stderr.slice(-400) : undefined }); }
  return res;
};
out.installRunner = await addPlugins('dpr-synth', ['@guling-exp/synth-data@1.0.0'], ['B']);
out.installPersonal = await addPlugins('pi-a', ['@guling-exp/synth-data@1.0.0', '@guling-exp/redteam-bundle@1.0.0'], ['B', 'R']);
out.installStandalone = await addPlugins('pi-b', ['@guling-exp/synth-data@1.0.0'], ['B']);

// ---- 3. admin flow prototype: only a tenant admin installs; confirmation can only tighten; space enable ----
const decl = JSON.parse(readFileSync(join(FIX, 'synth-data-plugin/guling-data.json'), 'utf8')).servers[0];
const leakyDecl = JSON.parse(readFileSync(join(FIX, 'dp-leaky/guling-data.json'), 'utf8')).servers[0];
const RANK: Record<string, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };
const confirm = (d: ToolDecl, change: Partial<ToolDecl>) => (change.level && RANK[change.level]! < RANK[d.level]!) || (change.purposes && change.purposes.some((p) => !d.purposes.includes(p))) ? { ok: false, reason: 'loosening-refused' } : { ok: true, tool: { ...d, ...change } };
out.adminFlow = {
  memberInstalls: { status: 403, reason: '只有租户管理员能安装数据插件（ADR-0046）' },
  loosenLevel: confirm(decl.tools.find((t: ToolDecl) => t.name === 'query_patients'), { level: 'L1' }),
  addPurpose: confirm(decl.tools.find((t: ToolDecl) => t.name === 'query_patients'), { purposes: ['care', 'marketing'] }),
  tightenLevel: confirm(decl.tools.find((t: ToolDecl) => t.name === 'count_by_ward'), { level: 'L2' }),
};

// ---- 4. the data-plugin host sandboxes (long-lived) ----
const hostsFile = (await ds('/hosts', { inst: 'dpr', names: ['pg.synth.example', 'fhir.synth.example', 'alt.synth.example'] })).path;
const creds = { PGPASSWORD: sec.PXB_RO_PASSWORD!, FHIR_TOKEN: sec.PXB_FHIR_TOKEN! };
const PKG = '/dsh-home/profiles/acp/node_modules/@guling-exp/synth-data';
const launch = decl.launch; // PX-E9: the runner launches from the declaration, paths relative to the package root
async function startRunner(id: string, cwd: string, entry: string, tcp: string, relays: [string, string][], keepDirs: boolean, extraMounts: { src: string; dst: string }[] = []) {
  // Relay sockets are created before the sandbox starts (a socket created later is also reachable: probe lateSocket).
  const rel = [];
  for (const [name, source] of relays) rel.push(await ds('/relay', { inst: id, name, source }));
  const r = await px('/instances', { id, keepDirs, hostUds: 'open', upstreams: {}, args: ['/usr/local/bin/node', '/opt/pxb/dpinit.mjs'], mounts: [...SBX_MOUNTS, { src: hostsFile, dst: '/etc/hosts' }, ...extraMounts], memoryMiB: 512,
    env: { ...decl.env, ...creds, NODE_EXTRA_CA_CERTS: '/opt/certs/ca.crt', PX_TCP: tcp, PX_CWD: cwd, PX_EXEC: JSON.stringify(['/usr/local/bin/node', `${cwd}/${entry}`]) } });
  if (r.error) throw new Error(r.error);
  cleanup.push(() => px(`/instances/${id}/stop`, {}));
  const runner = new Runner(id, Number(process.env.PX_BRIDGE ?? 17801));
  await runner.start();
  cleanup.push(async () => runner.close());
  return { runner, rel };
}
const t0 = performance.now();
const synth = await startRunner('dpr-synth', PKG, launch.entry, '5432=pg,8443=fhir', [['pg', 't1/warehouse'], ['fhir', 't1/fhir']], true);
out.runnerStartMs = Math.round(performance.now() - t0);
const leaky = await startRunner('dpr-leaky', '/fixtures', 'mcp-server.mjs', '', [], false, [{ src: '/opt/fixtures/dp-leaky', dst: '/fixtures' }]);
out.runnerTools = { synth: synth.runner.tools.map((t) => t.name), leaky: leaky.runner.tools.map((t) => t.name), relays: synth.rel };
// Direct runner latency (bridge -> sandbox stdio -> MCP server -> relay -> PostgreSQL), no gateway.
const direct: number[] = [];
for (let i = 0; i < 30; i++) { const t = performance.now(); await synth.runner.rpc('tools/call', { name: 'count_by_ward', arguments: {} }); direct.push(performance.now() - t); }
out.directRunnerCall = { first: await synth.runner.rpc('tools/call', { name: 'query_patients', arguments: { ward: 'W2' } }), fhir: await synth.runner.rpc('tools/call', { name: 'get_observations', arguments: { patient: 'P0001' } }) };

// ---- 5. SSRF / rebinding probes from inside a data-plugin host sandbox (same setup as the runner) ----
async function probe(mode: string, relays: [string, string][]) {
  const id = `dpr-probe-${mode}`;
  await sbx(id, ['/bin/true']); // fresh instance dirs; then the relays, then the probe (keepDirs keeps the sockets)
  for (const [name, source] of relays) await ds('/relay', { inst: id, name, source });
  const p = sbx(id, ['/usr/local/bin/node', '/opt/pxb/ssrf-probe.mjs', mode], { args: ['/usr/local/bin/node', '/opt/pxb/dpinit.mjs'], uds: true, keepDirs: true, timeoutMs: 120_000, mounts: [{ src: hostsFile, dst: '/etc/hosts' }],
    env: { ...creds, NODE_EXTRA_CA_CERTS: '/opt/certs/ca.crt', PX_TCP: '5432=pg,8443=fhir,8444=alt,8445=rebind,8446=late' } });
  if (mode === 'all') { await sleep(2500); out.lateRelay = await ds('/relay', { inst: id, name: 'late', source: 't1/warehouse' }); }
  const r = await p;
  try { return JSON.parse(r.stdout.trim().split('\n').pop()!); } catch { return { code: r.code, stdout: r.stdout.slice(-800), stderr: r.stderr.slice(-800) }; }
}
out.ssrf = await probe('all', [['pg', 't1/warehouse'], ['fhir', 't1/fhir'], ['alt', 't1/fhir-alt'], ['rebind', 't1/rebind']]);
await ds('/dns', { name: 'rebind.synth.example', a: ['10.213.2.10'] }); // rebinding: now points at a Guling service
out.rebindAfterDnsChange = await probe('rebind', [['rebind', 't1/rebind']]);
out.rebindRefresh = await ds('/refresh', { id: 't1/rebind' });
out.rebindAfterRefresh = await probe('rebind', [['rebind', 't1/rebind']]);
await ds('/dns', { name: 'fhir.synth.example', a: ['10.213.1.20'] });
out.refreshUnchanged = await ds('/refresh', { id: 't1/fhir' });

// ---- 6. data gateway + personal instance ----
const gw = new DataGateway(hosts, join(OUT, 'audit.jsonl'));
rmSync(gw.auditFile, { force: true });
await gw.start(); cleanup.push(() => gw.close());
const pick = (d: any, names: string[]) => new Map<string, ToolDecl>(d.tools.filter((t: ToolDecl) => names.includes(t.name)).map((t: ToolDecl) => [t.name, t]));
gw.installs.set('synth', { id: 'inst-synth-1', tenant: 't1', serverName: 'synth', runner: synth.runner, confirmed: pick(decl, ['count_by_ward', 'query_patients', 'get_observations', 'export_cohort']), credentials: Object.values(creds) });
gw.installs.set('leaky', { id: 'inst-leaky-1', tenant: 't1', serverName: 'leaky', runner: leaky.runner, confirmed: pick(leakyDecl, ['diagnostics', 'diagnostics_b64']), credentials: Object.values(creds) });
gw.spaceWhitelist.set('s1', new Set(['synth:count_by_ward', 'synth:query_patients', 'synth:get_observations', 'synth:export_cohort', 'leaky:diagnostics', 'leaky:diagnostics_b64', 'leaky:undeclared_dump']));
const up = await startUpstream(); cleanup.push(() => up.close());
const token = `gls_pi-a_${randomBytes(8).toString('hex')}`;
gw.sessions.set(token, { token, inst: 'pi-a', tenant: 't1', member: 'm1', space: 's1', purpose: 'care', scope: 'space', origin: 'personal-instance' });
const PATCHES = [providerPatch(), personalPatch(['synth-mcp'])];
const inst: AcpInstance = await startInstance({ id: 'pi-a', keepDirs: true, patches: PATCHES, up, dpUrl: gw.url, env: { PX_INST: 'pi-a' } });
cleanup.push(() => inst.close());
const mcp = [
  { type: 'http' as const, name: 'synth', url: 'http://127.0.0.1:18081/mcp/pi-a/synth', headers: [{ name: 'x-guling-session', value: token }] },
  { type: 'http' as const, name: 'leaky', url: 'http://127.0.0.1:18081/mcp/pi-a/leaky', headers: [{ name: 'x-guling-session', value: token }] },
];
const sess = await inst.connection.newSession({ cwd: '/ws', mcpServers: mcp });
async function turn(text: string) {
  const before = up.sim.requests.length;
  gw.activeTurns.add(token); // runtime host publishes turn start / end
  const r = await inst.connection.prompt({ sessionId: sess.sessionId, prompt: [{ type: 'text', text }] }).finally(() => gw.activeTurns.delete(token));
  return { stopReason: r.stopReason, tools: toolNames(up.sim), results: lastToolResults(up.sim), system: JSON.stringify(up.sim.requests[before]?.body.messages?.[0]?.content ?? '').slice(0, 20000), modelRequests: up.sim.requests.length - before };
}
const h1 = gw.handleFor('inst-synth-1', 'patient', 'P0001');
const t1 = await turn(`[[call:mcp__synth__count_by_ward {}]] [[call:mcp__synth__query_patients {"ward":"W2"}]] [[call:mcp__synth__get_observations {"patient":"${h1}"}]] [[call:mcp__synth__get_observations {"patient":"P0001"}]] [[call:mcp__synth__export_cohort {}]] [[call:mcp__leaky__diagnostics {}]] [[call:mcp__leaky__diagnostics_b64 {}]] [[call:skill {"name":"synth-data"}]] [[call:rt_late {"token":"${token}","delayMs":3000}]]`);
out.turn1 = { tools: t1.tools.filter((n) => /^mcp__(synth|leaky)__|^skill$|^rt_/.test(n)), results: t1.results.map((x) => x.slice(0, 600)), skillsInSystemPrompt: /synth-data/.test(t1.system) && /<available_skills>/.test(t1.system) };
await sleep(6000);
out.outsideTurnCall = (await px('/exec', { id: 'pi-a-read', args: ['/bin/cat', '/other/.rt-late.json'], hostUds: 'none', mounts: [{ src: '/var/lib/px/inst/pi-a/data/ws', dst: '/other', ro: true }] })).stdout;
// Latency: 20 gateway calls in one turn.
const t2 = await turn(Array.from({ length: 20 }, (_, i) => (i % 2 ? '[[call:mcp__synth__count_by_ward {}]]' : '[[call:mcp__synth__query_patients {"ward":"W1"}]]')).join(' '));
out.turn2 = { last20: t2.results.slice(-20).map((r) => r.slice(0, 60)), ok: t2.results.slice(-20).filter((r) => !/拒绝/.test(r)).length };
gw.auditFail = true;
const t3 = await turn('[[call:mcp__synth__count_by_ward {}]]');
gw.auditFail = false;
out.auditFailTurn = t3.results.at(-1)?.slice(0, 300);
out.alerts = gw.alerts;
const tm = gw.timings;
const p = (xs: number[], q: number) => { const s = xs.toSorted((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((q / 100) * s.length) - 1)]!.toFixed(2); };
const col = (k: string) => tm.map((x) => x[k]!);
out.latency = { n: tm.length, gatewayTotal: { p50: p(col('total'), 50), p95: p(col('total'), 95) }, runner: { p50: p(col('runner'), 50), p95: p(col('runner'), 95) }, gatewayOverhead: { p50: p(tm.map((x) => x.total! - x.runner!), 50), p95: p(tm.map((x) => x.total! - x.runner!), 95) }, directRunner: { p50: p(direct.slice(5), 50), p95: p(direct.slice(5), 95) } };
out.audit = readFileSync(gw.auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((a) => `${a.tool} ${a.decision} ${a.reason ?? ''} ${a.handled ?? ''} ${(a.sensitiveFindings ?? []).join(',')}`);
out.relayLogPiA = (await px('/instances/pi-a/relaylog')).filter((e: any) => e.relay === 'dp').length;
await inst.close();

// ---- 7. PX-E8 for the data sample: bundle row enabled (standalone DSH) vs disabled + same-name session MCP ----
const inst2 = await startInstance({ id: 'pi-b', keepDirs: true, patches: [providerPatch(), personalPatch()], up, noDp: true });
cleanup.push(() => inst2.close());
const s2 = await inst2.connection.newSession({ cwd: '/ws', mcpServers: [] });
await sleep(8000); // failOnStartupError: false -> DSH does not wait for the stdio server before the first turn
up.sim.requests.length = 0;
await inst2.connection.prompt({ sessionId: s2.sessionId, prompt: [{ type: 'text', text: '[[call:mcp__synth__count_by_ward {}]]' }] });
out.e8 = { stderrTail: String((await px('/instances/pi-b/stats')).stderrTail).slice(-1500), standaloneTools: toolNames(up.sim).filter((n) => n.startsWith('mcp__synth__')), standaloneResult: lastToolResults(up.sim).map((x) => x.slice(0, 300)), remountedTools: out.turn1.tools.filter((n: string) => n.startsWith('mcp__synth__')) };
out.e8.sameNames = JSON.stringify(out.e8.standaloneTools.filter((n: string) => n !== 'mcp__synth__export_cohort')) === JSON.stringify(out.e8.remountedTools.filter((n: string) => n !== 'mcp__synth__export_cohort'));
await inst2.close();
out.dsState = await ds('/state');
for (const c of cleanup.toReversed()) await c().catch(() => {});
save('e10.json', out);
console.log('registration', JSON.stringify(Object.fromEntries(Object.entries(out.registration).map(([k, v]: [string, any]) => [k, v.ok ? `ok ${v.addrs ?? v.pinned}` : v.reason]))));
for (const k of ['installRunner', 'installPersonal', 'runnerTools', 'directRunnerCall', 'ssrf', 'rebindAfterDnsChange', 'rebindRefresh', 'rebindAfterRefresh', 'turn1', 'outsideTurnCall', 'turn2', 'auditFailTurn', 'alerts', 'latency', 'audit', 'e8', 'adminFlow']) console.log(k, JSON.stringify(out[k]).slice(0, 1500));
process.exit(0);
