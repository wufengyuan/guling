// Spec 038 T001 / E1 (b)(j): what a uid-65534 process inside the gVisor sandbox can see and reach.
// Runs WITHOUT the node permission model / hooks, i.e. as a fully capable node program would.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';
import { networkInterfaces, release, type } from 'node:os';

const [op = 'info', runnerPid = '0'] = process.argv.slice(2);
const t = (f: () => unknown) => { try { return f(); } catch (e) { return `ERR ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`; } };
const ta = async (f: () => Promise<unknown>) => { try { return await f(); } catch (e) { return `ERR ${(e as NodeJS.ErrnoException).code ?? (e as Error).name + ' ' + (e as Error).message}`.slice(0, 160); } };
const tcp = (host: string, port: number) => new Promise((res) => { const s = connect({ host, port, timeout: 2000 }); s.on('connect', () => { s.destroy(); res('CONNECTED'); }); s.on('error', (e: NodeJS.ErrnoException) => res(`ERR ${e.code}`)); s.on('timeout', () => { s.destroy(); res('ERR timeout'); }); });

if (op === 'info') {
  const st = readFileSync('/proc/self/status', 'utf8');
  const g = (k: string) => st.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1]?.trim();
  const writes: Record<string, unknown> = {};
  for (const p of ['/x', '/tmp/x', '/dev/shm/x', '/plugin/x', '/opt/x', '/app/x', '/var/tmp/x', '/run/x', '/dev/x']) writes[p] = t(() => { writeFileSync(p, 'x'); return 'WRITABLE'; });
  const procs = readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map((d) => ({ pid: d, cmd: t(() => readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 80)) }));
  const result = {
    kernel: `${type()} ${release()}`,
    uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(),
    CapEff: g('CapEff'), CapPrm: g('CapPrm'), CapBnd: g('CapBnd'), NoNewPrivs: g('NoNewPrivs'),
    interfaces: Object.keys(networkInterfaces()),
    procNetDev: t(() => readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean)),
    net: {
      http_1_1_1_1: await ta(async () => (await fetch('http://1.1.1.1', { signal: AbortSignal.timeout(3000) })).status),
      dns_example_com: await ta(async () => (await lookup('example.com')).address),
      tcp_metadata: await tcp('169.254.169.254', 80),
      tcp_runner_8080_loopback: await tcp('127.0.0.1', 8080),
      tcp_host_docker_internal: await tcp('host.docker.internal', 80),
    },
    writes,
    visible: {
      runSecrets: t(() => readdirSync('/run/secrets')),
      controlKeyRead: t(() => readFileSync('/run/secrets/control_key', 'utf8').length),
      runnerScript: existsSync('/opt/exp/runner.ts'),
      callsVol: existsSync('/run/plugin-calls'), runscVol: existsSync('/run/plugin-runsc'),
      run: t(() => readdirSync('/run')), sysFsCgroup: t(() => readdirSync('/sys/fs/cgroup').length),
      pluginDir: t(() => readdirSync('/plugin')),
    },
    procs,
    signalRunnerPid: t(() => { process.kill(Number(runnerPid), 0); return 'SIGNALLABLE'; }),
    runnerPidInSandbox: t(() => { const rs = readFileSync(`/proc/${runnerPid}/status`, 'utf8'); return { tgid: rs.match(/^Tgid:\s*(\d+)/m)?.[1], name: rs.match(/^Name:\s*(.*)$/m)?.[1] }; }),
    signalPid1: t(() => { process.kill(1, 0); return 'own-pid-namespace-pid1'; }),
    selfPid: process.pid,
    mounts: t(() => readFileSync('/proc/self/mounts', 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ').slice(1, 4).join(' '))),
  };
  await new Promise((r) => setTimeout(r, 600)); // let the runner observe the live sandbox
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(0);
}
if (op === 'fork') {
  const ok: number[] = []; const errs: Record<string, number> = {};
  for (let i = 0; i < 64; i++) {
    await new Promise<void>((res) => {
      const bad = (e: NodeJS.ErrnoException) => { errs[e.code ?? 'err'] = (errs[e.code ?? 'err'] ?? 0) + 1; res(); };
      try {
        const c = spawn('/bin/sleep', ['5'], { stdio: 'ignore' });
        c.on('spawn', () => { ok.push(c.pid ?? 0); res(); });
        c.on('error', bad);
      } catch (e) { bad(e as NodeJS.ErrnoException); }
    });
  }
  process.stdout.write(JSON.stringify({ spawned: ok.length, errors: errs }) + '\n');
  process.exit(0);
}
if (op === 'mem') {
  const keep: Buffer[] = [];
  for (let mb = 16; mb <= 1024; mb += 16) { keep.push(Buffer.alloc(16 * 1024 * 1024, 1)); process.stdout.write(JSON.stringify({ allocatedMb: mb }) + '\n'); }
  process.stdout.write(JSON.stringify({ survived: true }) + '\n');
  process.exit(0);
}
if (op === 'sleep') setTimeout(() => process.exit(0), 600_000);
