// Composition root of the data runner (RUNNER_CLASS=data; spec 044 design 4.1). Same image, container settings and
// supervisor as the plugin runner (ADR-0043): hardening self-check, cgroup delegation (per-sandbox children under
// `guling-data/`), then the HTTPS API on the control network address only. Never runs DSH, never unpacks an archive.
//
//   RUNNER_CLASS=data RUNNER_ID=<id> RUNNER_TENANT_ID=<uuid> DATA_RUNNER_LISTEN=<ip>:8443 GULING_DEPLOYMENT=<form>
//   DATA_TLS_CERT_FILE DATA_TLS_KEY_FILE DATA_TLS_CA_FILE [DATA_CALL_PUBLIC_KEY_FILE=/run/secrets/bus_public_key] [DATA_CALL_KID=data-plane]
//   DATA_SOURCE_CA_FILE [RUNNER_KEY_FILE=/run/secrets/control_key] OPENBAO_* (its own AppRole) [DATA_DNS_SERVERS]
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceTokenSignerFromPem, suiteFromEnv, type CryptoSuite, type ServiceTokenSigner } from '@guling/crypto';
import { CGROUP_ROOT, checkHardening, delegateCgroups, PLUGIN_LAYOUT, RUNSC_PATH, CHOOM_PATH, SANDBOX_OOM_SCORE_ADJ } from '@guling/gvisor';
import { connectSecrets } from '@guling/secrets';
import { EXIT_CONFIG, parseKeyCheckMode, readKeyFile } from '../keyfile.ts';
import { DataApi, createDataApiServer, dnsResolver } from './api.ts';
import { DataConfigError, parseDataRunnerConfig } from './config.ts';
import { CredentialStore } from './credentials.ts';
import { Installer } from './install.ts';
import { readInterfaces } from './interfaces.ts';
import { DATA_ROOTFS, DATA_SANDBOX_PARENT } from './oci.ts';
import { SandboxManager } from './sandboxes.ts';
import { stageSourceCa } from './source-ca.ts';

const env = process.env;
// Logs never carry tool arguments, results, error texts, stdout or credentials (design 4.4).
const log = (event: string, data: Record<string, unknown> = {}) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...data })}\n`);
const fatal = (message: string): never => {
  console.error(JSON.stringify({ level: 'fatal', event: 'data-runner.config-invalid', message }));
  process.exit(EXIT_CONFIG);
};

// Spec 021 AC18 (NFR-SEC-003): the suite before any key is read or any listener exists; step 4.3c part 1 refuses
// GULING_CRYPTO=sm (crypto.sm-not-enabled), any other unknown value refuses too.
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (e) {
  console.error(JSON.stringify({ level: 'fatal', event: (e as { code?: string }).code ?? 'crypto-suite-unknown', message: (e as Error).message }));
  process.exit(EXIT_CONFIG);
}
let config: ReturnType<typeof parseDataRunnerConfig>;
try {
  config = parseDataRunnerConfig(env);
} catch (e) {
  fatal(e instanceof DataConfigError ? e.message : 'configuration invalid');
}
const cfg = config!;
let controlKey: Buffer;
let verifier: ServiceTokenSigner;
let tls: { cert: string; key: string; ca: string };
try {
  controlKey = readKeyFile(env.RUNNER_KEY_FILE ?? '/run/secrets/control_key', parseKeyCheckMode(env.RUNNER_KEY_CHECK));
  // Call tokens are signed with the data plane's service-token key (kid data-plane); claims tokens use another key and kid.
  // Spec 021 table A A3: the data plane's call tokens are verified with the suite's algorithm only (EdDSA intl).
  verifier = serviceTokenSignerFromPem(suite!, env.DATA_CALL_KID ?? 'data-plane', undefined, readFileSync(env.DATA_CALL_PUBLIC_KEY_FILE ?? '/run/secrets/bus_public_key', 'utf8'));
  tls = { cert: readFileSync(env.DATA_TLS_CERT_FILE ?? '/run/secrets/tls.crt', 'utf8'), key: readFileSync(env.DATA_TLS_KEY_FILE ?? '/run/secrets/tls.key', 'utf8'), ca: readFileSync(env.DATA_TLS_CA_FILE ?? '/run/secrets/ca.crt', 'utf8') };
} catch {
  fatal('keys or certificates unreadable');
}
const secrets = await connectSecrets(env, (e) => log(String(e.event ?? 'secrets'), { level: e.level, category: e.category }));

const runsc = (args: string[]) =>
  new Promise<{ code: number | null; stdout: string }>((resolve) => {
    execFile(RUNSC_PATH, args, { timeout: 10_000, env: {}, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout: String(stdout) }));
  });
const command = (args: string[]) => ({ file: CHOOM_PATH, args: ['-n', String(SANDBOX_OOM_SCORE_ADJ), '--', RUNSC_PATH, ...args] });
const dirs = { install: join(cfg.dataDir, 'installs'), work: join(cfg.dataDir, 'work'), runsc: join(cfg.dataDir, 'runsc') };
for (const d of Object.values(dirs)) {
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true, mode: 0o755 });
}
const interfaces = () => readInterfaces(cfg.listenHost);

let sandboxStatus: 'gvisor' | 'unavailable' | 'pending' = 'pending';
const installer = new Installer({
  root: dirs.install,
  runscRoot: dirs.runsc,
  timeoutMs: cfg.installTimeoutMs,
  runsc,
  log,
  runSandbox: (args, timeoutMs) =>
    new Promise((resolve) => {
      const cmd = command(args);
      const child = spawn(cmd.file, cmd.args, { stdio: ['ignore', 'pipe', 'ignore'], env: {}, cwd: '/' });
      let stdout = '';
      let timedOut = false;
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < 64 * 1024) stdout += d.toString('utf8');
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, timedOut });
      });
      child.on('error', () => resolve({ code: null, stdout: '', timedOut: false }));
    }),
});
// Security review L9: the sandboxes bind-mount the runner's own 0644 copy; the secret itself stays 0600.
let sourceCa = '';
try {
  sourceCa = stageSourceCa(env.DATA_SOURCE_CA_FILE ?? '/run/secrets/ds-ca.pem', cfg.dataDir);
} catch {
  fatal('data source CA bundle unreadable or invalid');
}
const sandboxes = new SandboxManager({
  tenantId: cfg.tenantId,
  toolHash: suite!.hash,
  installRoot: dirs.install,
  workRoot: dirs.work,
  runscRoot: dirs.runsc,
  caFile: sourceCa,
  maxSandboxes: cfg.maxSandboxes,
  concurrency: cfg.concurrency,
  callTimeoutMs: cfg.callTimeoutMs,
  credentials: new CredentialStore({ read: (mount, path, field) => secrets.read(mount, path, field) }, cfg.tenantId),
  relay: { deployment: cfg.deniedDeployment, interfaces: () => {
    const i = interfaces();
    return { addresses: i.addresses, controlSubnets: i.controlSubnets };
  } },
  spawn,
  command,
  runsc,
  installed: (sha) => installer.installed(sha) !== undefined,
  log,
});

const exit = (reason: string) => {
  log('data-runner.exit', { reason });
  void sandboxes.stopAll().finally(() => {
    rmSync(dirs.install, { recursive: true, force: true });
    process.exit(reason === 'recycle' || reason === 'sigterm' ? 0 : 1);
  });
};

// Hardening, delegation (children under guling-data/), runsc version against the image's lock.
try {
  const hardening = await checkHardening({
    readStatus: () => readFileSync('/proc/self/status', 'utf8'),
    runCanary: () => new Promise((resolve) => execFile('/usr/local/bin/seccomp-canary', [], { timeout: 5_000, env: {} }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout: String(stdout) }))),
  });
  const delegation = hardening.ok
    ? delegateCgroups({
        remountReadWrite: (root) => void execFileSync('mount', ['-o', 'remount,rw,nosuid,nodev,noexec', root], { stdio: 'ignore', env: {} }),
        mountInfo: () => readFileSync('/proc/self/mountinfo', 'utf8'),
        readFile: (path) => readFileSync(path, 'utf8'),
        writeFile: (path, data) => writeFileSync(path, data),
        mkdir: (path) => mkdirSync(path, { recursive: true }),
      }, CGROUP_ROOT, cfg.rootLimits, { ...PLUGIN_LAYOUT, parent: DATA_SANDBOX_PARENT })
    : { ok: false as const, reason: 'hardening' };
  const manifest = JSON.parse(readFileSync('/opt/data-sandbox/manifest.json', 'utf8')) as { gvisorVersion: string; rootfs: string };
  const version = (await runsc(['--version'])).stdout.split('\n')[0] ?? '';
  const ok = hardening.ok && delegation.ok && version === `runsc version ${manifest.gvisorVersion}` && manifest.rootfs === DATA_ROOTFS;
  sandboxStatus = ok ? 'gvisor' : 'unavailable';
  if (!ok) log('data-runner.unavailable', { hardening: hardening.ok, delegation: delegation.ok });
} catch (error) {
  sandboxStatus = 'unavailable';
  log('data-runner.unavailable', { code: (error as NodeJS.ErrnoException).code ?? 'error' });
}

const api = new DataApi({
  runnerId: cfg.runnerId,
  tenantId: cfg.tenantId,
  bootNonce: randomBytes(16).toString('hex'),
  sandboxStatus: () => sandboxStatus,
  controlKey: controlKey!,
  verifier: verifier!,
  installer,
  sandboxes,
  interfaces,
  resolve: dnsResolver(cfg.dnsServers),
  recycle: () => exit('recycle'),
  log,
});
const server = createDataApiServer(api, tls!);
// Security M6: bound to the control network address only (DATA_RUNNER_LISTEN), never 0.0.0.0.
server.listen(cfg.listenPort, cfg.listenHost, () => log('data-runner.ready', { runnerId: cfg.runnerId, sandbox: sandboxStatus }));
server.on('error', () => exit('listen-failed'));
process.on('SIGTERM', () => exit('sigterm'));
process.on('SIGINT', () => exit('sigterm'));
