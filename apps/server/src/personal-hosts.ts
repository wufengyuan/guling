// HTTP client of the personal runtime hosts (spec 039 design 3.5, `docs/04-api/openapi/runtime-host.yaml`). Each host has
// its own secret (no two equal, config.ts) and its own external supervisor. Typed launch parameters only; errors map to
// PersonalHostError codes the pool understands (507 budget, 409 conflict, 503 unavailable, 400 invalid).
import { PersonalHostError, type InstructionFile, type PersonalHostHealth, type PersonalHostInfo, type PersonalHosts, type PersonalLaunchSpec, type PrepareRequest, type PrepareResult, type ProfileMount, type SupervisorClient } from '@guling/core';
import type { ExecSpec, StdioChannel } from '@guling/kernel-port';
import { attachRemote } from '@guling/runtime-launcher';

export interface PersonalHostEntry {
  hostId: string;
  kernelVersion: string;
  url: string;
  secret: string;
  supervisor: SupervisorClient;
}

const codeOf = (status: number) => (status === 507 ? 'budget' : status === 409 ? 'conflict' : status === 404 ? 'not-found' : status === 400 || status === 422 ? 'invalid' : status === 429 ? 'conflict' : 'unavailable');
const id = encodeURIComponent;
/** Spec 042 T013 (security review L5): a read-skill answer is ≤ 64 KiB of content; anything past 256 KiB is refused unread. */
export const READ_SKILL_RESPONSE_MAX = 256 * 1024;

/** The response body as text, refused (unavailable) once it exceeds `max` bytes — never buffered past the cap. */
async function boundedText(res: Response, max: number, what: string): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new PersonalHostError('unavailable', `${what}: response too large`);
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new PersonalHostError('unavailable', `${what}: response too large`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpPersonalHosts implements PersonalHosts {
  private readonly entries: Map<string, PersonalHostEntry>;
  constructor(entries: readonly PersonalHostEntry[]) {
    this.entries = new Map(entries.map((e) => [e.hostId, e]));
  }
  private entry(hostId: string): PersonalHostEntry {
    const e = this.entries.get(hostId);
    if (e === undefined) throw new PersonalHostError('unavailable', 'unknown personal host');
    return e;
  }
  private async call(hostId: string, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<Response> {
    const e = this.entry(hostId);
    return fetch(`${e.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${e.secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  private async fail(res: Response, what: string): Promise<never> {
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    const reason = typeof body.code === 'string' ? body.code : undefined;
    // Security review M2: a 409 keeps the host's own code; `exists` (the instance id is in use) is not a lost race.
    const code = res.status === 409 && reason === 'exists' ? 'unavailable' : codeOf(res.status);
    throw new PersonalHostError(code, `${what}: HTTP ${res.status} ${reason ?? ''}`.trim(), reason);
  }

  hosts(): PersonalHostInfo[] {
    return [...this.entries.values()].map((e) => ({ hostId: e.hostId, kernelVersion: e.kernelVersion }));
  }

  async health(hostId: string): Promise<PersonalHostHealth> {
    // Authenticated: only then does the host report its pinned tenant (security review L1).
    const e = this.entry(hostId);
    const res = await fetch(`${e.url}/healthz`, { headers: { authorization: `Bearer ${e.secret}` }, redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (res.status !== 200) return this.fail(res, 'healthz');
    const h = (await res.json()) as Record<string, unknown>;
    if (h.class !== 'personal') throw new PersonalHostError('unavailable', 'host is not of class personal');
    const checks = (h.checks ?? {}) as Record<string, unknown>;
    return {
      sandbox: h.sandbox === 'available' ? 'available' : 'unavailable',
      form: h.form === 'production' ? 'production' : 'dev',
      checks: { userns: checks.userns === true, yama: checks.yama === true, nsdelegate: checks.nsdelegate === true },
      draining: h.draining !== false,
      pinnedTenant: typeof h.pinnedTenant === 'string' ? h.pinnedTenant : null,
      ...(typeof h.stampKeyId === 'string' ? { stampKeyId: h.stampKeyId } : {}),
      ...(typeof h.stampPublicKey === 'string' ? { stampPublicKey: h.stampPublicKey } : {}),
      instances: typeof h.instances === 'number' ? h.instances : Number.POSITIVE_INFINITY,
    };
  }

  async pin(hostId: string, tenantId: string): Promise<{ stampKeyId: string; stampPublicKey: string }> {
    const res = await this.call(hostId, 'POST', '/host/pin', { tenantId }, 10_000);
    if (res.status !== 200) return this.fail(res, 'pin');
    const body = (await res.json()) as { tenantId?: unknown; stampKeyId?: unknown; stampPublicKey?: unknown };
    if (body.tenantId !== tenantId || typeof body.stampKeyId !== 'string' || typeof body.stampPublicKey !== 'string') throw new PersonalHostError('unavailable', 'pin: malformed response');
    return { stampKeyId: body.stampKeyId, stampPublicKey: body.stampPublicKey };
  }

  async recycle(hostId: string): Promise<void> {
    const res = await this.call(hostId, 'POST', '/host/recycle', undefined, 10_000);
    if (res.status !== 202) return this.fail(res, 'recycle');
    await res.body?.cancel();
  }

  private async attach(hostId: string, instanceId: string, res: Response): Promise<StdioChannel> {
    if (res.status !== 201) return this.fail(res, 'launch');
    const e = this.entry(hostId);
    return attachRemote({ baseUrl: e.url, secret: e.secret }, instanceId, res, { killQuery: '?keepData=1' });
  }

  async launch(hostId: string, spec: PersonalLaunchSpec): Promise<StdioChannel> {
    return this.attach(hostId, spec.instanceId, await this.call(hostId, 'POST', '/instances', spec, 60_000));
  }

  async restart(hostId: string, instanceId: string, spec: PersonalLaunchSpec | undefined): Promise<StdioChannel> {
    return this.attach(hostId, instanceId, await this.call(hostId, 'POST', `/instances/${encodeURIComponent(instanceId)}/restart`, spec, 60_000));
  }

  async remove(hostId: string, instanceId: string, keepData: boolean): Promise<void> {
    const res = await this.call(hostId, 'DELETE', `/instances/${encodeURIComponent(instanceId)}?keepData=${keepData ? '1' : '0'}`);
    if (!res.ok && res.status !== 404) return this.fail(res, 'remove');
    await res.body?.cancel();
  }

  async removeRetained(hostId: string, instanceId: string): Promise<void> {
    const res = await this.call(hostId, 'DELETE', `/instances/${encodeURIComponent(instanceId)}?keepData=0&onlyIfRetained=1`);
    if (!res.ok && res.status !== 404) return this.fail(res, 'remove');
    await res.body?.cancel();
  }

  async instructions(hostId: string, instanceId: string, files: InstructionFile[]): Promise<void> {
    const res = await this.call(hostId, 'PUT', `/instances/${encodeURIComponent(instanceId)}/instructions`, { files });
    if (res.status !== 204) return this.fail(res, 'instructions');
    await res.body?.cancel();
  }

  // ── Spec 040 design 4.6 ──
  async prepare(hostId: string, instanceId: string, r: PrepareRequest): Promise<PrepareResult> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/prepare`, r, 64 * 120_000 + 60_000);
    if (res.status === 422) {
      const body = (await res.json().catch(() => ({}))) as { details?: string[] };
      try {
        return JSON.parse(body.details?.[0] ?? '') as PrepareResult;
      } catch {
        return { exit: 1, ms: 0, served: [], present: [], report: '' };
      }
    }
    if (res.status !== 200) return this.fail(res, 'prepare');
    return (await res.json()) as PrepareResult;
  }

  async verify(hostId: string, instanceId: string, r: { generation: number; exec: ExecSpec; profileFiles: { name: string; content: string }[]; profile: ProfileMount }): Promise<{ code: number; stdout: string; ms: number }> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/verify`, r, 120_000);
    if (res.status !== 200) return this.fail(res, 'verify');
    return (await res.json()) as { code: number; stdout: string; ms: number };
  }

  async rebuild(hostId: string, instanceId: string): Promise<void> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/rebuild`, undefined, 60_000);
    if (res.status !== 204) return this.fail(res, 'rebuild');
    await res.body?.cancel();
  }

  async workspaceOp(hostId: string, instanceId: string, op: 'quarantine' | 'index-skills' | 'reset', cwd?: string): Promise<Record<string, unknown>> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/workspace-ops`, { op, ...(cwd === undefined ? {} : { cwd }) }, 150_000);
    if (res.status !== 200) return this.fail(res, 'workspace-ops');
    return (await res.json()) as Record<string, unknown>;
  }

  /** Spec 042 AC10: the host's `read-skill` workspace operation (10 s); the pool checks the response shape. */
  async readSkill(hostId: string, instanceId: string, cwd: string, name: string): Promise<unknown> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/workspace-ops`, { op: 'read-skill', cwd, name }, 20_000);
    if (res.status !== 200) return this.fail(res, 'read-skill');
    return JSON.parse(await boundedText(res, READ_SKILL_RESPONSE_MAX, 'read-skill')) as unknown;
  }

  async workspaceExport(hostId: string, instanceId: string): Promise<ReadableStream<Uint8Array>> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/workspace-ops`, { op: 'export' }, 150_000);
    if (res.status !== 200 || res.body === null) return this.fail(res, 'workspace-export');
    return res.body as ReadableStream<Uint8Array>;
  }

  async dropGenerations(hostId: string, instanceId: string, keep: number): Promise<void> {
    const res = await this.call(hostId, 'POST', `/instances/${id(instanceId)}/drop-generations`, { keep });
    if (res.status !== 204) return this.fail(res, 'drop-generations');
    await res.body?.cancel();
  }

  async supervisor(hostId: string): Promise<{ instance: string; clean: boolean }> {
    const v = await this.entry(hostId).supervisor.verify();
    return { instance: v.runnerInstance, clean: v.clean };
  }

  async list(hostId: string): Promise<{ instanceId: string; dataRetained: boolean; memoryCurrentBytes?: number; dataUsedBytes?: number }[]> {
    const res = await this.call(hostId, 'GET', '/instances', undefined, 10_000);
    if (res.status !== 200) return this.fail(res, 'list');
    return ((await res.json()) as { instanceId: string; dataRetained?: boolean; memoryCurrentBytes?: number; dataUsedBytes?: number }[]).map((i) => ({
      instanceId: i.instanceId, dataRetained: i.dataRetained === true,
      ...(i.memoryCurrentBytes === undefined ? {} : { memoryCurrentBytes: i.memoryCurrentBytes }), ...(i.dataUsedBytes === undefined ? {} : { dataUsedBytes: i.dataUsedBytes }),
    }));
  }
}
