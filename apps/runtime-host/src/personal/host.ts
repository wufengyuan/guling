// Personal host process (spec 039 design 3.5): uid 10010, no capabilities. Serves the control API (authenticated with
// this host's own secret), holds the stamp key it generated at start, runs the relays and bridges each sandbox's stdio
// (descriptors received from the launcher) to the server over the existing WebSocket. Everything privileged is a typed
// request to the launcher.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Agent } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { INTL, type CryptoSuite } from '@guling/crypto';
import { newStampKey, type StampKey } from '@guling/relay-stamp';
import { LauncherError, parseCreateParams, parseInstructionFiles, parseProfileMount, type CreateParams, type LauncherErrorCode } from '../launcher-protocol.ts';
import { InstanceRelays, type UpstreamTarget } from '../relay/relay.ts';
import { APP_METHODS, APP_PATH, AppTunnel, AppTunnelError } from '../relay/app-tunnel.ts';
import { DP_UPSTREAM, MODEL_UPSTREAM, PKG_UPSTREAM } from '../relay/upstreams.ts';
import type { InitEvent, LauncherLink, SandboxStdio } from './link.ts';

export interface PersonalHostConfig {
  /** The deployment suite (spec 021 table A A1: the stamp key's algorithm); the entry point refuses sm (part 1). Default intl. */
  suite?: CryptoSuite;
  link: LauncherLink;
  init: InitEvent;
  /** `/var/lib/guling/p` (the host reads nothing there; it only creates its sockets in each `up/`). */
  root: string;
  upstreams: { model: { url: string; servername?: string }; dp: { url: string; servername?: string }; pkg?: { url: string; servername?: string } };
  port?: number;
  host?: string;
  log?: (e: Record<string, unknown>) => void;
  connMax?: number;
  /** Spec 044 (security L3): RELAY_DP_RPM_PER_INSTANCE (default 600). */
  dpRpm?: number;
  maxBufferedBytes?: number;
  /** `POST /host/recycle` accepted: called after the response (main exits; the launcher then exits 70). */
  onRecycle?: () => void;
  /** Tests: plain-text upstreams are never accepted; this only swaps the agent factory. */
  agentFor?: (tls: InitEvent['tls']) => Agent;
  /**
   * Spec 041: an intake host serves only `/intake/*` (and health); it has no relay upstream. Spec 043 AC2: a
   * `personal-nonprod` host runs authoring instances only, whose relays add `pkg` (the author view, `vk: author`).
   */
  hostClass?: 'personal' | 'personal-nonprod' | 'intake';
}

interface Inst {
  id: string;
  params: CreateParams;
  startedAt: string;
  gen: number;
  attachTokenHash: Buffer;
  stdin: Socket;
  stdout: Socket;
  socket?: WebSocket;
  buffer: Buffer[];
  buffered: number;
  exit?: { code: number | null; signal: string | null };
  relays?: InstanceRelays;
  /** Spec 051: the app tunnel (plugin Host routes inside the sandbox), same lifetime as the relays. */
  apps?: AppTunnel;
}

export interface PersonalHost {
  url: string;
  port: number;
  stampKey: StampKey;
  close(): Promise<void>;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();
/** Spec 051: app-http caps (request envelope: 16 MiB body as base64 plus headroom; response body; whole exchange). */
const APP_HTTP_BODY_MAX = 23 * 1024 * 1024;
const APP_RESPONSE_MAX = 32 * 1024 * 1024;
const APP_TIMEOUT_MS = 60_000;
const equalSecret = (given: string | undefined, expected: Buffer) => given !== undefined && timingSafeEqual(sha256(given), expected);

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) return void res.writeHead(status).end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 2_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new LauncherError('launch-invalid', 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new LauncherError('launch-invalid', 'invalid JSON');
  }
}

const STATUS: Record<LauncherErrorCode, number> = {
  'launch-invalid': 400, 'instruction-path-invalid': 400, 'host-pinned-elsewhere': 409, 'already-pinned': 409, 'host-not-empty': 409, exists: 409,
  'sandbox-unavailable': 503, 'data-budget-exceeded': 507, capacity: 429, 'not-found': 404, internal: 500,
  'instance-running': 409, 'generation-missing': 409, 'generation-mounted': 409, 'generation-not-prepared': 409, 'mount-type-mismatch': 422,
  'verify-timeout': 422, 'workspace-op-failed': 422, 'workspace-ops-busy': 429,
  'build-failed': 422, 'intake-host': 409, 'intake-busy': 503, 'intake-failed': 422, 'instance-class': 409, 'pack-failed': 422,
};
const MESSAGES: Partial<Record<LauncherErrorCode, string>> = {
  'launch-invalid': '启动参数无效', 'instruction-path-invalid': '说明文件路径无效', 'host-pinned-elsewhere': '宿主未固定给该租户', 'already-pinned': '宿主已固定',
  'host-not-empty': '宿主上仍有实例或保留数据', 'sandbox-unavailable': '沙箱不可用', 'data-budget-exceeded': '宿主数据预算不足', capacity: '实例数已达上限', 'not-found': '实例不存在',
};
const fail = (res: ServerResponse, error: unknown) => {
  const e = error instanceof LauncherError ? error : new LauncherError('internal', 'internal');
  // Spec 041: an intake failure answers with its reason code only (the launcher's message is that code).
  if (e.code === 'intake-failed') return send(res, 422, { code: /^[a-z][a-z0-9-]{1,48}$/.test(e.message) ? e.message : 'intake-crash', message: '入库检查失败' });
  send(res, STATUS[e.code], { code: e.code, message: MESSAGES[e.code] ?? '内部错误' });
};

/** `PersonalLaunch` (API) → launcher `create` parameters; `kernelVersion` is checked by the server, not here. */
export function toCreateParams(body: unknown, id?: string): CreateParams {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new LauncherError('launch-invalid', 'invalid body');
  const { instanceId, kernelVersion, ...rest } = body as Record<string, unknown>;
  if (typeof kernelVersion !== 'string' || kernelVersion.length > 64) throw new LauncherError('launch-invalid', 'invalid kernelVersion');
  if (id !== undefined && instanceId !== id) throw new LauncherError('launch-invalid', 'instance id mismatch');
  return parseCreateParams({ id: instanceId, ...rest });
}

export async function startPersonalHost(cfg: PersonalHostConfig): Promise<PersonalHost> {
  const { link, init } = cfg;
  if (init.hostSecret.length < 16) throw new Error('host secret too short');
  const secretHash = sha256(init.hostSecret);
  const log = cfg.log ?? ((e: Record<string, unknown>) => console.log(JSON.stringify(e)));
  const bootNonce = randomBytes(16).toString('hex');
  const stampKey = newStampKey(cfg.suite ?? INTL);
  const agent = cfg.agentFor?.(init.tls) ?? new Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, ca: init.tls.ca, cert: init.tls.cert, key: init.tls.key, minVersion: 'TLSv1.3', rejectUnauthorized: true });
  const target = (rule: typeof MODEL_UPSTREAM, u: { url: string; servername?: string }): UpstreamTarget => {
    const url = new URL(u.url);
    return { rule, url, servername: u.servername ?? url.hostname, agent };
  };
  const upstreams = [target(MODEL_UPSTREAM, cfg.upstreams.model), target(DP_UPSTREAM, cfg.upstreams.dp)];
  const instances = new Map<string, Inst>();
  let pinnedTenant: string | null = null;
  let recycling = false;
  const maxBuffered = cfg.maxBufferedBytes ?? 4 * 1024 * 1024;

  link.onExit = (id, gen, code, signal) => {
    const inst = instances.get(id);
    if (inst === undefined || inst.gen !== gen) return;
    inst.exit = { code, signal };
    log({ msg: 'instance exited', instanceId: id, code, signal });
    inst.socket?.close(4000, JSON.stringify(inst.exit));
  };

  const hostClass = cfg.hostClass ?? 'personal';
  /** Spec 044 AC10: per instance, the exact data mount paths the server handed over (replaced whole on every PUT). */
  const dataMounts = new Map<string, string[]>();
  const ensureRelays = async (inst: Inst) => {
    if (inst.relays !== undefined) return;
    if (pinnedTenant === null) throw new LauncherError('host-pinned-elsewhere', 'not pinned');
    // Spec 043 AC2 / AC5: an authoring instance's upstreams are model, dp and pkg (its author view, `vk: author`).
    const authoring = inst.params.instanceClass === 'authoring';
    if (authoring && cfg.upstreams.pkg === undefined) throw new LauncherError('sandbox-unavailable', 'package source upstream not configured');
    const relays = new InstanceRelays({ hostId: init.hostId, tenantId: pinnedTenant, instanceId: inst.id, upDir: join(cfg.root, inst.id, 'up'), key: stampKey, upstreams: authoring ? [...upstreams, target(PKG_UPSTREAM, cfg.upstreams.pkg!)] : upstreams, ...(authoring ? { view: { vk: 'author' as const } } : {}), log, ...(cfg.connMax === undefined ? {} : { connMax: cfg.connMax }),
      // Spec 044 AC10: the exact data mount paths of a personal instance (never an authoring one) and the dp rate limit.
      dataMountPaths: () => (authoring ? [] : (dataMounts.get(inst.id) ?? [])), ...(cfg.dpRpm === undefined ? {} : { dpRpm: cfg.dpRpm }) });
    await relays.start();
    inst.relays = relays;
    // Spec 051: `up/app.sock` exists before the sandbox starts; the forwarder dials it only when present.
    const apps = new AppTunnel({ path: join(cfg.root, inst.id, 'up', 'app.sock'), log });
    try {
      await apps.start();
    } catch (error) {
      await relays.close();
      inst.relays = undefined;
      throw error;
    }
    inst.apps = apps;
  };
  const closeRelays = async (inst: Inst) => {
    await inst.relays?.close();
    inst.relays = undefined;
    await inst.apps?.close();
    inst.apps = undefined;
  };

  const attachStdio = (inst: Inst, s: SandboxStdio) => {
    inst.gen = s.gen;
    inst.stdin = s.stdin;
    inst.stdout = s.stdout;
    inst.exit = undefined;
    inst.buffer = [];
    inst.buffered = 0;
    inst.startedAt = new Date().toISOString();
    s.stdin.on('error', () => undefined);
    s.stdout.on('error', () => undefined);
    s.stdout.on('data', (chunk: Buffer) => {
      if (inst.stdout !== s.stdout) return;
      if (inst.socket?.readyState === 1) inst.socket.send(chunk);
      else {
        inst.buffer.push(chunk);
        inst.buffered += chunk.length;
        if (inst.buffered > maxBuffered) {
          log({ level: 'warn', msg: 'instance output buffer exceeded', instanceId: inst.id });
          inst.buffer = [];
          inst.buffered = 0;
          void link.stop(inst.id, true).catch(() => undefined);
        }
      }
    });
  };

  const newToken = (inst: Inst) => {
    const token = randomBytes(32).toString('base64url');
    inst.attachTokenHash = sha256(token);
    return token;
  };

  const ops = new Map<string, Promise<unknown>>();
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const run = (ops.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    ops.set(id, tail);
    return run;
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://host');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        const h = await link.health().catch(() => undefined);
        if (h === undefined) return send(res, 503, { ok: false, class: hostClass, bootNonce, instances: 0 });
        pinnedTenant = h.pinnedTenant;
        // Security review L1: the pinned tenant and the stamp key only for the authenticated caller (the server).
        const a = req.headers.authorization;
        const authed = a !== undefined && a.startsWith('Bearer ') && equalSecret(a.slice(7), secretHash);
        return send(res, 200, { ok: true, class: hostClass, bootNonce, instances: h.instances, sandbox: h.sandbox, form: h.form, checks: h.checks, draining: h.draining, dataBudget: h.dataBudget, ...(authed ? { pinnedTenant: h.pinnedTenant, stampKeyId: stampKey.keyId, stampPublicKey: stampKey.publicKeyPem } : {}) });
      }
      const auth = req.headers.authorization;
      if (auth === undefined || !auth.startsWith('Bearer ') || !equalSecret(auth.slice(7), secretHash)) return send(res, 401, { code: 'unauthorized', message: '未认证' });
      if (recycling) return send(res, 503, { code: 'recycling', message: '宿主正在重启' });

      if (req.method === 'POST' && url.pathname === '/host/recycle') {
        const h = await link.health();
        if (h.instances > 0) return send(res, 409, { code: 'instances-running', message: '宿主上仍有实例或保留数据' });
        recycling = true;
        log({ msg: 'host recycling', hostClass: 'personal', bootNonce });
        res.once('finish', () => setImmediate(() => (cfg.onRecycle ?? (() => process.exit(0)))()));
        return send(res, 202, { recycling: true });
      }
      if (req.method === 'POST' && url.pathname === '/host/pin') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).length !== 1 || typeof body.tenantId !== 'string') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        const r = await link.pin(body.tenantId);
        pinnedTenant = r.tenantId;
        return send(res, 200, { tenantId: r.tenantId, stampKeyId: stampKey.keyId, stampPublicKey: stampKey.publicKeyPem });
      }
      if (req.method === 'POST' && url.pathname === '/instances') {
        const params = toCreateParams(await readBody(req));
        return serial(params.id, async () => {
          const existing = instances.get(params.id);
          if (existing !== undefined && existing.exit === undefined) return send(res, 409, { code: 'exists', message: '实例已存在' });
          await link.create(params);
          const inst: Inst = existing ?? ({ id: params.id, params, startedAt: '', gen: 0, attachTokenHash: Buffer.alloc(32), buffer: [], buffered: 0 } as unknown as Inst);
          inst.params = params;
          instances.set(params.id, inst);
          try {
            await ensureRelays(inst);
            attachStdio(inst, await link.start(params.id));
          } catch (error) {
            await closeRelays(inst);
            instances.delete(params.id);
            await link.stop(params.id, true).catch(() => undefined);
            throw error;
          }
          return send(res, 201, { instanceId: inst.id, startedAt: inst.startedAt, attachToken: newToken(inst) });
        });
      }
      if (req.method === 'GET' && url.pathname === '/instances') {
        const stats = await link.stats();
        return send(res, 200, stats.map((s) => {
          const i = instances.get(s.id);
          return {
            instanceId: s.id, startedAt: i?.startedAt || new Date(0).toISOString(), exit: s.running ? null : (i?.exit ?? { code: null, signal: null }), attached: i?.socket !== undefined,
            ...(s.memoryCurrentBytes === undefined ? {} : { memoryCurrentBytes: s.memoryCurrentBytes }), ...(s.dataUsedBytes === undefined ? {} : { dataUsedBytes: s.dataUsedBytes }),
            relayRefused: i?.relays?.refused() ?? {}, dataRetained: s.dataRetained,
          };
        }));
      }
      // Spec 041 AC5: intake jobs (the launcher refuses them on a personal host and refuses instances on an intake host).
      const ij = /^\/intake\/(scan|vuln|reference|read-file|done)$/.exec(url.pathname);
      if (ij !== null) {
        if (req.method !== 'POST') return send(res, 405, { code: 'method-not-allowed', message: '方法不允许' });
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined) return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        const r = await link.intake(ij[1] as 'scan', body);
        return r === undefined ? send(res, 204) : send(res, 200, r);
      }
      if (cfg.hostClass === 'intake' && url.pathname.startsWith('/instances')) return send(res, 409, { code: 'intake-host', message: '入库宿主不承载实例' });
      const m = /^\/instances\/([a-z0-9][a-z0-9-]{2,62})(\/restart|\/instructions|\/prepare|\/verify|\/build|\/rebuild|\/workspace-ops|\/drop-generations|\/authoring-pack|\/workspace-seed|\/data-mounts|\/app-http)?$/.exec(url.pathname);
      if (m === null) return send(res, 404, { code: 'not-found', message: '接口不存在' });
      const id = m[1]!;
      if (req.method === 'DELETE' && m[2] === undefined) {
        const keep = url.searchParams.get('keepData');
        const onlyRetained = url.searchParams.get('onlyIfRetained');
        if (keep !== null && keep !== '0' && keep !== '1') return send(res, 400, { code: 'launch-invalid', message: '参数无效' });
        if (onlyRetained !== null && (onlyRetained !== '1' || keep === '1')) return send(res, 400, { code: 'launch-invalid', message: '参数无效' });
        return serial(id, async () => {
          const inst = instances.get(id);
          // Security re-review NL1: the recycle wipe deletes retained data only; a running instance is refused untouched.
          if (onlyRetained === '1' && (await link.stats()).some((s) => s.id === id && s.running)) return send(res, 409, { code: 'instance-running', message: '实例正在运行' });
          inst?.socket?.close(4001, 'deleted');
          if (inst !== undefined) await closeRelays(inst);
          await link.stop(id, keep === '1');
          if (keep !== '1') instances.delete(id);
          return send(res, 204);
        });
      }
      if (req.method === 'POST' && m[2] === '/restart') {
        const body = await readBody(req);
        const params = body === undefined ? undefined : toCreateParams(body, id);
        return serial(id, async () => {
          const inst = instances.get(id);
          if (inst === undefined) return send(res, 404, { code: 'not-found', message: '实例不存在' });
          inst.socket?.close(4002, 'restarted');
          inst.socket = undefined;
          await ensureRelays(inst);
          attachStdio(inst, await link.restart(id, params));
          if (params !== undefined) inst.params = params;
          return send(res, 201, { instanceId: id, startedAt: inst.startedAt, attachToken: newToken(inst) });
        });
      }
      // ── Spec 040 design 4.6 ──
      if (req.method === 'POST' && m[2] === '/prepare') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        const keys = Object.keys(body ?? {}).toSorted().join(',');
        if (body === undefined || keys !== 'allocation,env,generation,pnpmRc,runs,view' || !Array.isArray(body.view) || !Array.isArray(body.runs)) return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        if (cfg.upstreams.pkg === undefined) return send(res, 503, { code: 'sandbox-unavailable', message: '包源上游未配置' });
        const generation = body.generation as number;
        return serial(id, async () => {
          if (pinnedTenant === null) throw new LauncherError('host-pinned-elsewhere', 'not pinned');
          await link.prepareSetup(id, generation, body.pnpmRc as Record<string, number>, { tenantId: pinnedTenant, ...(body.allocation as object) } as never);
          const served: { name: string; version: string }[] = [];
          // The preparation's own relay: pkg only, the view and generation signed into every stamp; closed afterwards.
          const relays = new InstanceRelays({ hostId: init.hostId, tenantId: pinnedTenant, instanceId: id, upDir: join(cfg.root, id, 'upp'), key: stampKey, upstreams: [target(PKG_UPSTREAM, cfg.upstreams.pkg!)], log, view: { vk: 'prep', vw: [...(body.view as string[])], gen: generation }, onServed: (p) => void served.push(p) });
          await relays.start();
          try {
            const r = await link.prepare(id, generation, body.runs as never, body.env as Record<string, string>);
            const result = { exit: r.exit, ms: r.ms, served, present: r.present, report: r.report.slice(-4096) };
            return send(res, r.exit === 0 ? 200 : 422, r.exit === 0 ? result : { code: 'prepare-failed', message: '插件准备失败', details: [JSON.stringify(result)] });
          } finally {
            await relays.close();
          }
        });
      }
      if (req.method === 'POST' && m[2] === '/verify') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).toSorted().join(',') !== 'exec,generation,profile,profileFiles') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        const profile = parseProfileMount(body.profile);
        return serial(id, async () => send(res, 200, await link.verify(id, body.generation as number, body.exec as never, body.profileFiles as never, profile)));
      }
      if (req.method === 'POST' && m[2] === '/rebuild') return serial(id, async () => (await link.rebuild(id), send(res, 204)));
      if (req.method === 'POST' && m[2] === '/build') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).toSorted().join(',') !== 'exec,generation,packages') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        return serial(id, async () => send(res, 200, await link.build(id, body.generation as number, body.exec as never, body.packages as never)));
      }
      // ── Spec 053: an installed plugin's files into a new authoring workspace directory (the host only passes them on) ──
      if (req.method === 'POST' && m[2] === '/workspace-seed') {
        const body = (await readBody(req, 24 * 1024 * 1024)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).toSorted().join(',') !== 'files,target' || typeof body.target !== 'string' || !Array.isArray(body.files)) return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        if (hostClass !== 'personal-nonprod') return send(res, 409, { code: 'instance-class', message: '不是创作实例' });
        return send(res, 200, await link.workspaceSeed(id, body.target, body.files as { path: string; base64: string }[]));
      }
      // ── Spec 043 AC7: packing an authoring workspace directory (the host never reads the workspace or the archive) ──
      if (req.method === 'POST' && m[2] === '/authoring-pack') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).toSorted().join(',') !== 'dir,limits') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        if (hostClass !== 'personal-nonprod') return send(res, 409, { code: 'instance-class', message: '不是创作实例' });
        if (cfg.upstreams.pkg === undefined) return send(res, 503, { code: 'sandbox-unavailable', message: '包源上游未配置' });
        if (pinnedTenant === null) throw new LauncherError('host-pinned-elsewhere', 'not pinned');
        const served: { name: string; version: string }[] = [];
        // The packing sandbox's own relay: pkg only, the author view (`vk: author`); its served packages are host-side facts.
        const relays = new InstanceRelays({ hostId: init.hostId, tenantId: pinnedTenant, instanceId: id, upDir: join(cfg.root, id, 'upk'), key: stampKey, upstreams: [target(PKG_UPSTREAM, cfg.upstreams.pkg)], log, view: { vk: 'author' }, onServed: (p) => void served.push(p) });
        // The launcher created `upk/` (host-owned) with the authoring instance; the relay listens only for this packing.
        try {
          await relays.start();
          const r = await link.authoringPack(id, body.dir as string, body.limits as { files: number; bytes: number });
          if ('failure' in r) return send(res, 422, r.failure);
          const bytes = Buffer.from(r.archiveBase64, 'base64');
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'x-guling-served': Buffer.from(JSON.stringify(served.slice(0, 2000))).toString('base64') });
          return void res.end(bytes);
        } finally {
          await relays.close();
        }
      }
      // ── Spec 051: one plugin-app HTTP request through the instance's app tunnel (JSON envelope both ways) ──
      if (req.method === 'POST' && m[2] === '/app-http') {
        const body = (await readBody(req, APP_HTTP_BODY_MAX)) as Record<string, unknown> | undefined;
        const headers = body?.headers;
        if (body === undefined || Object.keys(body).toSorted().join(',') !== 'bodyBase64,headers,method,path' || typeof body.method !== 'string' || !(APP_METHODS as readonly string[]).includes(body.method) || typeof body.path !== 'string' || !APP_PATH.test(body.path) || typeof body.bodyBase64 !== 'string' || headers === null || typeof headers !== 'object' || Array.isArray(headers) || Object.values(headers).some((v) => typeof v !== 'string')) return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        const inst = instances.get(id);
        if (inst?.apps === undefined || inst.exit !== undefined) return send(res, 404, { code: 'not-found', message: '实例不存在' });
        const t0 = Date.now();
        try {
          const r = await inst.apps.request({ method: body.method, path: body.path, headers: headers as Record<string, string>, body: Buffer.from(body.bodyBase64, 'base64') }, { maxBytes: APP_RESPONSE_MAX, timeoutMs: APP_TIMEOUT_MS });
          log({ msg: 'app request', instanceId: id, method: body.method, status: r.status, bytes: r.body.length, ms: Date.now() - t0 });
          return send(res, 200, { status: r.status, headers: r.headers, bodyBase64: r.body.toString('base64') });
        } catch (error) {
          const code = error instanceof AppTunnelError ? error.code : 'bad-response';
          log({ level: 'warn', msg: 'app request failed', instanceId: id, code, ms: Date.now() - t0 });
          return send(res, code === 'invalid' ? 400 : code === 'no-tunnel' || code === 'busy' ? 503 : code === 'timeout' ? 504 : 502, { code: `app-${code}`, message: code === 'no-tunnel' ? '插件后端尚未就绪' : code === 'busy' ? '插件请求过多' : '插件后端无响应' });
        }
      }
      if (req.method === 'PUT' && m[2] === '/data-mounts') {
        if (cfg.hostClass !== 'personal' && cfg.hostClass !== 'personal-nonprod') return send(res, 404, { code: 'not-found', message: '接口不存在' });
        if (cfg.hostClass === 'personal-nonprod') return send(res, 409, { code: 'authoring-instance', message: '创作实例没有数据挂载' });
        const body = (await readBody(req)) as { paths?: unknown } | undefined;
        const paths = body?.paths;
        const re = new RegExp(`^/mcp/i/${id}/d/[a-z2-7]{16}$`);
        if (body === undefined || Object.keys(body).join(',') !== 'paths' || !Array.isArray(paths) || paths.length > 64 || paths.some((p) => typeof p !== 'string' || !re.test(p)) || new Set(paths).size !== paths.length) return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        if (!instances.has(id)) return send(res, 404, { code: 'not-found', message: '实例不存在' });
        dataMounts.set(id, [...(paths as string[])]);
        return send(res, 204);
      }
      if (req.method === 'POST' && m[2] === '/drop-generations') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).join(',') !== 'keep') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        return serial(id, async () => (await link.dropGenerations(id, body.keep as number), send(res, 204)));
      }
      if (req.method === 'POST' && m[2] === '/workspace-ops') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || !Object.keys(body).every((k) => k === 'op' || k === 'cwd' || k === 'name') || typeof body.op !== 'string') return send(res, 400, { code: 'launch-invalid', message: '请求无效' });
        const r = await link.workspace(id, body.op as 'quarantine', body.cwd as string | undefined, body.name as string | undefined);
        if (body.op === 'export') {
          const tar = Buffer.from(String((r as { tarBase64?: string }).tarBase64 ?? ''), 'base64');
          res.writeHead(200, { 'content-type': 'application/x-tar', 'content-length': tar.length });
          return void res.end(tar);
        }
        return send(res, 200, r);
      }
      if (req.method === 'PUT' && m[2] === '/instructions') {
        const body = (await readBody(req)) as Record<string, unknown> | undefined;
        if (body === undefined || Object.keys(body).length !== 1) return send(res, 400, { code: 'instruction-path-invalid', message: '说明文件路径无效' });
        let files;
        try {
          files = parseInstructionFiles(body.files);
        } catch {
          return send(res, 400, { code: 'instruction-path-invalid', message: '说明文件路径无效' });
        }
        await link.instructions(id, files);
        return send(res, 204);
      }
      return send(res, 405, { code: 'method-not-allowed', message: '方法不允许' });
    })().catch((error: unknown) => {
      log({ level: 'warn', msg: 'control request failed', path: req.url?.replace(/\/instances\/[^/]+/, '/instances/{id}'), code: error instanceof LauncherError ? error.code : ((error as NodeJS.ErrnoException).code ?? 'error'), ...(error instanceof LauncherError ? { reason: error.message } : {}) });
      if (!res.headersSent) fail(res, error);
    });
  });

  // stdio relay. Frames carry session credentials: never log their contents.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const match = /^\/instances\/([a-z0-9-]+)\/stdio$/.exec(new URL(req.url ?? '/', 'http://host').pathname);
    const inst = match ? instances.get(match[1]!) : undefined;
    const token = req.headers['x-attach-token'];
    const auth = req.headers.authorization;
    const ok = auth !== undefined && auth.startsWith('Bearer ') && equalSecret(auth.slice(7), secretHash) && inst !== undefined && inst.socket === undefined && inst.exit === undefined && equalSecret(Array.isArray(token) ? token[0] : token, inst.attachTokenHash);
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      inst.socket = ws;
      // One attach per token.
      inst.attachTokenHash = randomBytes(32);
      for (const chunk of inst.buffer.splice(0)) ws.send(chunk);
      inst.buffered = 0;
      ws.on('message', (data: Buffer) => {
        if (!inst.stdin.destroyed) inst.stdin.write(data);
      });
      ws.on('close', () => {
        if (inst.socket === ws) inst.socket = undefined;
      });
    });
  });

  await new Promise<void>((resolve) => http.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://${cfg.host === '0.0.0.0' || cfg.host === undefined ? '127.0.0.1' : cfg.host}:${port}`,
    port,
    stampKey,
    async close() {
      for (const i of instances.values()) await closeRelays(i);
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
      agent.destroy();
    },
  };
}
