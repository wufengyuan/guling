// Runtime host: executes LaunchPlans and relays stdio over authenticated WebSockets (ADR-0009).
// Kernel-agnostic by design: it never interprets plan contents beyond the launcher's safety checks.
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { KernelError, LaunchPlan, type StdioChannel } from '@guling/kernel-port';
import { launchLocal, type LocalLaunchOptions } from '@guling/runtime-launcher';

export interface HostConfig extends Omit<LocalLaunchOptions, 'secrets'> {
  secret: string;
  /** Host-held secrets injected by name (plan.secretEnv). */
  secrets: Record<string, string>;
  /** Maximum bytes of kernel output buffered while no client is attached. */
  maxBufferedBytes?: number;
  port?: number;
  host?: string;
}

interface Instance {
  id: string;
  channel: StdioChannel;
  startedAt: string;
  exit?: { code: number | null; signal: string | null };
  socket?: WebSocket;
  buffer: Uint8Array[];
  buffered: number;
  writer: WritableStreamDefaultWriter<Uint8Array>;
}

export interface RuntimeHost {
  url: string;
  port: number;
  instances: Map<string, Instance>;
  close(): Promise<void>;
}

/** Constant-time Bearer check. */
export function authorized(header: string | undefined, secret: string): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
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

export async function startRuntimeHost(config: HostConfig): Promise<RuntimeHost> {
  if (config.secret.length < 16) throw new Error('RUNTIME_HOST_SECRET must be at least 16 characters');
  const instances = new Map<string, Instance>();
  const maxBuffered = config.maxBufferedBytes ?? 4 * 1024 * 1024;

  const pumpOutput = async (inst: Instance) => {
    const reader = inst.channel.readable.getReader();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (done || value === undefined) return;
      if (inst.socket?.readyState === 1) inst.socket.send(value);
      else {
        inst.buffer.push(value);
        inst.buffered += value.length;
        // Never let an unattended kernel grow memory without bound.
        if (inst.buffered > maxBuffered) await inst.channel.kill();
      }
    }
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://host');
      if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, instances: instances.size });
      if (!authorized(req.headers.authorization, config.secret)) return send(res, 401, { code: 'unauthorized', message: '未认证' });

      if (req.method === 'POST' && url.pathname === '/instances') {
        const parsed = LaunchPlan.safeParse(await readJson(req).catch(() => undefined));
        if (!parsed.success) return send(res, 400, { code: 'invalid-plan', message: '启动计划无效', details: parsed.error.issues.map((i) => i.message) });
        const plan = parsed.data;
        if (instances.has(plan.instanceId)) return send(res, 409, { code: 'exists', message: '实例已存在' });
        let channel: StdioChannel;
        try {
          channel = launchLocal(plan, { ...config, secrets: config.secrets });
        } catch (error) {
          const detail = error instanceof KernelError ? error.detail : String(error);
          return send(res, 422, { code: 'launch-failed', message: '实例启动失败', details: [detail] });
        }
        const inst: Instance = { id: plan.instanceId, channel, startedAt: new Date().toISOString(), buffer: [], buffered: 0, writer: channel.writable.getWriter() };
        instances.set(inst.id, inst);
        void channel.exited.then((exit) => {
          inst.exit = exit;
          inst.socket?.close(4000, JSON.stringify(exit));
        });
        void pumpOutput(inst);
        return send(res, 201, { instanceId: inst.id, startedAt: inst.startedAt });
      }

      if (req.method === 'GET' && url.pathname === '/instances') {
        return send(res, 200, [...instances.values()].map((i) => ({ instanceId: i.id, startedAt: i.startedAt, exit: i.exit ?? null, attached: i.socket !== undefined })));
      }

      const del = /^\/instances\/([a-z0-9-]+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && del) {
        const inst = instances.get(del[1]!);
        if (inst === undefined) return send(res, 404, { code: 'not-found', message: '实例不存在' });
        await inst.channel.kill();
        instances.delete(inst.id);
        return send(res, 204);
      }
      return send(res, 404, { code: 'not-found', message: '接口不存在' });
    })().catch(() => send(res, 500, { code: 'internal', message: '内部错误' }));
  });

  // stdio relay. Frames carry session credentials: never log their contents.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const match = /^\/instances\/([a-z0-9-]+)\/stdio$/.exec(new URL(req.url ?? '/', 'http://host').pathname);
    const inst = match ? instances.get(match[1]!) : undefined;
    if (!authorized(req.headers.authorization, config.secret) || inst === undefined || inst.socket !== undefined || inst.exit !== undefined) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      inst.socket = ws;
      for (const chunk of inst.buffer.splice(0)) ws.send(chunk);
      inst.buffered = 0;
      ws.on('message', (data: Buffer) => {
        void inst.writer.write(new Uint8Array(data)).catch(() => undefined);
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
    instances,
    async close() {
      await Promise.all([...instances.values()].map((i) => i.channel.kill()));
      wss.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
