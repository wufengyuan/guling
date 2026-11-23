// Runtime host: executes LaunchPlans and relays stdio over authenticated WebSockets (ADR-0009).
// Kernel-agnostic by design: it never interprets plan contents beyond the launcher's policy checks.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { KernelError, LaunchPlan, type StdioChannel } from '@guling/kernel-port';
import { launchLocal, relaunchLocal, resolveInside, type LaunchPolicy } from '@guling/runtime-launcher';
import { ProcFs } from './procfs.ts';
import { clearExecutorWork, ExecutorWorkError, prepareExecutorWork, purgeExecutorWork, removeExecutorWork } from './executor-work.ts';
/** 4.10a re-review 4: the smallest age a purge may keep (directories younger than this always survive). */
const EXECUTOR_WORK_MIN_AGE_MS = 60_000;

/**
 * Spec 038 design 8: every runtime-host declares its class (`/healthz.class`, checked by the smoke test). The classes
 * are kept apart by separate host secrets, distinct addresses (server startup checks) and the listener-class checks.
 */
export type HostClass = 'production' | 'nonprod' | 'executor';

/** HOST_CLASS is required: a missing or unknown value refuses to start (fail closed). */
export function parseHostClass(value: string | undefined): HostClass {
  if (value === 'production' || value === 'nonprod' || value === 'executor') return value;
  throw new Error('HOST_CLASS is required: production, nonprod or executor');
}

/** Spec 024 AC21: the tenant-pinned classes (one tenant at a time, `POST /host/recycle`). */
const pinnedClass = (c: HostClass) => c === 'nonprod' || c === 'executor';

/** Why the host stopped an instance (`Exit.limit`). */
export type ExitLimit = 'memory' | 'stdout-rate' | 'output-buffer';
export interface Exit {
  code: number | null;
  signal: string | null;
  limit?: ExitLimit;
}

export interface HostConfig extends LaunchPolicy {
  secret: string;
  hostClass: HostClass;
  /**
   * `oom_score_adj` of every kernel process (spec 038 design 8, E1 (g)): the host raises its own value right before the
   * synchronous spawn, so the child inherits it, and restores its own right after. A cgroup OOM then kills a kernel, not
   * the host. A failed write refuses the launch. Absent: unchanged (non-Linux development).
   */
  childOomScoreAdj?: number;
  /** Per-instance resident memory cap (VmRSS of the kernel process tree), checked every `rssCheckMs`. */
  maxRssBytes?: number;
  rssCheckMs?: number;
  /** Per-instance stdout rate cap (bytes per second, averaged over a burst of `stdoutBurstSeconds`, default 8). */
  maxStdoutBytesPerSec?: number;
  stdoutBurstSeconds?: number;
  /** `POST /host/recycle` accepted (nonprod and executor only): called after the response is sent; main exits the process. */
  onRecycle?: () => void;
  /** Spec 024 AC21: the executor host's `executor-work` volume (required for HOST_CLASS=executor, absent otherwise). */
  executorWorkDir?: string;
  /** Process information (default `/proc`; tests pass a fake). */
  proc?: Pick<ProcFs, 'childrenOf' | 'treeRssBytes' | 'readSelf' | 'writeSelf'>;
  log?: (e: Record<string, unknown>) => void;
  rootDir: string;
  /** Host-held secrets injected by name (plan.secretEnv). */
  secrets: Record<string, string>;
  /** Maximum running instances. */
  maxInstances?: number;
  /** Maximum bytes of kernel output buffered while no client is attached. */
  maxBufferedBytes?: number;
  /** Socket send-buffer high-water mark; kernel output reading pauses above it. */
  sendHighWaterBytes?: number;
  killGraceMs?: number;
  port?: number;
  host?: string;
}

interface Instance {
  id: string;
  /** The plan validated at creation; in-place restarts reuse it (callers cannot swap plans). */
  plan: LaunchPlan;
  channel: StdioChannel;
  startedAt: string;
  attachTokenHash: Buffer;
  exit?: Exit;
  /** Set when the host stops the instance for exceeding a limit; carried into its exit. */
  limit?: ExitLimit;
  /** Kernel process id (only when per-instance limits are monitored). */
  pid?: number;
  /** stdout rate bucket. */
  tokens: number;
  refilledAt: number;
  socket?: WebSocket;
  buffer: Uint8Array[];
  buffered: number;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  /** Serialises stdin writes (backpressure for inbound frames). */
  writes: Promise<void>;
}

export interface RuntimeHost {
  url: string;
  port: number;
  hostClass: HostClass;
  /** Random per process start; diagnostics only — restarts are judged by the external supervisor (spec 038 3a). */
  bootNonce: string;
  instances: Map<string, Instance>;
  close(): Promise<void>;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

function equalSecret(given: string | undefined, expected: Buffer): boolean {
  if (given === undefined) return false;
  const g = sha256(given);
  return timingSafeEqual(g, expected);
}

/** Constant-time Bearer check. */
export function authorized(header: string | undefined, secret: string): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false;
  return equalSecret(header.slice(7), sha256(secret));
}

/** Parses SECRET_<NAME>=value entries from an environment into { NAME: value }. */
export function secretsFromEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (k.startsWith('SECRET_') && v !== undefined) out[k.slice(7)] = v;
  return out;
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startRuntimeHost(config: HostConfig): Promise<RuntimeHost> {
  if (config.secret.length < 16) throw new Error('RUNTIME_HOST_SECRET must be at least 16 characters');
  const hostClass = parseHostClass(config.hostClass);
  const log = config.log ?? ((e: Record<string, unknown>) => console.log(JSON.stringify(e)));
  const bootNonce = randomBytes(16).toString('hex');
  const instances = new Map<string, Instance>();
  const maxInstances = config.maxInstances ?? 32;
  const maxBuffered = config.maxBufferedBytes ?? 4 * 1024 * 1024;
  const highWater = config.sendHighWaterBytes ?? 1024 * 1024;
  const running = () => [...instances.values()].filter((i) => i.exit === undefined).length;
  const proc = config.proc ?? new ProcFs('/proc');
  const monitorRss = config.maxRssBytes !== undefined;
  const rate = config.maxStdoutBytesPerSec;
  const burst = rate === undefined ? 0 : rate * (config.stdoutBurstSeconds ?? 8);
  let recycling = false;

  if (hostClass === 'executor' && config.executorWorkDir === undefined) throw new Error('HOST_CLASS=executor needs EXECUTOR_WORK_DIR (the executor-work volume)');
  if (hostClass !== 'executor' && config.executorWorkDir !== undefined) throw new Error('EXECUTOR_WORK_DIR is only for HOST_CLASS=executor');
  // Spec 024 AC31: nothing on a freshly started executor host belongs to a live executor.
  if (config.executorWorkDir !== undefined) clearExecutorWork(config.executorWorkDir);
  // A nonprod (or executor) host serves one tenant at a time (R92, R161): whatever a previous tenant's instances left in
  // the instance root is removed before this process serves anyone.
  if (pinnedClass(hostClass)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(config.rootDir);
    } catch {
      // no instance root yet
    }
    for (const entry of entries) rmSync(join(config.rootDir, entry), { recursive: true, force: true });
  }

  const stopForLimit = async (inst: Instance, limit: ExitLimit) => {
    if (inst.exit !== undefined || inst.limit !== undefined) return;
    inst.limit = limit;
    log({ msg: 'instance limit exceeded', instanceId: inst.id, limit, hostClass });
    await inst.channel.kill();
  };

  /** Token bucket over stdout bytes: a kernel flooding its output is stopped (`limit: 'stdout-rate'`). */
  const withinRate = (inst: Instance, bytes: number): boolean => {
    if (rate === undefined) return true;
    const now = Date.now();
    inst.tokens = Math.min(burst, inst.tokens + ((now - inst.refilledAt) * rate) / 1000);
    inst.refilledAt = now;
    inst.tokens -= bytes;
    return inst.tokens >= 0;
  };

  const pumpOutput = async (inst: Instance) => {
    const reader = inst.channel.readable.getReader();
    for (;;) {
      // Backpressure: stop reading kernel output while the client is slow.
      while (inst.socket !== undefined && inst.socket.bufferedAmount > highWater) await sleep(10);
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (done || value === undefined) return;
      if (!withinRate(inst, value.length)) {
        await stopForLimit(inst, 'stdout-rate');
        return;
      }
      if (inst.socket?.readyState === 1) inst.socket.send(value);
      else {
        inst.buffer.push(value);
        inst.buffered += value.length;
        // Never let an unattended kernel grow memory without bound.
        if (inst.buffered > maxBuffered) await stopForLimit(inst, 'output-buffer');
      }
    }
  };

  /**
   * Starts a kernel process: with `childOomScoreAdj`, the host's own value is raised around the synchronous spawn (the
   * child inherits it) and restored after; with per-instance memory limits, the new child's pid is the one process that
   * appeared among the host's children across the spawn (spawn forks synchronously; JavaScript is single-threaded).
   */
  const spawnKernel = (start: () => StdioChannel): { channel: StdioChannel; pid?: number } => {
    const before = monitorRss ? new Set(proc.childrenOf(process.pid)) : undefined;
    const adj = config.childOomScoreAdj;
    let original: string | undefined;
    if (adj !== undefined) {
      try {
        original = proc.readSelf('oom_score_adj').trim();
        proc.writeSelf('oom_score_adj', String(adj));
      } catch {
        throw new KernelError('launch-failed', 'oom_score_adj could not be set');
      }
    }
    let channel: StdioChannel;
    try {
      channel = start();
    } finally {
      if (original !== undefined) {
        try {
          proc.writeSelf('oom_score_adj', original);
        } catch {
          log({ level: 'alert', msg: 'oom_score_adj of the host could not be restored', hostClass });
        }
      }
    }
    if (before === undefined) return { channel };
    const fresh = proc.childrenOf(process.pid).filter((pid) => !before.has(pid));
    if (fresh.length !== 1) {
      // Cannot attribute the process: refuse to run it unmonitored (constitution 4).
      void channel.kill();
      throw new KernelError('launch-failed', 'kernel process could not be identified for its memory limit');
    }
    return { channel, pid: fresh[0]! };
  };

  // Resident memory of each kernel's process tree (VmRSS, read-only process information).
  const rssTimer = monitorRss
    ? setInterval(() => {
        for (const inst of instances.values()) {
          if (inst.exit !== undefined || inst.pid === undefined) continue;
          if (proc.treeRssBytes(inst.pid) > config.maxRssBytes!) void stopForLimit(inst, 'memory');
        }
      }, config.rssCheckMs ?? 2_000)
    : undefined;
  rssTimer?.unref();

  /**
   * Restart and delete of one instance run one at a time (spec 009 review M1): otherwise a delete could remove the
   * record of a process a concurrent restart just started (an orphan holding the model key), or two restarts could
   * share one state directory.
   */
  const ops = new Map<string, Promise<unknown>>();
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const run = (ops.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    ops.set(id, tail);
    void tail.then(() => {
      if (ops.get(id) === tail) ops.delete(id);
    });
    return run;
  };

  const removeInstance = async (inst: Instance) => {
    await inst.channel.kill();
    inst.socket?.close(4001, 'deleted');
    // Only the record we were asked to remove (never a successor started meanwhile).
    if (instances.get(inst.id) !== inst) return;
    instances.delete(inst.id);
    rmSync(resolveInside(config.rootDir, inst.id), { recursive: true, force: true });
  };

  /** Registers a started process as the (new) record of its instance id. A fresh object per start: the previous
   * process's exit callback only ever touches its own record. */
  const track = (plan: LaunchPlan, started: { channel: StdioChannel; pid?: number }): { inst: Instance; attachToken: string } => {
    const { channel } = started;
    const attachToken = randomBytes(32).toString('base64url');
    const inst: Instance = {
      id: plan.instanceId,
      plan,
      channel,
      startedAt: new Date().toISOString(),
      attachTokenHash: sha256(attachToken),
      buffer: [],
      buffered: 0,
      writer: channel.writable.getWriter(),
      writes: Promise.resolve(),
      ...(started.pid === undefined ? {} : { pid: started.pid }),
      tokens: burst,
      refilledAt: Date.now(),
    };
    instances.set(inst.id, inst);
    void channel.exited.then((exit) => {
      inst.exit = { code: exit.code, signal: exit.signal, ...(inst.limit === undefined ? {} : { limit: inst.limit }) };
      // Exit status only: kernel stderr is never kept (it may carry sensitive data).
      log({ msg: 'instance exited', instanceId: inst.id, code: exit.code, signal: exit.signal, ...(inst.limit === undefined ? {} : { limit: inst.limit }), uptimeMs: Date.now() - Date.parse(inst.startedAt) });
      inst.socket?.close(4000, JSON.stringify(inst.exit));
    });
    void pumpOutput(inst);
    return { inst, attachToken };
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://host');
      // Class and boot nonce only (the nonce is diagnostics; restarts are judged by the external supervisor).
      if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, class: hostClass, bootNonce });
      if (!authorized(req.headers.authorization, config.secret)) return send(res, 401, { code: 'unauthorized', message: '未认证' });

      // Spec 038 design 8 (R92): a nonprod host with no instance exits so its restart policy starts a fresh process; the
      // server pins the next tenant only after the supervisor observes the new instance. Production hosts: 404.
      if (url.pathname === '/host/recycle' && pinnedClass(hostClass)) {
        if (req.method !== 'POST') return send(res, 405, { code: 'method-not-allowed', message: '方法不允许' });
        if (instances.size > 0) return send(res, 409, { code: 'instances-running', message: '宿主上仍有实例' });
        recycling = true;
        log({ msg: 'host recycling', hostClass, bootNonce });
        res.once('finish', () => setImmediate(() => (config.onRecycle ?? (() => process.exit(0)))()));
        return send(res, 202, { recycling: true });
      }
      if (recycling) return send(res, 503, { code: 'recycling', message: '宿主正在重启' });

      // Spec 024 AC21 / AC29 / AC31: the executor host's working directories (other classes: 404).
      if (url.pathname.startsWith('/executor-work/')) {
        const dir = config.executorWorkDir;
        if (hostClass !== 'executor' || dir === undefined) return send(res, 404, { code: 'not-found', message: '接口不存在' });
        try {
          if (url.pathname === '/executor-work/purge' && req.method === 'POST') {
            const started = Date.now();
            const body = (await readJson(req, 2_000_000)) as { keep?: unknown; keepNewerThanMs?: unknown };
            const keep = Array.isArray(body.keep) && body.keep.length <= 10_000 && body.keep.every((k) => k !== null && typeof k === 'object' && typeof (k as { tenantId?: unknown }).tenantId === 'string' && typeof (k as { executorId?: unknown }).executorId === 'string') ? (body.keep as { tenantId: string; executorId: string }[]) : undefined;
            const age = body.keepNewerThanMs;
            if (keep === undefined || !Number.isSafeInteger(age) || (age as number) < EXECUTOR_WORK_MIN_AGE_MS || (age as number) > 86_400_000 || Object.keys(body).some((k) => k !== 'keep' && k !== 'keepNewerThanMs')) return send(res, 400, { code: 'invalid', message: '请求参数无效' });
            // Security review L8 / 4.10a re-review 4: the cutoff from this host's own clock at the request's start.
            const removed = purgeExecutorWork(dir, keep, started - (age as number));
            if (removed > 0) log({ msg: 'executor work purged', removed, hostClass });
            return send(res, 200, { removed });
          }
          const m = /^\/executor-work\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(url.pathname);
          if (m === null) return send(res, 404, { code: 'not-found', message: '接口不存在' });
          if (req.method === 'PUT') {
            const body = (await readJson(req, 16_384)) as { instructions: unknown; rootMarker: unknown };
            if (Object.keys(body).length !== 2) return send(res, 400, { code: 'invalid', message: '请求参数无效' });
            return send(res, 201, { workingDirectory: prepareExecutorWork(dir, m[1]!, m[2]!, body) });
          }
          if (req.method === 'DELETE') {
            removeExecutorWork(dir, m[1]!, m[2]!);
            return send(res, 204);
          }
          return send(res, 405, { code: 'method-not-allowed', message: '方法不允许' });
        } catch (error) {
          if (error instanceof ExecutorWorkError) return send(res, error.code === 'exists' ? 409 : 400, { code: error.code, message: error.code === 'exists' ? '目录已存在' : '请求参数无效' });
          if (error instanceof SyntaxError || String(error).includes('body too large')) return send(res, 400, { code: 'invalid', message: '请求参数无效' });
          throw error;
        }
      }

      if (req.method === 'POST' && url.pathname === '/instances') {
        const parsed = LaunchPlan.safeParse(await readJson(req).catch(() => undefined));
        if (!parsed.success) return send(res, 400, { code: 'invalid-plan', message: '启动计划无效', details: parsed.error.issues.map((i) => i.message) });
        const plan = parsed.data;
        if (instances.has(plan.instanceId)) return send(res, 409, { code: 'exists', message: '实例已存在' });
        if (running() >= maxInstances) return send(res, 429, { code: 'capacity', message: '实例数已达上限' });
        let started: { inst: Instance; attachToken: string };
        try {
          started = track(plan, spawnKernel(() => launchLocal(plan, config)));
        } catch (error) {
          const detail = error instanceof KernelError ? error.detail : 'internal error';
          return send(res, 422, { code: 'launch-failed', message: '实例启动失败', details: [detail ?? ''] });
        }
        const { inst, attachToken } = started;
        return send(res, 201, { instanceId: inst.id, startedAt: inst.startedAt, attachToken });
      }

      if (req.method === 'GET' && url.pathname === '/instances') {
        return send(res, 200, [...instances.values()].map((i) => ({ instanceId: i.id, startedAt: i.startedAt, exit: i.exit ?? null, attached: i.socket !== undefined })));
      }

      const restart = /^\/instances\/([a-z0-9-]+)\/restart$/.exec(url.pathname);
      if (req.method === 'POST' && restart) {
        return serial(restart[1]!, async () => {
        const old = instances.get(restart[1]!);
        if (old === undefined) return send(res, 404, { code: 'not-found', message: '实例不存在' });
        // Close the old link first so the client sees 4002 (restarted), then stop a still-running process.
        old.socket?.close(4002, 'restarted');
        old.socket = undefined;
        if (old.exit === undefined) await old.channel.kill();
        if (running() >= maxInstances) return send(res, 429, { code: 'capacity', message: '实例数已达上限' });
        let started: { inst: Instance; attachToken: string };
        try {
          started = track(old.plan, spawnKernel(() => relaunchLocal(old.plan, config)));
        } catch (error) {
          const detail = error instanceof KernelError ? error.detail : 'internal error';
          return send(res, 422, { code: 'launch-failed', message: '实例重启失败', details: [detail ?? ''] });
        }
        return send(res, 201, { instanceId: started.inst.id, startedAt: started.inst.startedAt, attachToken: started.attachToken });
        });
      }

      const del = /^\/instances\/([a-z0-9-]+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && del) {
        return serial(del[1]!, async () => {
          const inst = instances.get(del[1]!);
          if (inst === undefined) return send(res, 404, { code: 'not-found', message: '实例不存在' });
          await removeInstance(inst);
          return send(res, 204);
        });
      }
      return send(res, 404, { code: 'not-found', message: '接口不存在' });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { code: 'internal', message: '内部错误' });
    });
  });

  // stdio relay. Frames carry session credentials: never log their contents.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const match = /^\/instances\/([a-z0-9-]+)\/stdio$/.exec(new URL(req.url ?? '/', 'http://host').pathname);
    const inst = match ? instances.get(match[1]!) : undefined;
    const token = req.headers['x-attach-token'];
    const ok =
      authorized(req.headers.authorization, config.secret) &&
      inst !== undefined &&
      inst.socket === undefined &&
      inst.exit === undefined &&
      equalSecret(Array.isArray(token) ? token[0] : token, inst.attachTokenHash);
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      inst.socket = ws;
      for (const chunk of inst.buffer.splice(0)) ws.send(chunk);
      inst.buffered = 0;
      ws.on('message', (data: Buffer) => {
        const chunk = new Uint8Array(data);
        inst.writes = inst.writes.then(() => inst.writer.write(chunk)).catch(() => undefined);
      });
      ws.on('close', () => {
        inst.socket = undefined;
      });
    });
  });

  await new Promise<void>((resolve) => http.listen(config.port ?? 0, config.host ?? '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://${config.host === '0.0.0.0' ? '127.0.0.1' : (config.host ?? '127.0.0.1')}:${port}`,
    port,
    hostClass,
    bootNonce,
    instances,
    async close() {
      if (rssTimer !== undefined) clearInterval(rssTimer);
      await Promise.all([...instances.values()].map((i) => i.channel.kill()));
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

export const instanceDir = (rootDir: string, id: string) => join(rootDir, id);
