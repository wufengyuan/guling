// server → data runner control API (spec 044 design 6, docs/04-api/openapi/data-plugin-runner.yaml): mTLS with the client
// identity `server`, the runner's control key (OpenBao platform/server/data-runner/<id>), the runner's tenant checked in
// its server certificate (SAN `tenant-<id>.data-runner`) against DATA_RUNNERS (security L1), never a redirect (node https
// does not follow any; a 3xx is a failure, security L2), bounded responses. The archive is streamed as given.
import { request } from 'node:https';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { DataRunnerError, dataPlugins } from '@guling/core';

type Control = dataPlugins.DataRunnerControl;
const STATE_LIMIT = 256 * 1024;
const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').slice(0, 32) : []);
const TOOLS_LIMIT = 4 * 1024 * 1024;

export interface DataRunnerClientOptions {
  runners: readonly dataPlugins.DataRunnerRef[];
  /** Control key per runner id. */
  keys: Readonly<Record<string, string>>;
  tls: { ca: string; cert: string; key: string };
}

export class HttpDataRunnerControl implements Control {
  private readonly o: DataRunnerClientOptions;
  constructor(o: DataRunnerClientOptions) {
    this.o = o;
  }

  private send(runnerId: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body: Buffer | undefined, contentType: string, limit: number, timeoutMs: number): Promise<{ status: number; text: string }> {
    const r = this.o.runners.find((x) => x.runnerId === runnerId);
    const key = this.o.keys[runnerId];
    if (r === undefined || key === undefined) return Promise.reject(new DataRunnerError('runner-unknown'));
    const san = dataPlugins.runnerTenantSan(r.tenantId);
    return new Promise((resolve, reject) => {
      const req = request(new URL(path, r.url), {
        method,
        ca: this.o.tls.ca,
        cert: this.o.tls.cert,
        key: this.o.tls.key,
        minVersion: 'TLSv1.3',
        timeout: timeoutMs,
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': contentType, 'content-length': String(body.length) }) },
        checkServerIdentity: (host: string, cert: PeerCertificate) => {
          const e = checkServerIdentity(host, cert);
          if (e !== undefined) return e;
          const names = (cert.subjectaltname ?? '').split(',').map((x) => x.trim());
          return names.includes(`DNS:${san}`) ? undefined : new Error('runner certificate does not name the pinned tenant');
        },
      }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return reject(new DataRunnerError('redirect'));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > limit) req.destroy(new DataRunnerError('response-too-large'));
          else chunks.push(c);
        });
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => reject(new DataRunnerError('runner-unavailable')));
      });
      req.on('timeout', () => req.destroy(new DataRunnerError('runner-timeout')));
      req.on('error', (e) => reject(e instanceof DataRunnerError ? e : new DataRunnerError('runner-unavailable')));
      req.end(body);
    });
  }

  private async json(runnerId: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown, limit = STATE_LIMIT, timeoutMs = 15_000): Promise<{ status: number; value: unknown }> {
    const r = await this.send(runnerId, method, path, body === undefined ? undefined : Buffer.from(JSON.stringify(body)), 'application/json', limit, timeoutMs);
    let value: unknown;
    try {
      value = r.text === '' ? undefined : JSON.parse(r.text);
    } catch {
      value = undefined;
    }
    return { status: r.status, value };
  }

  private static fail(r: { status: number; value: unknown }): DataRunnerError {
    const code = (r.value as { code?: unknown } | undefined)?.code;
    return new DataRunnerError(typeof code === 'string' && /^[a-z0-9-]{1,40}$/.test(code) ? code : `http-${r.status}`);
  }

  async state(runnerId: string): Promise<dataPlugins.RunnerStateView> {
    const r = await this.json(runnerId, 'GET', '/v1/state');
    if (r.status !== 200) throw HttpDataRunnerControl.fail(r);
    const v = r.value as Record<string, unknown> | undefined;
    if (v === undefined || typeof v.runnerId !== 'string' || typeof v.tenantId !== 'string' || typeof v.bootNonce !== 'string' || !Array.isArray(v.sandboxes)) throw new DataRunnerError('state-malformed');
    const sandboxes = (v.sandboxes as Record<string, unknown>[]).filter((s) => typeof s?.sandboxKey === 'string' && dataPlugins.SANDBOX_KEY.test(s.sandboxKey as string)).map((s): dataPlugins.RunnerSandboxView => ({
      sandboxKey: s.sandboxKey as string, state: (s.state === 'ready' || s.state === 'starting' ? s.state : 'exited') as 'starting' | 'ready' | 'exited',
      restarts: Number.isInteger(s.restarts) ? (s.restarts as number) : 0, credentialLeaks: Number.isInteger(s.credentialLeaks) ? (s.credentialLeaks as number) : 0,
      // Spec 046 (security L8): the sandbox's transport as the runner reports it (absent from older runners = stdio);
      // anything unrecognised is kept as 'unknown' so the comparison with the declaration fails closed.
      transport: s.transport === undefined ? ('stdio' as const) : s.transport === 'stdio' || s.transport === 'http' ? s.transport : ('unknown' as const),
      ...(s.exitReason === 'process' || s.exitReason === 'session-lost' || s.exitReason === 'tunnel-abuse' ? { exitReason: s.exitReason as 'process' | 'session-lost' | 'tunnel-abuse' } : {}),
    }));
    // Spec 046 AC11: the transports the runner supports (absent = stdio only); unknown spellings are dropped.
    const transports = Array.isArray(v.transports) ? (v.transports as unknown[]).filter((t): t is 'stdio' | 'http' => t === 'stdio' || t === 'http') : ['stdio' as const];
    return { runnerId: v.runnerId, tenantId: v.tenantId, bootNonce: v.bootNonce, interfaceAddresses: strings(v.interfaceAddresses), controlSubnets: strings(v.controlSubnets).slice(0, 8), transports, sandboxes };
  }

  async resolve(runnerId: string, hostname: string): Promise<{ a: string[]; aaaa: string[] }> {
    const r = await this.json(runnerId, 'POST', '/v1/resolve', { hostname }, STATE_LIMIT, 10_000);
    if (r.status !== 200) throw HttpDataRunnerControl.fail(r);
    const v = r.value as { a?: unknown; aaaa?: unknown; error?: unknown };
    return { a: strings(v.a), aaaa: strings(v.aaaa) };
  }

  async install(runnerId: string, archiveSha256: string, bytes: Buffer): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(archiveSha256)) throw new DataRunnerError('archive-mismatch');
    const r = await this.send(runnerId, 'PUT', `/v1/installs/${archiveSha256}`, bytes, 'application/octet-stream', STATE_LIMIT, 300_000);
    if (r.status !== 200) {
      let code = `http-${r.status}`;
      try {
        code = (JSON.parse(r.text) as { code?: string }).code ?? code;
      } catch {
        // keep the status code
      }
      throw new DataRunnerError(code.slice(0, 40));
    }
  }

  async putSandbox(runnerId: string, sandboxKey: string, spec: dataPlugins.SandboxSpec): Promise<dataPlugins.RunnerSandboxView> {
    const r = await this.json(runnerId, 'PUT', `/v1/sandboxes/${sandboxKey}`, spec, STATE_LIMIT, 60_000);
    if (r.status !== 200) throw HttpDataRunnerControl.fail(r);
    const v = r.value as { state?: unknown; restarts?: unknown; credentialLeaks?: unknown };
    return { sandboxKey, state: v.state === 'ready' || v.state === 'starting' ? v.state : 'exited', restarts: Number(v.restarts ?? 0), credentialLeaks: Number(v.credentialLeaks ?? 0) };
  }

  async deleteSandbox(runnerId: string, sandboxKey: string): Promise<void> {
    const r = await this.json(runnerId, 'DELETE', `/v1/sandboxes/${sandboxKey}`);
    if (r.status !== 204 && r.status !== 200 && r.status !== 404) throw HttpDataRunnerControl.fail(r);
  }

  async putPins(runnerId: string, sandboxKey: string, sources: { index: number; pins: string[] }[]): Promise<void> {
    const r = await this.json(runnerId, 'PUT', `/v1/sandboxes/${sandboxKey}/pins`, { sources });
    if (r.status !== 204 && r.status !== 200) throw HttpDataRunnerControl.fail(r);
  }

  async tools(runnerId: string, sandboxKey: string): Promise<(dataPlugins.ObservedTool & { signatureSha256: string; tooLarge: boolean })[]> {
    const r = await this.json(runnerId, 'GET', `/v1/sandboxes/${sandboxKey}/tools`, undefined, TOOLS_LIMIT, 30_000);
    if (r.status !== 200) throw HttpDataRunnerControl.fail(r);
    if (!Array.isArray(r.value)) throw new DataRunnerError('tools-malformed');
    return (r.value as Record<string, unknown>[]).filter((t) => typeof t?.name === 'string' && typeof t.signatureSha256 === 'string').slice(0, 256).map((t) => ({
      name: t.name as string, ...(typeof t.description === 'string' ? { description: t.description } : {}), ...(t.inputSchema !== undefined && typeof t.inputSchema === 'object' ? { inputSchema: t.inputSchema } : {}),
      signatureSha256: t.signatureSha256 as string, tooLarge: t.tooLarge === true,
    }));
  }

  async recycle(runnerId: string): Promise<void> {
    const r = await this.json(runnerId, 'POST', '/v1/recycle');
    if (r.status !== 202) throw HttpDataRunnerControl.fail(r);
  }
}
