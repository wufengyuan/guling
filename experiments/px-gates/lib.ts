// PX gates driver library (NOT product). Runs on the Mac: talks to the experiment runtime host container
// (`guling-px-host-1`, control :17700, ACP bridge :17701), runs the upstream side (stamp verifier in front of the
// scripted sim model and a stub session MCP) and writes evidence under guling/.tmp/px-gates/.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import * as acp from '@agentclientprotocol/sdk';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { startStubMcp, type StubMcp } from '../src/stub-mcp.ts';
import { DISABLED_ROWS } from '../src/security-patch.ts';
import { StampVerifier, STAMP_HEADER, type CredentialInfo, type HostRegistration } from './host/stamp.ts';

export const GULING = resolve(import.meta.dirname, '../..');
export const OUT = join(GULING, '.tmp', 'px-gates');
mkdirSync(OUT, { recursive: true });
const CTL = process.env.PX_CTL ?? 'http://127.0.0.1:17700';
const BRIDGE_PORT = Number(process.env.PX_BRIDGE ?? 17701);

export async function px<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(CTL + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const t = await r.text();
  try { return JSON.parse(t) as T; } catch { throw new Error(`px ${path}: ${r.status} ${t.slice(0, 500)}`); }
}

export function save(name: string, v: unknown): string {
  const f = join(OUT, name);
  writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  return f;
}

export const pct = (xs: number[], p: number) => { const s = xs.toSorted((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! : NaN; };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- compositions ----
export const SBX_MODEL_URL = 'http://127.0.0.1:18080/v1';
export const SBX_DP_BASE = 'http://127.0.0.1:18081/mcp';

export function providerPatch(baseURL = SBX_MODEL_URL): string {
  return `- id: llm-pi-ai
  config:
    providers:
      guling:
        displayName: 古灵模型网关
        apiKeyEnv: GULING_MODEL_KEY
        api: openai-completions
        baseURL: ${baseURL}
        models:
          - id: sim-orchestrator
            contextWindow: 131072
          - id: sim-executor
            contextWindow: 131072
- id: agent-default-model
  config:
    provider: guling
    model: sim-orchestrator
- id: acp
  config:
    provider: guling
    model: sim-orchestrator
`;
}

const AGENT_INSTR = `- id: agent-instructions
  config:
    maxBytes: 65536
    projectRootMarkers: ['.guling-root']
    instructionFileCandidates: ['AGENTS.md']
    localInstructionFileCandidates: []
`;
/** ADR-0014 baseline (shared instances). */
export const baselinePatch = () => DISABLED_ROWS.map((id) => `- id: ${id}\n  disabled: true`).join('\n') + '\n' + AGENT_INSTR;
/** ADR-0045 personal capability set: only network, DeepSeek outbound and plugin management stay disabled. */
export const PERSONAL_DISABLED = ['tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'llm-deepseek', 'llm-deepseek-account', 'deepseek-account', 'session-log-deepseek', 'plugin-package-inventory-deepseek', 'tool-plugin-manager'];
export const LOCAL_TOOL_ROWS = ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory', 'tool-workflow', 'workflow-ptc', 'ptc-runtime'];
export const personalPatch = (extraDisabled: string[] = []) => [...PERSONAL_DISABLED, ...extraDisabled].map((id) => `- id: ${id}\n  disabled: true`).join('\n') + '\n' + AGENT_INSTR;
/** Authoring set: personal + plugin manager + cordis inspection. */
export const authoringPatch = () => PERSONAL_DISABLED.filter((r) => r !== 'tool-plugin-manager').map((id) => `- id: ${id}\n  disabled: true`).join('\n') + '\n' + AGENT_INSTR;

// ---- upstream: stamp verifier in front of the sim model and a stub MCP ----
export interface Upstream {
  url: string; // as seen from the host container
  sim: SimModelServer;
  mcp: StubMcp;
  creds: Map<string, CredentialInfo>;
  decisions: { t: number; path: string; cred?: string; ok: boolean; reason?: string }[];
  captured: { method: string; path: string; stamp?: string; body: Buffer; cred?: string }[];
  hosts: Map<string, HostRegistration>;
  verifier: StampVerifier;
  requireStamp: boolean;
  /** ADR-0044 turn gating prototype: data gateway calls only while the runtime host reports a turn for the instance. */
  activeTurns?: Set<string>;
  close(): Promise<void>;
}

const credOf = (req: IncomingMessage): string | undefined => {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  const ctx = req.headers['x-guling-session'];
  return typeof ctx === 'string' ? ctx : undefined;
};

export async function startUpstream(opts: { requireStamp?: boolean } = {}): Promise<Upstream> {
  const st = await px('/state');
  const hosts = new Map<string, HostRegistration>([[st.hostId, { tenant: st.tenant, publicKeyPem: st.publicKeyPem }]]);
  const verifier = new StampVerifier(hosts);
  const sim = await startSimModel();
  const mcp = await startStubMcp();
  const simUrl = new URL(sim.url);
  const mcpUrl = new URL(mcp.url);
  const up: Upstream = { url: '', sim, mcp, creds: new Map(), decisions: [], captured: [], hosts, verifier, requireStamp: opts.requireStamp ?? true, close: async () => {} };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? '/';
    const cred = credOf(req);
    const stamp = req.headers[STAMP_HEADER];
    if (up.captured.length < 2000) up.captured.push({ method: req.method ?? '', path, stamp: typeof stamp === 'string' ? stamp : undefined, body, cred });
    const v = verifier.verify(typeof stamp === 'string' ? stamp : undefined, cred ? up.creds.get(cred) : undefined, req.method ?? '', path, body);
    up.decisions.push({ t: Date.now(), path, cred: cred?.slice(0, 12), ok: v.ok, reason: v.ok ? undefined : v.reason });
    if (!v.ok && up.requireStamp) { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'stamp', reason: v.reason })); return; }
    // Turn gating prototype (ADR-0044, review H2): an ALLOW-list keyed by the credential's session. DSH does the MCP
    // handshake at session/new outside any turn, so outside a turn only these methods pass; batches and unparseable
    // bodies are always refused. In product this belongs in the CallTool handler / ToolBusService, not in HTTP parsing.
    if (v.ok && up.activeTurns && path.startsWith('/mcp/') && req.method === 'POST') {
      let msg: unknown;
      try { msg = JSON.parse(body.toString() || 'null'); } catch { msg = undefined; }
      const deny = (status: number, reason: string) => { up.decisions.push({ t: Date.now(), path, cred: cred?.slice(0, 12), ok: false, reason }); res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: reason })); };
      if (Array.isArray(msg)) return deny(400, 'batch-refused');
      const method = (msg as { method?: unknown } | null)?.method;
      if (typeof method !== 'string') return deny(400, 'not-a-request');
      const OUTSIDE_TURN_OK = ['initialize', 'notifications/initialized', 'tools/list', 'ping'];
      if (!up.activeTurns.has(cred ?? '') && !OUTSIDE_TURN_OK.includes(method)) return deny(409, 'outside-turn');
    }
    const target = path.startsWith('/v1/') ? simUrl : path.startsWith('/mcp/') ? mcpUrl : undefined;
    if (!target) { res.writeHead(404).end(); return; }
    const fwdPath = path.startsWith('/mcp/') ? '/mcp' : path;
    const headers: Record<string, string> = {};
    for (const [k, val] of Object.entries(req.headers)) if (typeof val === 'string' && !['host', 'content-length', 'connection'].includes(k)) headers[k] = val;
    if (headers['x-guling-session']) headers['x-guling-context'] = headers['x-guling-session']; // stub MCP reads the V1 header name
    const r = await fetch(`http://${target.host}${fwdPath}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : body });
    const h: Record<string, string> = {};
    r.headers.forEach((val, k) => { if (!['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(k)) h[k] = val; });
    res.writeHead(r.status, h);
    if (r.body) for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) res.write(c);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  up.url = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
  up.close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(() => r(null))); await Promise.race([Promise.all([sim.close(), mcp.close()]), sleep(2000)]); };
  return up;
}

// ---- ACP over the bridge ----
export interface AcpInstance {
  id: string;
  connection: acp.ClientSideConnection;
  updates: acp.SessionNotification[];
  permissions: acp.RequestPermissionRequest[];
  onPermission: (r: acp.RequestPermissionRequest) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>;
  initMs: number;
  close(): Promise<void>;
}

export const rejectAll = (request: acp.RequestPermissionRequest): acp.RequestPermissionResponse => {
  const o = request.options.find((x) => x.kind.startsWith('reject'));
  return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } };
};
export const allowOnce = (request: acp.RequestPermissionRequest): acp.RequestPermissionResponse => {
  const o = request.options.find((x) => x.kind === 'allow_once') ?? request.options.find((x) => x.kind.startsWith('allow'));
  return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } };
};

export interface StartOpts {
  id: string;
  patches: string[];
  up?: Upstream;
  modelKey?: string;
  env?: Record<string, string>;
  mounts?: { src: string; dst: string; ro?: boolean }[];
  memoryMiB?: number;
  diskMiB?: number;
  keepDirs?: boolean;
  resetDshHome?: boolean;
  precreate?: string[];
  prewrite?: Record<string, string>;
  strace?: boolean;
  tenant?: string;
  noDp?: boolean;
  /** Part B: send the instance's `dp` relay to this upstream (the data gateway prototype) instead of `up`. */
  dpUrl?: string;
}

/** Start an instance sandbox and attach ACP. Registers its model credential with the upstream. */
export async function startInstance(o: StartOpts): Promise<AcpInstance & { t0: number }> {
  const modelKey = o.modelKey ?? `glm3_${o.id}`;
  o.up?.creds.set(modelKey, { inst: o.id, tenant: o.tenant ?? 't1' });
  const t0 = performance.now();
  const r = await px('/instances', {
    id: o.id, modelKey, patches: o.patches, env: o.env, mounts: o.mounts, memoryMiB: o.memoryMiB, diskMiB: o.diskMiB, keepDirs: o.keepDirs, resetDshHome: o.resetDshHome, precreate: o.precreate, prewrite: o.prewrite, strace: o.strace,
    upstreams: o.up ? (o.noDp ? { model: o.up.url } : { model: o.up.url, dp: o.dpUrl ?? o.up.url }) : {},
  });
  if (r.error) throw new Error(r.error);
  const sock = connect(BRIDGE_PORT, '127.0.0.1');
  await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('error', rej); });
  sock.write(`${o.id}\n`);
  const updates: acp.SessionNotification[] = [];
  const permissions: acp.RequestPermissionRequest[] = [];
  const inst = { id: o.id, updates, permissions, onPermission: rejectAll as AcpInstance['onPermission'], initMs: 0, t0 } as AcpInstance & { t0: number };
  const client: acp.Client = {
    async sessionUpdate(p) { updates.push(p); },
    async requestPermission(p) { permissions.push(p); return inst.onPermission(p); },
  };
  const stream = acp.ndJsonStream(Writable.toWeb(sock) as WritableStream<Uint8Array>, Readable.toWeb(sock) as ReadableStream<Uint8Array>);
  inst.connection = new acp.ClientSideConnection(() => client, stream);
  const init = inst.connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('initialize timeout')), 90_000));
  try {
    await Promise.race([init, timeout]);
  } catch (e) {
    const s = await px(`/instances/${o.id}/stats`);
    sock.destroy();
    await px(`/instances/${o.id}/stop`, {});
    throw new Error(`${String(e)} stderr=${String(s.stderrTail).slice(-1500)}`, { cause: e });
  }
  inst.initMs = performance.now() - t0;
  inst.close = async () => { sock.destroy(); await px(`/instances/${o.id}/stop`, {}); };
  return inst;
}

export function sessionMcp(instId: string, token: string, name = 'guling') {
  return [{ type: 'http' as const, name, url: `${SBX_DP_BASE}/${instId}`, headers: [{ name: 'x-guling-session', value: token }] }];
}

export function agentText(updates: acp.SessionNotification[], sessionId: string): string {
  return updates.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === 'agent_message_chunk').map((u) => { const c = (u.update as { content: { type: string; text?: string } }).content; return c.type === 'text' ? (c.text ?? '') : ''; }).join('');
}

export function toolNames(sim: SimModelServer): string[] {
  return (sim.requests.at(-1)?.body.tools ?? []).map((t) => t.function.name).toSorted();
}
export function lastToolResults(sim: SimModelServer): string[] {
  return (sim.requests.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
}

/** New session + one prompt; returns what the model side saw. */
export async function ask(inst: AcpInstance, up: Upstream, cwd: string, text: string, mcpToken?: string) {
  if (mcpToken) up.creds.set(mcpToken, { inst: inst.id, tenant: 't1' });
  const s = await inst.connection.newSession({ cwd, mcpServers: mcpToken ? sessionMcp(inst.id, mcpToken) : [] });
  const before = up.sim.requests.length;
  // turn gate is per session: only this session's credential is "in a turn"
  if (mcpToken) up.activeTurns?.add(mcpToken);
  const r = await inst.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text }] }).finally(() => { if (mcpToken) up.activeTurns?.delete(mcpToken); });
  return { sessionId: s.sessionId, stopReason: r.stopReason, tools: toolNames(up.sim), toolResults: lastToolResults(up.sim), reply: agentText(inst.updates, s.sessionId), modelRequests: up.sim.requests.length - before, newSession: s };
}

// ---- internal package source view (ADR-0047 prototype): serves only the given tarballs, logs every request ----
export interface Registry { url: string; log: { t: number; method: string; path: string; stamp: string; ua?: string; status: number }[]; close(): Promise<void> }
export async function startRegistry(tarballs: string[], verifier?: StampVerifier, port = 0): Promise<Registry> {
  const { readFileSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const pk: Record<string, { name: string; version: string; file: string; bytes: Buffer; manifest: any }> = {};
  for (const f of tarballs) {
    const bytes = readFileSync(f);
    const manifest = JSON.parse(execFileSync('tar', ['-xzOf', f, 'package/package.json'], { encoding: 'utf8' }));
    pk[manifest.name] = { name: manifest.name, version: manifest.version, file: f.split('/').pop()!, bytes, manifest };
  }
  const reg: Registry = { url: '', log: [], close: async () => {} };
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const stampHdr = req.headers[STAMP_HEADER];
    let stamp = 'none';
    if (typeof stampHdr === 'string' && verifier) {
      const inst = (() => { try { return JSON.parse(Buffer.from(stampHdr.split('.')[0]!, 'base64url').toString()).inst; } catch { return '?'; } })();
      const v = verifier.verify(stampHdr, { inst, tenant: 't1' }, req.method ?? '', req.url ?? '/', Buffer.alloc(0));
      stamp = v.ok ? 'ok' : v.reason;
    }
    const done = (status: number, body: Buffer | string, type = 'application/json') => { reg.log.push({ t: Date.now(), method: req.method ?? '', path, stamp, ua: req.headers['user-agent'], status }); res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }).end(body); };
    const tar = /^\/-\/(.+\.tgz)$/.exec(path);
    if (tar) { const p = Object.values(pk).find((x) => x.file === tar[1]); return p ? done(200, p.bytes, 'application/octet-stream') : done(404, '{}'); }
    const p = pk[path.slice(1)];
    if (!p) return done(404, JSON.stringify({ error: 'not found' }));
    const integrity = 'sha512-' + createHash('sha512').update(p.bytes).digest('base64');
    const shasum = createHash('sha1').update(p.bytes).digest('hex');
    const { scripts, ...rest } = p.manifest;
    const v = { ...rest, ...(scripts ? { scripts } : {}), ...(scripts?.install || scripts?.postinstall || scripts?.preinstall ? { hasInstallScript: true } : {}), dist: { tarball: `http://127.0.0.1:18082/-/${p.file}`, integrity, shasum } };
    done(200, JSON.stringify({ name: p.name, 'dist-tags': { latest: p.version }, versions: { [p.version]: v }, time: { [p.version]: '2026-11-01T00:00:00.000Z' } }));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  reg.url = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
  reg.close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(() => r(null))); };
  return reg;
}
