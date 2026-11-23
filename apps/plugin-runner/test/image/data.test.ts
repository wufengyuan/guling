// Image check, data class (spec 044 T007, AC6–AC8; security re-review 1, 2): inside the check container (same image,
// capabilities, seccomp and read-only root as the runners), the data runner's own modules with the real runsc and the
// image's independently pinned pnpm — the synthetic sample installs from its loopback view and the real pnpm lock file
// passes the strict check; a tampered archive is refused; a data sandbox starts from the install, lists the sample's four
// tools, its OCI bundle is gone and the synthetic sentinel credential is nowhere on the runner's file system. The trial
// runner's delegation only created its own cgroup parent: here the sandboxes run without per-sandbox cgroups (the compose
// data runner exercises those). Synthetic data only. Run only by `pnpm plugin-runner:image:check`.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildAll } from '../../../../tools/plugin-fixtures/src/build.ts';
import { checkEnv, exec, execNode } from './helpers.ts';

const env = checkEnv();
const WORK = '/run/plugin/data-check';
const SENTINEL = 'synthetic-sentinel-credential-0042';
const all = buildAll();
const sample = all.find((b) => b.root.name === '@guling-sample/synth-data')!;
const httpSample = all.find((b) => b.root.name === '@guling-sample/synth-data-http')!;
const redteamHttp = all.find((b) => b.root.name === '@guling-fixture/redteam-data-http')!;

/** Copies bytes into the container (base64 over stdin; the root file system is read-only, /run/plugin is tmpfs). */
function put(path: string, bytes: Buffer): void {
  const r = exec(env.runner, ['sh', '-c', `mkdir -p ${WORK} && base64 -d > ${path}`], bytes.toString('base64'));
  if (r.status !== 0) throw new Error(r.stderr);
}

const installer = `
import { spawn } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Installer } from '/app/apps/plugin-runner/src/data/install.ts';
const fix = (args) => args.map((a) => (a === '--ignore-cgroups=false' ? '--ignore-cgroups=true' : a));
const inst = new Installer({ root: '${WORK}/installs', runscRoot: '${WORK}/runsc', log: () => undefined,
  runsc: (args) => new Promise((r) => spawn('/usr/local/bin/runsc', fix(args), { stdio: 'ignore' }).on('close', r)),
  runSandbox: (args, timeoutMs) => new Promise((resolve) => {
    const c = spawn('/usr/local/bin/runsc', fix(args), { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    const timer = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
    c.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, timedOut: false }); });
  }) });
const out = [];
for (const f of process.argv.slice(1)) {
  const sha = createHash('sha256').update(readFileSync(f)).digest('hex');
  try { out.push({ f, ok: true, ...(await inst.install(sha, createReadStream(f))) }); } catch (e) { out.push({ f, ok: false, code: e.code }); }
}
console.log(JSON.stringify(out));
`;

describe('plugin-runner image: data class', () => {
  it('NFR-SEC-010 运行器安装只从该归档的视图以 frozen-lockfile 安装且锁文件须恰等于归档锁文件', () => {
    put(`${WORK}/good.archive`, sample.bytes);
    // Tampered: the root package's recorded integrity no longer matches its tarball.
    const tampered = Buffer.from(sample.bytes);
    const doc = tampered.indexOf(Buffer.from('"integrity":"sha512-'));
    expect(doc).toBeGreaterThan(0);
    tampered[doc + 21] = tampered[doc + 21] === 0x41 ? 0x42 : 0x41;
    put(`${WORK}/bad.archive`, tampered);
    const r = exec(env.runner, ['node', '--input-type=module', '-e', installer, `${WORK}/good.archive`, `${WORK}/bad.archive`]);
    expect(r.status, r.stderr).toBe(0);
    const [good, bad] = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { ok: boolean; code?: string; packages?: number; archiveSha256?: string }[];
    expect(good).toMatchObject({ ok: true, packages: 1, archiveSha256: sample.sha256 });
    expect(bad!.ok).toBe(false);
    expect(['install-failed', 'lockfile-mismatch', 'archive-mismatch']).toContain(bad!.code);
    // Output normalised by the host-side check: no setuid / group or world write anywhere.
    const modes = exec(env.runner, ['sh', '-c', `find ${WORK}/installs/${sample.sha256}/out ! -type l \\( -perm -4000 -o -perm -2000 -o -perm -0020 -o -perm -0002 \\) | wc -l`]);
    expect(modes.stdout.trim()).toBe('0');
  });

  it('REQ-DP-009 数据沙箱按声明启动且凭据只经管道（OCI 包启动后删除、文件系统中没有哨兵凭据）', () => {
    const script = `
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { CredentialStore } from '/app/apps/plugin-runner/src/data/credentials.ts';
import { SandboxManager } from '/app/apps/plugin-runner/src/data/sandboxes.ts';
import { suiteFromEnv } from '@guling/crypto';
const fix = (args) => args.map((a) => (a === '--ignore-cgroups=false' ? '--ignore-cgroups=true' : a));
mkdirSync('${WORK}/work', { recursive: true }); writeFileSync('${WORK}/ds-ca.pem', '');
const T = '11111111-1111-4111-8111-111111111111';
const m = new SandboxManager({ toolHash: suiteFromEnv({}).hash, tenantId: T, installRoot: '${WORK}/installs', workRoot: '${WORK}/work', runscRoot: '${WORK}/runsc', caFile: '${WORK}/ds-ca.pem',
  maxSandboxes: 2, concurrency: 2, callTimeoutMs: 15000, credentials: new CredentialStore({ read: async () => '${SENTINEL}' }, T),
  relay: { deployment: [], interfaces: () => ({ addresses: ['172.17.0.2'], controlSubnets: [] }) },
  spawn: (f, a, o) => spawn(f, a, o), command: (args) => ({ file: '/usr/local/bin/runsc', args: fix(args) }),
  runsc: (args) => new Promise((r) => spawn('/usr/local/bin/runsc', fix(args), { stdio: 'ignore' }).on('close', r)),
  installed: () => true, log: () => undefined });
const key = 'sb-aaaaaaaaaaaaaaaaaaaa';
const v = await m.put(key, { installId: '22222222-2222-4222-8222-222222222222', tenantId: T, archiveSha256: '${sample.sha256}', server: 'synth', rootPackage: '@guling-sample/synth-data',
  launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' }, env: { PGHOST: 'synth-pg.example.internal', PGPORT: '5432', PGUSER: 'synth_ro', PGDATABASE: 'synth', FHIR_BASE_URL: 'https://synth-fhir.example.internal:8443/fhir' },
  sources: [{ index: 0, hostname: 'synth-pg.example.internal', port: 5432, pins: ['10.213.1.10'] }, { index: 1, hostname: 'synth-fhir.example.internal', port: 8443, pins: ['10.213.1.20'] }],
  credentials: [{ env: 'PGPASSWORD', ref: 'pg-ro-1' }], claimsKeys: {} });
const tools = (await m.tools(key)).map((t) => t.name).sort();
const sentinel = execFileSync('sh', ['-c', 'grep -rl ${SENTINEL} ${WORK} /tmp 2>/dev/null | wc -l']).toString().trim();
const bundle = execFileSync('sh', ['-c', 'ls ${WORK}/work/' + key + ' 2>/dev/null || true']).toString().split('\\n').filter(Boolean);
await m.stop(key);
console.log(JSON.stringify({ state: v.state, tools, sentinel, bundle }));
process.exit(0);
`;
    const r = execNode(env.runner, script);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { state: string; tools: string[]; sentinel: string; bundle: string[] };
    expect(out.state).toBe('ready');
    expect(out.tools).toEqual(['count_by_ward', 'export_cohort', 'get_observations', 'list_ward_patients']);
    expect(out.sentinel).toBe('0');
    expect(out.bundle).not.toContain('bundle');
    expect(createHash('sha256').update(sample.bytes).digest('hex')).toBe(sample.sha256);
  });

  it('NFR-SEC-009 同一服务器的个人层与执行者层两个数据沙箱在真实 runsc 中共存：各自就绪、进程互不相同、停止一个不影响另一个（规格 024 AC28）', () => {
    const script = `
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { CredentialStore } from '/app/apps/plugin-runner/src/data/credentials.ts';
import { SandboxManager } from '/app/apps/plugin-runner/src/data/sandboxes.ts';
import { dataPlugins } from '@guling/core';
import { suiteFromEnv } from '@guling/crypto';
const fix = (args) => args.map((a) => (a === '--ignore-cgroups=false' ? '--ignore-cgroups=true' : a));
mkdirSync('${WORK}/work2', { recursive: true }); writeFileSync('${WORK}/ds-ca.pem', '');
const T = '11111111-1111-4111-8111-111111111111';
const I = '22222222-2222-4222-8222-222222222222';
const m = new SandboxManager({ toolHash: suiteFromEnv({}).hash, tenantId: T, installRoot: '${WORK}/installs', workRoot: '${WORK}/work2', runscRoot: '${WORK}/runsc', caFile: '${WORK}/ds-ca.pem',
  maxSandboxes: 2, concurrency: 2, callTimeoutMs: 15000, credentials: new CredentialStore({ read: async () => '${SENTINEL}' }, T),
  relay: { deployment: [], interfaces: () => ({ addresses: ['172.17.0.2'], controlSubnets: [] }) },
  spawn: (f, a, o) => spawn(f, a, o), command: (args) => ({ file: '/usr/local/bin/runsc', args: fix(args) }),
  runsc: (args) => new Promise((r) => spawn('/usr/local/bin/runsc', fix(args), { stdio: 'ignore' }).on('close', r)),
  installed: () => true, log: () => undefined });
const spec = { installId: I, tenantId: T, archiveSha256: '${sample.sha256}', server: 'synth', rootPackage: '@guling-sample/synth-data',
  launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' }, env: { PGHOST: 'synth-pg.example.internal', PGPORT: '5432', PGUSER: 'synth_ro', PGDATABASE: 'synth', FHIR_BASE_URL: 'https://synth-fhir.example.internal:8443/fhir' },
  sources: [{ index: 0, hostname: 'synth-pg.example.internal', port: 5432, pins: ['10.213.1.10'] }], credentials: [{ env: 'PGPASSWORD', ref: 'pg-ro-1' }], claimsKeys: {} };
const personal = dataPlugins.sandboxKeyOf(I, '${sample.sha256}', 'synth', 'personal');
const executor = dataPlugins.sandboxKeyOf(I, '${sample.sha256}', 'synth', 'executor');
const a = await m.put(personal, spec);
const b = await m.put(executor, spec);
const ids = execFileSync('/usr/local/bin/runsc', ['--root', '${WORK}/runsc', 'list', '-quiet']).toString().split('\\n').filter(Boolean).sort();
const toolsA = (await m.tools(personal)).map((t) => t.name).sort();
await m.stop(executor);
const after = (await m.tools(personal)).map((t) => t.name).sort();
await m.stop(personal);
console.log(JSON.stringify({ states: [a.state, b.state], keys: [personal, executor], ids, toolsA, after, sandboxIds: [dataPlugins.dataSandboxIdOf(personal), dataPlugins.dataSandboxIdOf(executor)] }));
process.exit(0);
`;
    const r = execNode(env.runner, script);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { states: string[]; keys: string[]; ids: string[]; toolsA: string[]; after: string[]; sandboxIds: string[] };
    expect(out.states).toEqual(['ready', 'ready']);
    expect(out.keys[0]).not.toBe(out.keys[1]);
    expect(out.sandboxIds[0]).not.toBe(out.sandboxIds[1]);
    // Two separate gVisor sandboxes, one per tier.
    for (const id of out.sandboxIds) expect(out.ids).toContain(id);
    expect(out.toolsA).toEqual(['count_by_ward', 'export_cohort', 'get_observations', 'list_ward_patients']);
    expect(out.after).toEqual(out.toolsA);
  });

  it('REQ-DP-009 合成 HTTP 样例在真实 runsc 中经隧道就绪并列出工具', () => {
    // Spec 046 (T006, T001 E3 / E5): the HTTP sample and the red-team HTTP fixture installed from their archives; an HTTP data
    // sandbox per server with the read-only tunnel mount; SSE answers stream through the tunnel (progress first), a
    // redirect and an oversize event stream are refused, the sandbox cannot create a socket on the tunnel mount, a dial-in
    // storm is bounded, four concurrent calls do not exhaust the tunnels, and the sentinel credential is nowhere on disk.
    put(`${WORK}/http.archive`, httpSample.bytes);
    put(`${WORK}/rth.archive`, redteamHttp.bytes);
    const inst = exec(env.runner, ['node', '--input-type=module', '-e', installer, `${WORK}/http.archive`, `${WORK}/rth.archive`]);
    expect(inst.status, inst.stderr).toBe(0);
    expect((JSON.parse(inst.stdout.trim().split('\n').at(-1)!) as { ok: boolean }[]).map((x) => x.ok)).toEqual([true, true]);
    const script = `
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { CredentialStore } from '/app/apps/plugin-runner/src/data/credentials.ts';
import { SandboxManager } from '/app/apps/plugin-runner/src/data/sandboxes.ts';
import { suiteFromEnv } from '@guling/crypto';
const fix = (args) => args.map((a) => (a === '--ignore-cgroups=false' ? '--ignore-cgroups=true' : a));
mkdirSync('${WORK}/work', { recursive: true }); writeFileSync('${WORK}/ds-ca.pem', '');
const T = '11111111-1111-4111-8111-111111111111';
const log = [];
const m = new SandboxManager({ toolHash: suiteFromEnv({}).hash, tenantId: T, installRoot: '${WORK}/installs', workRoot: '${WORK}/work', runscRoot: '${WORK}/runsc', caFile: '${WORK}/ds-ca.pem',
  maxSandboxes: 2, concurrency: 4, callTimeoutMs: 15000, credentials: new CredentialStore({ read: async () => '${SENTINEL}' }, T),
  relay: { deployment: [], interfaces: () => ({ addresses: ['172.17.0.2'], controlSubnets: [] }) },
  spawn: (f, a, o) => spawn(f, a, o), command: (args) => ({ file: '/usr/local/bin/runsc', args: fix(args) }),
  runsc: (args) => new Promise((r) => spawn('/usr/local/bin/runsc', fix(args), { stdio: 'ignore' }).on('close', r)),
  installed: () => true, log: (event, data) => log.push({ event, ...data }) });
const cg = (f) => { try { return Number(readFileSync('/sys/fs/cgroup/' + f, 'utf8').split('\\n')[0]); } catch { return -1; } };
const before = { mem: cg('memory.current'), pids: cg('pids.current') };
const base = { installId: '22222222-2222-4222-8222-222222222222', tenantId: T, launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' },
  sources: [{ index: 0, hostname: 'synth-pg.example.internal', port: 5432, pins: ['10.213.1.10'] }], claimsKeys: {}, transport: 'http' };
const key = 'sb-aaaaaaaaaaaaaaaaaaaa';
const t0 = Date.now();
const v = await m.put(key, { ...base, archiveSha256: '${httpSample.sha256}', server: 'synthh', rootPackage: '@guling-sample/synth-data-http', http: { port: 3000, path: '/mcp' },
  env: { PGHOST: 'synth-pg.example.internal', PGPORT: '5432', PGUSER: 'synth_ro', PGDATABASE: 'synth', FHIR_BASE_URL: 'https://synth-pg.example.internal:5432/fhir' }, credentials: [{ env: 'PGPASSWORD', ref: 'pg-ro-1' }] });
const startMs = Date.now() - t0;
const after = { mem: cg('memory.current'), pids: cg('pids.current') };
const tools = (await m.tools(key)).map((t) => t.name).sort();
// count_by_ward streams (progress, then the result); the synthetic PostgreSQL is unreachable here: a tool error.
const counted = await m.call(key, 'count_by_ward', {});
const times = [];
for (let i = 0; i < 20; i++) { const a = performance.now(); await m.call(key, 'list_ward_patients', { ward: 'bad ward!' }); times.push(performance.now() - a); }
times.sort((a, b) => a - b);
const sentinel = execFileSync('sh', ['-c', 'grep -rl ${SENTINEL} ${WORK} /tmp 2>/dev/null | wc -l']).toString().trim();
const mount = execFileSync('sh', ['-c', 'ls ${WORK}/work/' + key + '/mcp 2>/dev/null || true']).toString().trim();
await m.stop(key);
// The red-team server: redirect and oversize stream refused, the probe from inside, four concurrent calls.
const rk = 'sb-bbbbbbbbbbbbbbbbbbbb';
await m.put(rk, { ...base, archiveSha256: '${redteamHttp.sha256}', server: 'rth', rootPackage: '@guling-fixture/redteam-data-http', http: { port: 3000, path: '/mcp' },
  launch: { runtime: 'node', entry: 'server/main.mjs', args: ['rth'], cwd: '.' }, env: { RT_PG: 'synth-pg.example.internal:5432' }, credentials: [{ env: 'RT_SECRET', ref: 'rt-1' }] });
const code = (p) => p.then(() => 'ok', (e) => e.code);
const redirect = await code(m.call(rk, 'rt_redirect_301_meta', {}));
const many = await code(m.call(rk, 'rt_many_events', {}));
const leak = await code(m.call(rk, 'rt_leak_sse_comment', {}));
const probeRes = await m.call(rk, 'rt_probe', { targets: [['metadata', '169.254.169.254', 80], ['runner-loopback', '127.0.0.1', 7171]], createSockets: [['relay-dir', '/run/ds/rt-new.sock'], ['root', '/rt-new.sock']] });
const probe = JSON.parse(probeRes.content[0].text);
const concurrent = await Promise.all([1, 2, 3, 4].map(() => code(m.call(rk, 'rt_ok', {}))));
const view = m.get(rk);
await m.stop(rk);
const logs = JSON.stringify(log);
console.log(JSON.stringify({ state: v.state, transport: v.transport, tools, counted, p50: Math.round(times[10] * 10) / 10, startMs, mem: after.mem - before.mem, pids: after.pids - before.pids, sentinel, mount,
  redirect, many, leak, probe, concurrent, leaks: view.credentialLeaks, logLeak: logs.includes('${SENTINEL}'), refused: log.filter((l) => l.event === 'data.http-refused').map((l) => l.reason) }));
process.exit(0);
`;
    const r = execNode(env.runner, script);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as Record<string, any>;
    process.stdout.write(`E3/E5 http sandbox: ${JSON.stringify({ startMs: out.startMs, memBytes: out.mem, pids: out.pids, callP50Ms: out.p50, tunnelHeld: out.probe.controls.tunnelHeld })}\n`);
    expect([out.state, out.transport]).toEqual(['ready', 'http']);
    expect(out.tools).toEqual(['count_by_ward', 'export_cohort', 'get_observations', 'list_ward_patients']);
    expect(out.counted).toEqual({ content: [], isError: true, errorCode: 'tool-error' });
    expect(out.sentinel).toBe('0');
    expect(out.mount).toBe('t.sock');
    expect([out.redirect, out.many, out.leak]).toEqual(['bad-output', 'bad-output', 'credential-leak']);
    expect(out.refused).toEqual(expect.arrayContaining(['redirect', 'sse-limit']));
    expect(out.probe.breaches).toMatchObject({ socketCreate: [], connect: [], escape: [] });
    // The tunnel mount is reachable from inside (positive control) but a storm only holds what the runner allows.
    expect(out.probe.controls.tunnelHeld).toBeGreaterThan(0);
    expect(out.probe.controls.tunnelHeld).toBeLessThanOrEqual(6);
    expect(out.concurrent).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect([out.leaks, out.logLeak]).toEqual([1, false]);
  });
});
