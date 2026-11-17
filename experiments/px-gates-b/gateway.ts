// PX-E10 prototype (NOT product), driver side: the data gateway as an extension of the tool bus (ADR-0046 "数据网关")
// plus the runner-side checks that hold credentials. Receives session MCP requests from a personal instance through
// its `dp` relay (signed stamps), mounts each data MCP server under its original server name, gates `tools/call` on
// an active turn, runs the PEP (catalog = confirmed ∩ space whitelist, purpose, level ≤ L2 for personal instances,
// write -> approval), resolves handles, calls the runner over the sandbox's stdio (ACP bridge of the host prototype),
// voids results that carry a credential literal, handle-izes declared identifier fields, treats unregistered
// identifiers as L3 (trimmed for personal instances) and writes the audit record synchronously (failure voids).
import { appendFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { compileFormats, scanRequest } from '../../packages/core/src/egress-guard.ts';
import { STAMP_HEADER, StampVerifier, type HostRegistration } from '../px-gates/host/stamp.ts';

export interface ToolDecl { name: string; access: 'read' | 'write'; level: 'L0' | 'L1' | 'L2' | 'L3'; purposes: string[]; identifierFields: { path: string; entity: string; prefix?: string }[]; handleParams: { param: string; entity: string }[]; scopeSupport: 'none' | 'claims' }
export interface Install { id: string; tenant: string; serverName: string; runner: Runner; confirmed: Map<string, ToolDecl>; credentials: string[] }
export interface Session { token: string; inst: string; tenant: string; member: string; space: string; purpose: string; scope: 'space' | 'own'; origin: 'personal-instance' }
const RANK = { L0: 0, L1: 1, L2: 2, L3: 3 } as const;

export class Runner {
  private sock!: Socket;
  private buf = '';
  private next = 1;
  private readonly pending = new Map<number, (m: any) => void>();
  tools: any[] = [];
  readonly id: string;
  private readonly bridgePort: number;
  constructor(id: string, bridgePort = 17801) { this.id = id; this.bridgePort = bridgePort; }
  async start(): Promise<void> {
    this.sock = connect(this.bridgePort, '127.0.0.1');
    await new Promise<void>((r, j) => { this.sock.once('connect', () => r()); this.sock.once('error', j); });
    this.sock.write(`${this.id}\n`);
    this.sock.on('data', (d) => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); try { const m = JSON.parse(line); this.pending.get(m.id)?.(m); this.pending.delete(m.id); } catch { /* not JSON */ } } });
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guling-data-gateway-proto', version: '0' } }, 30_000);
    this.sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    this.tools = (await this.rpc('tools/list', {})).result?.tools ?? [];
  }
  rpc(method: string, params: unknown, timeoutMs = 15_000): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve({ error: { code: -32000, message: 'runner-timeout' } }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close() { this.sock?.destroy(); }
}

/** `rows[].patient_id` style paths: apply fn to each addressed string. */
function mapPath(obj: any, path: string, fn: (v: string) => string): number {
  const parts = path.split('.');
  let n = 0;
  const walk = (o: any, i: number): void => {
    if (o == null) return;
    if (i === parts.length - 1) {
      const k = parts[i]!.replace(/\[\]$/, '');
      if (parts[i]!.endsWith('[]')) { if (Array.isArray(o[k])) o[k] = o[k].map((v: any) => (typeof v === 'string' ? (n++, fn(v)) : v)); }
      else if (typeof o[k] === 'string') { o[k] = fn(o[k]); n++; }
      return;
    }
    const k = parts[i]!.replace(/\[\]$/, '');
    if (parts[i]!.endsWith('[]')) { for (const x of o[k] ?? []) walk(x, i + 1); } else walk(o[k], i + 1);
  };
  walk(obj, 0);
  return n;
}

export class DataGateway {
  url = '';
  readonly installs = new Map<string, Install>(); // serverName -> install (one tenant in this prototype)
  readonly sessions = new Map<string, Session>();
  readonly activeTurns = new Set<string>(); // session tokens; published by the runtime host
  readonly spaceWhitelist = new Map<string, Set<string>>(); // space -> "server:tool"
  readonly handles = new Map<string, { install: string; entity: string; value: string }>();
  readonly alerts: Record<string, unknown>[] = [];
  readonly timings: Record<string, number>[] = [];
  auditFail = false;
  private readonly verifier: StampVerifier;
  private readonly key = randomBytes(32);
  private readonly formats = compileFormats([{ name: 'synth-patient-id', pattern: 'P\\d{4}' }]);
  private server!: Server;
  readonly auditFile: string;
  constructor(hosts: Map<string, HostRegistration>, auditFile: string) { this.verifier = new StampVerifier(hosts); this.auditFile = auditFile; }

  handleFor(install: string, entity: string, value: string): string {
    const h = 'h_' + createHmac('sha256', this.key).update(`${install}|${entity}|${value}`).digest('base64url').slice(0, 12);
    this.handles.set(h, { install, entity, value });
    return h;
  }
  private audit(rec: Record<string, unknown>): void {
    if (this.auditFail) throw new Error('audit-store-unavailable');
    appendFileSync(this.auditFile, JSON.stringify({ t: new Date().toISOString(), origin: 'personal-instance', note: '来自个人实例的调用无法区分是成员、模型还是插件代码发起', ...rec }) + '\n');
  }
  catalog(s: Session, inst: Install): ToolDecl[] {
    const wl = this.spaceWhitelist.get(s.space) ?? new Set();
    return [...inst.confirmed.values()].filter((t) => wl.has(`${inst.serverName}:${t.name}`));
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { void this.handle(req.method ?? '', req.url ?? '/', req.headers, Buffer.concat(chunks)).then(({ status, body }) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); }); });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://host.docker.internal:${(this.server.address() as AddressInfo).port}`;
  }
  async close() { this.server.closeAllConnections(); await new Promise((r) => this.server.close(() => r(null))); for (const i of this.installs.values()) i.runner.close(); }

  async handle(method: string, url: string, headers: Record<string, any>, body: Buffer): Promise<{ status: number; body?: unknown }> {
    const t0 = performance.now();
    const token = typeof headers['x-guling-session'] === 'string' ? headers['x-guling-session'] : '';
    const s = this.sessions.get(token);
    const v = this.verifier.verify(typeof headers[STAMP_HEADER] === 'string' ? headers[STAMP_HEADER] : undefined, s ? { inst: s.inst, tenant: s.tenant } : undefined, method, url, body);
    if (!v.ok || !s) return { status: 403, body: { error: 'stamp', reason: v.ok ? 'unknown-session' : v.reason } };
    const m = /^\/mcp\/([a-z0-9-]+)(?:\/([A-Za-z0-9_-]+))?$/.exec(url.split('?')[0]!);
    if (!m || m[1] !== s.inst) return { status: 403, body: { error: 'path' } };
    if (method === 'GET') return { status: 405 };
    if (method === 'DELETE') return { status: 200 };
    let msg: any; try { msg = JSON.parse(body.toString('utf8')); } catch { return { status: 400 } }
    if (msg.id === undefined) return { status: 202 };
    const ok = (result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id: msg.id, result } });
    const refuse = (reason: string, extra: Record<string, unknown> = {}) => ok({ isError: true, content: [{ type: 'text', text: `古灵数据网关拒绝：${reason}` }], _meta: { reason, ...extra } });
    // Turn gate (PX-E2 finding: only tools/call, DSH handshakes MCP at session/new outside any turn).
    if (msg.method === 'tools/call' && !this.activeTurns.has(token)) {
      try { this.audit({ session: token.slice(0, 10), member: s.member, server: m[2], tool: msg.params?.name, decision: 'deny', reason: 'no-active-turn' }); } catch { /* still denied */ }
      return { status: 409, body: { error: 'no-active-turn' } };
    }
    const inst = this.installs.get(m[2] ?? '');
    if (!inst || inst.tenant !== s.tenant) return { status: 404, body: { error: 'no-such-server' } };
    const tVerify = performance.now() - t0;
    if (msg.method === 'initialize') return ok({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: inst.serverName, version: 'guling-data-gateway' } });
    if (msg.method === 'ping') return ok({});
    if (msg.method === 'tools/list') {
      const cat = this.catalog(s, inst);
      return ok({ tools: inst.runner.tools.filter((t) => cat.some((c) => c.name === t.name)) });
    }
    if (msg.method !== 'tools/call') return { status: 200, body: { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } } };
    const name = String(msg.params?.name ?? '');
    const args = { ...msg.params?.arguments };
    const tool = this.catalog(s, inst).find((t) => t.name === name);
    const base = { session: token.slice(0, 10), inst: s.inst, tenant: s.tenant, member: s.member, space: s.space, purpose: s.purpose, install: inst.id, server: inst.serverName, tool: name };
    const deny = (reason: string) => { try { this.audit({ ...base, decision: 'deny', reason }); } catch { /* denied anyway */ } return refuse(reason); };
    if (!tool) return deny('not-in-catalog');
    if (!tool.purposes.includes(s.purpose)) return deny('purpose');
    if (RANK[tool.level] > RANK.L2) return deny('level-exceeds-personal-instance');
    if (tool.access === 'write') return deny('needs-approval');
    if (tool.scopeSupport === 'none' && s.scope !== 'space') return deny('scope-unsupported');
    for (const hp of tool.handleParams) {
      const h = this.handles.get(String(args[hp.param] ?? ''));
      if (!h || h.install !== inst.id || h.entity !== hp.entity) return deny(`bad-handle:${hp.param}`);
      args[hp.param] = h.value;
    }
    const tPep = performance.now();
    const r = await inst.runner.rpc('tools/call', { name, arguments: args });
    const tRunner = performance.now();
    const raw = JSON.stringify(r);
    // Runner-side credential literal scan (the runner holds the credentials; the gateway prototype plays that role).
    const leaked = inst.credentials.filter((c) => c && raw.includes(c));
    if (leaked.length) { this.alerts.push({ t: Date.now(), alert: 'credential-literal-in-result', install: inst.id, tool: name, count: leaked.length }); try { this.audit({ ...base, decision: 'voided', reason: 'credential-literal' }); } catch { /* */ } return refuse('result-voided-credential'); }
    if (r.error) { try { this.audit({ ...base, decision: 'error', reason: r.error.message }); } catch { /* */ } return refuse(`runner-error:${r.error.message}`); }
    const text = r.result?.content?.[0]?.text ?? '';
    let data: any; try { data = JSON.parse(text); } catch { data = { text }; }
    let handled = 0;
    for (const f of tool.identifierFields) handled += mapPath(data, f.path, (val) => (f.prefix && val.startsWith(f.prefix) ? f.prefix : '') + this.handleFor(inst.id, f.entity, f.prefix ? val.replace(f.prefix, '') : val));
    // Unregistered identifiers anywhere in the result -> L3 -> trimmed for a personal instance session.
    const findings: string[] = [];
    const trim = (o: any): any => {
      if (typeof o === 'string') { const h = scanRequest(o, this.formats); if (h.length) { findings.push(...h.map((x) => x.rule)); return '[已裁剪：疑似未登记标识，按 L3 处理]'; } return o; }
      if (Array.isArray(o)) return o.map(trim);
      if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, trim(x)]));
      return o;
    };
    data = trim(data);
    const tPost = performance.now();
    try { this.audit({ ...base, decision: 'allow', level: tool.level, handled, sensitiveFindings: findings, bytes: text.length, ms: +(tPost - t0).toFixed(1) }); }
    catch { this.alerts.push({ t: Date.now(), alert: 'audit-failed', tool: name }); return refuse('audit-failed-result-voided'); }
    const tAudit = performance.now();
    this.timings.push({ verify: tVerify, pep: tPep - t0 - tVerify, runner: tRunner - tPep, post: tPost - tRunner, audit: tAudit - tPost, total: tAudit - t0 });
    return ok({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(r.result?.isError && { isError: true }) });
  }
}
