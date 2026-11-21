// HTTP client of the intake hosts (spec 041 design 4, `runtime-host.yaml` `/intake/*`): the personal host image run with
// HOST_CLASS=intake. Each host has its own secret (as personal hosts). Errors carry the host's reason code only.
import { IntakeHostError, type IntakeHost } from '@guling/core';

export interface IntakeHostEntry {
  hostId: string;
  kernelVersion: string;
  url: string;
  secret: string;
}

const CODE = /^[a-z][a-z0-9-]{1,48}$/;

export class HttpIntakeHosts implements IntakeHost {
  private readonly entries: Map<string, IntakeHostEntry>;
  constructor(entries: readonly IntakeHostEntry[]) {
    this.entries = new Map(entries.map((e) => [e.hostId, e]));
  }

  hosts() {
    return [...this.entries.values()].map((e) => ({ hostId: e.hostId, kernelVersion: e.kernelVersion }));
  }

  private async post(hostId: string, path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const e = this.entries.get(hostId);
    if (e === undefined) throw new IntakeHostError('intake-unavailable');
    let res: Response;
    try {
      res = await fetch(`${e.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${e.secret}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new IntakeHostError((error as Error).name === 'TimeoutError' ? 'intake-timeout' : 'intake-unavailable');
    }
    if (res.status >= 300) {
      const b = (await res.json().catch(() => ({}))) as { code?: unknown };
      throw new IntakeHostError(typeof b.code === 'string' && CODE.test(b.code) ? b.code : res.status === 503 ? 'intake-busy' : 'intake-crash');
    }
    return res;
  }

  private async json(hostId: string, path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const res = await this.post(hostId, path, body, timeoutMs);
    try {
      return (await res.json()) as Record<string, unknown>;
    } catch {
      throw new IntakeHostError('intake-report-invalid');
    }
  }

  async scan(hostId: string, r: { job: string; archive: Buffer; formats: unknown[]; pathHmacKey: Buffer }) {
    const b = await this.json(hostId, '/intake/scan', { job: r.job, archiveBase64: r.archive.toString('base64'), formats: r.formats, pathHmacKeyBase64: r.pathHmacKey.toString('base64') }, 180_000);
    if (b.report === undefined) throw new IntakeHostError('intake-report-invalid');
    return b.report;
  }

  async vuln(hostId: string, r: { job: string; sbom: unknown }) {
    const b = await this.json(hostId, '/intake/vuln', r, 180_000);
    if (b.result === undefined) throw new IntakeHostError('intake-report-invalid');
    return { result: b.result, vulndbSha256: typeof b.vulndbSha256 === 'string' ? b.vulndbSha256 : undefined };
  }

  async reference(hostId: string, r: { job: string; runs: unknown[]; env: Record<string, string>; verify: unknown[] }) {
    const b = await this.json(hostId, '/intake/reference', r, 600_000);
    if (typeof b.code !== 'number' || !Array.isArray(b.verify)) throw new IntakeHostError('intake-report-invalid');
    // Spec 050: the served list (launcher-filtered); the worker re-filters it to the archive's own packages.
    const served = Array.isArray(b.served) ? (b.served as unknown[]).flatMap((x) => (typeof (x as { name?: unknown })?.name === 'string' && typeof (x as { version?: unknown })?.version === 'string' ? [{ name: (x as { name: string }).name, version: (x as { version: string }).version }] : [])) : [];
    return { code: b.code, tail: typeof b.tail === 'string' ? b.tail : '', verify: (b.verify as { policy: string; code: number; stdout: string }[]).map((v) => ({ policy: String(v.policy), code: Number(v.code), stdout: String(v.stdout) })), served };
  }

  async readFile(hostId: string, r: { job: string; archive: Buffer; package: { name: string; version: string }; path: string }) {
    const b = await this.json(hostId, '/intake/read-file', { job: r.job, archiveBase64: r.archive.toString('base64'), package: r.package, path: r.path }, 120_000);
    if (typeof b.base64 !== 'string') throw new IntakeHostError('intake-report-invalid');
    return Buffer.from(b.base64, 'base64');
  }

  async done(hostId: string, job: string) {
    const res = await this.post(hostId, '/intake/done', { job }, 30_000).catch((error: unknown) => {
      if (error instanceof IntakeHostError && error.code === 'not-found') return undefined;
      throw error;
    });
    await res?.body?.cancel();
  }

  async health(hostId: string) {
    const e = this.entries.get(hostId);
    if (e === undefined) throw new IntakeHostError('intake-unavailable');
    const res = await fetch(`${e.url}/healthz`, { headers: { authorization: `Bearer ${e.secret}` }, redirect: 'error', signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    if (res === undefined || res.status !== 200) throw new IntakeHostError('intake-unavailable');
    const b = (await res.json()) as { bootNonce?: unknown; vulndbSha256?: unknown };
    if (typeof b.bootNonce !== 'string') throw new IntakeHostError('intake-unavailable');
    return { bootNonce: b.bootNonce, ...(typeof b.vulndbSha256 === 'string' ? { vulndbSha256: b.vulndbSha256 } : {}) };
  }

  async recycle(hostId: string) {
    const res = await this.post(hostId, '/host/recycle', undefined, 10_000);
    await res.body?.cancel();
  }
}
