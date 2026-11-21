// Long-running data sandboxes (spec 044 design 4.3–4.8, AC7–AC9). Declarative start per key (same spec = idempotent),
// re-validation of the launch definition and environment with core's rules, pinned addresses re-checked, credentials read
// by the runner and handed over through fd 3 only, one relay per registered data source, the OCI bundle deleted after
// start, the stdio bridge with echo checks. The runner never restarts a sandbox by itself: the server orders it.
// Spec 046: an HTTP server (`transport: 'http'`) runs in the same sandbox form with one extra read-only mount — the runner's
// own tunnel directory at /run/mcp — and is reached through the HTTP bridge; specs are checked strictly (unknown keys
// refused); the first termination reason (process exit, lost session, tunnel abuse) is kept (security L7).
import { createHash } from 'node:crypto';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deniedSet, pinsProblem, toolSignature } from '@guling/core';
import type { HashFn } from '@guling/crypto';
import { dataPlugins } from '@guling/core';
import { CredentialStore, pipePayload, wipe } from './credentials.ts';
import { dataDeleteArgs, dataKillArgs, dataRunArgs, dataSandboxSpec, hostsFileOf } from './oci.ts';
import { SourceRelay, type RelayDeps } from './relay.ts';
import { BridgeError, StdioBridge, type BridgedResult } from './stdio-bridge.ts';
import { HttpBridge } from './http-bridge.ts';
import { Tunnel } from './tunnel.ts';
import { outputDirOf } from './install.ts';

export const SANDBOX_KEY = /^sb-[a-z2-7]{20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export interface SandboxSpec {
  installId: string;
  tenantId: string;
  archiveSha256: string;
  server: string;
  rootPackage: string;
  launch: { runtime: 'node'; entry: string; args: string[]; cwd: string };
  env: Record<string, string>;
  sources: { index: number; hostname: string; port: number; pins: string[] }[];
  credentials: { env: string; ref: string }[];
  claimsKeys: Record<string, string>;
  /** Spec 046: absent = stdio (the server never sends either field for stdio, so their digests are unchanged). */
  transport?: 'stdio' | 'http';
  http?: { port: number; path: string };
}

/** Spec 046 AC11: the transports this runner supports (reported in /v1/state). */
export const SUPPORTED_TRANSPORTS: readonly ('stdio' | 'http')[] = ['stdio', 'http'];
export type ExitReason = 'process' | 'session-lost' | 'tunnel-abuse';
/** Reserved exit codes of the first termination reason other than a process exit (spec 046 design 4.5, 4.2). */
export const EXIT_SESSION_LOST = -2;
export const EXIT_TUNNEL_ABUSE = -3;

export type SandboxState = 'starting' | 'ready' | 'exited';
export interface SandboxView {
  sandboxKey: string;
  installId: string;
  archiveSha256: string;
  server: string;
  state: SandboxState;
  transport: 'stdio' | 'http';
  exitCode?: number;
  exitReason?: ExitReason;
  restarts: number;
  credentialLeaks: number;
  connections: number;
}

export type SandboxErrorCode = 'launch-invalid' | 'pins-invalid' | 'not-installed' | 'sandbox-exists' | 'capacity' | 'credential-unavailable' | 'start-failed' | 'tenant-mismatch' | 'not-found' | 'sandbox-not-ready';
export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Platform variables of every data sandbox (never declared by a plugin; design 4.3). */
export const PLATFORM_ENV: Readonly<Record<string, string>> = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', NODE_EXTRA_CA_CERTS: '/etc/guling/ds-ca.pem' };

const SPEC_KEYS = new Set(['installId', 'tenantId', 'archiveSha256', 'server', 'rootPackage', 'launch', 'env', 'sources', 'credentials', 'claimsKeys', 'transport', 'http']);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: unknown, keys: readonly string[]) => isObj(v) && Object.keys(v).every((k) => keys.includes(k));

/**
 * Re-validation of a spec with core's declaration rules (design 4.3): anything off is `launch-invalid`. Spec 046: strict —
 * an unknown key at any level is refused (stdio too); `http` exactly when `transport` is `http`, checked with core's rule.
 */
export function specProblem(spec: SandboxSpec, tenantId: string): SandboxErrorCode | undefined {
  if (spec === null || typeof spec !== 'object') return 'launch-invalid';
  if (Object.keys(spec).some((k) => !SPEC_KEYS.has(k))) return 'launch-invalid';
  if (spec.tenantId !== tenantId) return 'tenant-mismatch';
  if (spec.transport !== undefined && spec.transport !== 'stdio' && spec.transport !== 'http') return 'launch-invalid';
  if (spec.transport === 'http' ? dataPlugins.httpEndpointProblem(spec.http) !== undefined : spec.http !== undefined) return 'launch-invalid';
  if (!onlyKeys(spec.launch, ['runtime', 'entry', 'args', 'cwd'])) return 'launch-invalid';
  if (!Array.isArray(spec.sources) || spec.sources.some((x) => !onlyKeys(x, ['index', 'hostname', 'port', 'pins']) || !Array.isArray(x.pins) || x.pins.some((p) => typeof p !== 'string'))) return 'launch-invalid';
  if (!Array.isArray(spec.credentials) || spec.credentials.some((x) => !onlyKeys(x, ['env', 'ref']))) return 'launch-invalid';
  if (!isObj(spec.claimsKeys) || Object.values(spec.claimsKeys).some((v) => typeof v !== 'string')) return 'launch-invalid';
  if (!UUID.test(spec.installId) || !SHA.test(spec.archiveSha256) || !dataPlugins.SERVER_NAME.test(spec.server)) return 'launch-invalid';
  if (typeof spec.rootPackage !== 'string' || spec.rootPackage.length > 214 || !NPM.test(spec.rootPackage)) return 'launch-invalid';
  const l = spec.launch;
  if (l === null || typeof l !== 'object' || l.runtime !== 'node') return 'launch-invalid';
  const entry = dataPlugins.normalizeInPackage(l.entry);
  if (entry === undefined || entry === '' || dataPlugins.normalizeInPackage(l.cwd) === undefined) return 'launch-invalid';
  if (!Array.isArray(l.args) || l.args.length > 32 || l.args.some((a) => typeof a !== 'string' || Buffer.byteLength(a) > 256 || a.includes('\0') || ((a.includes('/') || a.startsWith('.')) && dataPlugins.normalizeInPackage(a) === undefined))) return 'launch-invalid';
  const credEnvs = (spec.credentials ?? []).map((c) => c.env);
  if (!Array.isArray(spec.credentials) || spec.credentials.length > 8 || spec.credentials.some((c) => typeof c.env !== 'string' || !ENV_NAME.test(c.env) || dataPlugins.isProtectedEnv(c.env) || typeof c.ref !== 'string')) return 'launch-invalid';
  if (new Set(credEnvs).size !== credEnvs.length) return 'launch-invalid';
  if (spec.env === null || typeof spec.env !== 'object' || Object.keys(spec.env).length > 64) return 'launch-invalid';
  for (const [k, v] of Object.entries(spec.env)) {
    if (!ENV_NAME.test(k) || dataPlugins.isProtectedEnv(k, credEnvs)) return 'launch-invalid';
    if (typeof v !== 'string' || Buffer.byteLength(v) > 512 || v.includes('\0') || v.includes('${')) return 'launch-invalid';
  }
  if (!Array.isArray(spec.sources) || spec.sources.length > 8) return 'launch-invalid';
  const indexes = new Set<number>();
  for (const s of spec.sources) {
    if (!Number.isInteger(s.index) || s.index < 0 || s.index > 7 || indexes.has(s.index)) return 'launch-invalid';
    indexes.add(s.index);
    if (typeof s.hostname !== 'string' || s.hostname.length > 253 || !HOST.test(s.hostname) || !dataPlugins.validHostname(s.hostname)) return 'launch-invalid';
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return 'launch-invalid';
  }
  if (spec.claimsKeys === null || typeof spec.claimsKeys !== 'object' || Object.keys(spec.claimsKeys).length > 2) return 'launch-invalid';
  return undefined;
}

const canonical = (v: unknown): unknown => (Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).toSorted().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : v);
/** Digest of a spec (same spec → idempotent start). */
export const specDigest = (spec: SandboxSpec): string => createHash('sha256').update(JSON.stringify(canonical(spec))).digest('hex');

export interface SandboxDeps {
  tenantId: string;
  /** The deployment suite's hash of observed tool signatures (spec 021 table A A7); default intl SHA-256. */
  toolHash?: HashFn;
  /** Install outputs root (`<root>/<sha>/out`). */
  installRoot: string;
  /** Per-sandbox working dirs (sockets, hosts file, bundle) on tmpfs. */
  workRoot: string;
  runscRoot: string;
  caFile: string;
  maxSandboxes: number;
  concurrency: number;
  callTimeoutMs: number;
  credentials: CredentialStore;
  relay: Omit<RelayDeps, 'log'>;
  spawn(file: string, args: string[], options: SpawnOptions): ChildProcess;
  /** Wraps runsc argv (e.g. `choom -n 1000 -- runsc …`); returns the command and its argv. */
  command(args: string[]): { file: string; args: string[] };
  runsc(args: string[]): Promise<unknown>;
  installed(sha: string): boolean;
  log: (event: string, data?: Record<string, unknown>) => void;
  newId?: () => string;
}

interface Running {
  key: string;
  spec: SandboxSpec;
  digest: string;
  id: string;
  state: SandboxState;
  exitCode?: number;
  restarts: number;
  credentialLeaks: number;
  exitReason?: ExitReason;
  child?: ChildProcess;
  bridge?: StdioBridge | HttpBridge;
  tunnel?: Tunnel;
  relays: SourceRelay[];
  secrets: Map<string, Buffer>;
  counter: { open: number };
}

export class SandboxManager {
  private readonly d: SandboxDeps;
  private readonly sandboxes = new Map<string, Running>();

  constructor(d: SandboxDeps) {
    this.d = d;
  }

  views(): SandboxView[] {
    return [...this.sandboxes.values()].map((r) => this.view(r));
  }

  view(r: Running): SandboxView {
    return { sandboxKey: r.key, installId: r.spec.installId, archiveSha256: r.spec.archiveSha256, server: r.spec.server, state: r.state, transport: r.spec.transport ?? 'stdio', ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), ...(r.exitReason === undefined ? {} : { exitReason: r.exitReason }), restarts: r.restarts, credentialLeaks: r.credentialLeaks, connections: r.relays.reduce((n, x) => n + x.connections, 0) };
  }

  get(key: string): SandboxView | undefined {
    const r = this.sandboxes.get(key);
    return r === undefined ? undefined : this.view(r);
  }

  /** Declarative start (design 4.3). */
  async put(key: string, spec: SandboxSpec): Promise<SandboxView> {
    if (!SANDBOX_KEY.test(key)) throw new SandboxError('launch-invalid');
    const problem = specProblem(spec, this.d.tenantId);
    if (problem !== undefined) throw new SandboxError(problem);
    const digest = specDigest(spec);
    const existing = this.sandboxes.get(key);
    if (existing !== undefined && existing.state !== 'exited') {
      if (existing.digest !== digest) throw new SandboxError('sandbox-exists');
      return this.view(existing);
    }
    if (!this.d.installed(spec.archiveSha256)) throw new SandboxError('not-installed');
    const live = this.d.relay.interfaces();
    const denied = deniedSet(this.d.relay.deployment, live.addresses, live.controlSubnets);
    if (spec.sources.some((s) => pinsProblem(s.pins, denied) !== undefined)) throw new SandboxError('pins-invalid');
    const active = [...this.sandboxes.values()].filter((r) => r.state !== 'exited').length;
    if (existing === undefined && active >= this.d.maxSandboxes) throw new SandboxError('capacity');
    let secrets: Map<string, Buffer>;
    try {
      secrets = await this.d.credentials.load(spec.credentials);
    } catch {
      throw new SandboxError('credential-unavailable');
    }
    if (existing !== undefined) await this.teardown(existing);
    const r: Running = { key, spec, digest, id: (this.d.newId ?? (() => dataPlugins.dataSandboxIdOf(key)))(), state: 'starting', restarts: (existing?.restarts ?? -1) + 1, credentialLeaks: existing?.credentialLeaks ?? 0, relays: [], secrets, counter: { open: 0 } };
    this.sandboxes.set(key, r);
    try {
      await this.start(r);
      // A sandbox terminated while starting (spec 046: tunnel abuse) never becomes ready.
      if (r.state === 'exited' || r.exitReason !== undefined) throw new SandboxError('start-failed');
      r.state = 'ready';
      this.d.log('data.sandbox-ready', { sandboxKey: key, server: spec.server });
      return this.view(r);
    } catch (error) {
      await this.teardown(r);
      r.state = 'exited';
      this.d.log('data.sandbox-start-failed', { sandboxKey: key, code: error instanceof SandboxError ? error.code : 'start-failed' });
      throw error instanceof SandboxError ? error : new SandboxError('start-failed');
    }
  }

  private async start(r: Running): Promise<void> {
    const work = join(this.d.workRoot, r.key);
    rmSync(work, { recursive: true, force: true });
    const sockets = join(work, 'ds');
    mkdirSync(sockets, { recursive: true, mode: 0o755 });
    const hosts = join(work, 'hosts');
    writeFileSync(hosts, hostsFileOf(r.spec.sources), { mode: 0o444 });
    for (const s of r.spec.sources) {
      const relay = new SourceRelay(join(sockets, `${s.index}.sock`), s.pins, s.port, r.counter, { ...this.d.relay, log: this.d.log });
      await relay.listen();
      r.relays.push(relay);
    }
    // Spec 046: the HTTP server's tunnel — the runner's own listener in this sandbox's working directory (read-only at /run/mcp).
    const http = r.spec.transport === 'http' ? r.spec.http! : undefined;
    const tunnelDir = http === undefined ? undefined : join(work, 'mcp');
    if (tunnelDir !== undefined) {
      r.tunnel = new Tunnel(join(tunnelDir, 't.sock'), { maxIdle: this.d.concurrency + 2, log: (event, data) => this.d.log(event, { sandboxKey: r.key, ...data }), onAbuse: () => this.terminate(r, 'tunnel-abuse') });
      await r.tunnel.listen();
    }
    const bundle = join(work, 'bundle');
    mkdirSync(bundle, { mode: 0o700 });
    const env = {
      ...PLATFORM_ENV,
      ...r.spec.env,
      GULING_CLAIMS_KEYS: JSON.stringify(r.spec.claimsKeys),
      GULING_DS_FORWARDS: JSON.stringify(r.spec.sources.map((s) => ({ index: s.index, port: dataPlugins.sandboxPortOf(s.port) }))),
      // stdio: no `mode` key (byte-for-byte as before, spec 046 AC14).
      GULING_LAUNCH: JSON.stringify({ entry: r.spec.launch.entry, args: r.spec.launch.args, cwd: r.spec.launch.cwd, rootPackage: r.spec.rootPackage, ...(http === undefined ? {} : { mode: 'http', port: http.port }) }),
      ...(http === undefined ? {} : { GULING_TUNNEL_IDLE: String(this.d.concurrency + 1) }),
    };
    writeFileSync(join(bundle, 'config.json'), JSON.stringify(dataSandboxSpec(r.id, { env, mounts: { pkgDir: outputDirOf(this.d.installRoot, r.spec.archiveSha256), hostsFile: hosts, socketDir: sockets, caFile: this.d.caFile, ...(tunnelDir === undefined ? {} : { tunnelDir }) } })), { mode: 0o600 });
    const cmd = this.d.command(dataRunArgs(this.d.runscRoot, bundle, r.id, true));
    // stdin / stdout: the MCP stdio; stderr discarded (never stored); fd 3: the credential pipe (written once, closed).
    const child = this.d.spawn(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'ignore', 'pipe'], env: {}, cwd: '/' });
    r.child = child;
    const pipe = child.stdio[3] as NodeJS.WritableStream | null;
    pipe?.on('error', () => undefined);
    pipe?.end(pipePayload(r.secrets));
    child.stdin?.on('error', () => undefined);
    child.on('exit', (code) => {
      // Security L7: only the first termination reason and code are recorded; a later runsc exit only tears down.
      if (r.exitReason === undefined) {
        r.exitReason = 'process';
        r.exitCode = code ?? -1;
      }
      r.state = 'exited';
      r.bridge?.close();
      this.d.log('data.sandbox-exited', { sandboxKey: r.key, exit: code });
      void this.teardown(r);
    });
    if (http === undefined) {
      r.bridge = new StdioBridge(
        { write: (line) => child.stdin?.write(line) ?? false, onData: (l) => child.stdout?.on('data', l), onClose: (l) => child.on('exit', l) },
        { secrets: () => [...r.secrets.values()], concurrency: this.d.concurrency, timeoutMs: this.d.callTimeoutMs, onLeak: (where) => this.leak(r, where) },
      );
    } else {
      // stdout is not a protocol channel in HTTP mode: read and discarded (never stored).
      child.stdout?.resume();
      r.bridge = new HttpBridge({
        tunnel: r.tunnel!, endpoint: http, secrets: () => [...r.secrets.values()], concurrency: this.d.concurrency, timeoutMs: this.d.callTimeoutMs,
        onLeak: (where) => this.leak(r, where), onSessionLost: () => this.terminate(r, 'session-lost'), log: (event, data) => this.d.log(event, { sandboxKey: r.key, ...data }),
      });
    }
    await r.bridge.initialize(20_000);
    // Security M1: the OCI bundle (env, mounts) is not kept once the sandbox runs.
    rmSync(bundle, { recursive: true, force: true });
  }

  /** Spec 046: a lost session or tunnel abuse stops the sandbox like a process exit (the server restarts it with backoff). */
  private terminate(r: Running, reason: 'session-lost' | 'tunnel-abuse'): void {
    if (r.exitReason !== undefined) return;
    r.exitReason = reason;
    r.exitCode = reason === 'session-lost' ? EXIT_SESSION_LOST : EXIT_TUNNEL_ABUSE;
    r.state = 'exited';
    r.bridge?.close();
    this.d.log('data.sandbox-exited', { sandboxKey: r.key, reason });
    void this.teardown(r);
  }

  private leak(r: Running, where: string): void {
    r.credentialLeaks++;
    this.d.log('data.credential-leak', { sandboxKey: r.key, where });
  }

  private async teardown(r: Running): Promise<void> {
    r.bridge?.close();
    await this.d.runsc(dataKillArgs(this.d.runscRoot, r.id)).catch(() => undefined);
    await this.d.runsc(dataDeleteArgs(this.d.runscRoot, r.id)).catch(() => undefined);
    for (const relay of r.relays.splice(0)) await relay.close().catch(() => undefined);
    await r.tunnel?.close().catch(() => undefined);
    wipe(r.secrets);
    rmSync(join(this.d.workRoot, r.key), { recursive: true, force: true });
  }

  async stop(key: string): Promise<void> {
    const r = this.sandboxes.get(key);
    if (r === undefined) return;
    this.sandboxes.delete(key);
    r.state = 'exited';
    await this.teardown(r);
  }

  async stopAll(): Promise<void> {
    for (const key of Array.from(this.sandboxes.keys())) await this.stop(key);
  }

  setPins(key: string, sources: readonly { index: number; pins: string[] }[]): void {
    const r = this.sandboxes.get(key);
    if (r === undefined) throw new SandboxError('not-found');
    const live = this.d.relay.interfaces();
    const denied = deniedSet(this.d.relay.deployment, live.addresses, live.controlSubnets);
    if (sources.some((s) => pinsProblem(s.pins, denied) !== undefined)) throw new SandboxError('pins-invalid');
    for (const s of sources) {
      const relay = r.relays.find((x) => x.path.endsWith(`/${s.index}.sock`));
      if (relay === undefined) throw new SandboxError('pins-invalid');
      relay.setPins(s.pins);
    }
  }

  private ready(key: string): Running {
    const r = this.sandboxes.get(key);
    if (r === undefined) throw new SandboxError('not-found');
    if (r.state !== 'ready' || r.bridge === undefined) throw new SandboxError('sandbox-not-ready');
    return r;
  }

  installOf(key: string): string | undefined {
    return this.sandboxes.get(key)?.spec.installId;
  }

  async tools(key: string): Promise<{ name: string; description?: string; inputSchema?: unknown; signatureSha256: string; tooLarge: boolean }[]> {
    const r = this.ready(key);
    const list = await r.bridge!.listTools();
    return list.map((t) => {
      const tooLarge = Buffer.byteLength(t.description ?? '') > 2048 || Buffer.byteLength(JSON.stringify(t.inputSchema ?? {})) > 16 * 1024;
      return { name: t.name, ...(tooLarge ? {} : { ...(t.description === undefined ? {} : { description: t.description }), ...(t.inputSchema === undefined ? {} : { inputSchema: t.inputSchema }) }), signatureSha256: toolSignature(t, this.d.toolHash), tooLarge };
    });
  }

  async call(key: string, tool: string, args: Record<string, unknown>, claims?: string): Promise<BridgedResult> {
    const r = this.ready(key);
    return r.bridge!.call(tool, args, claims);
  }
}

export { BridgeError };
