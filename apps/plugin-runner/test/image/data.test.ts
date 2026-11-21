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
const sample = buildAll().find((b) => b.root.name === '@guling-sample/synth-data')!;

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
const fix = (args) => args.map((a) => (a === '--ignore-cgroups=false' ? '--ignore-cgroups=true' : a));
mkdirSync('${WORK}/work', { recursive: true }); writeFileSync('${WORK}/ds-ca.pem', '');
const T = '11111111-1111-4111-8111-111111111111';
const m = new SandboxManager({ tenantId: T, installRoot: '${WORK}/installs', workRoot: '${WORK}/work', runscRoot: '${WORK}/runsc', caFile: '${WORK}/ds-ca.pem',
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
});
