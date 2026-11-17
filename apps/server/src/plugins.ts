// Spec 038 design 4: HTTP adapters of the plugin runner control API (plugin-runner.yaml, per-runner control key) and of
// the data plane's plugin catalog control (data-plane-internal.yaml, one-time internal token bound to the runner).
import { randomUUID } from 'node:crypto';
import { RunnerLoadError, type PluginCatalogControl, type PluginManifestTool, type PluginProblem, type RunnerControl, type RunnerLoadRequest, type RunnerState } from '@guling/core';
import type { Ed25519TokenSigner } from '@guling/crypto';

const MAX_STATE_BYTES = 8 * 1024;

/** Reads a response body as a stream and stops at `limit` bytes (independent review L2: never read first, then check). */
export async function readBounded(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('response too large');
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error('response too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class HttpRunnerControl implements RunnerControl {
  private readonly runners: ReadonlyMap<string, { url: string; key: string }>;
  constructor(runners: ReadonlyMap<string, { url: string; key: string }>) {
    this.runners = runners;
  }

  private target(runnerId: string): { url: string; key: string } {
    const t = this.runners.get(runnerId);
    if (t === undefined) throw new Error(`unknown runner ${runnerId}`);
    return t;
  }

  private request(runnerId: string, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 10_000): Promise<Response> {
    const t = this.target(runnerId);
    // Never follow a redirect: the control key would travel elsewhere.
    return fetch(`${t.url.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { authorization: `Bearer ${t.key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async state(runnerId: string): Promise<RunnerState> {
    const res = await this.request(runnerId, 'GET', '/state');
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`runner HTTP ${res.status}`);
    }
    const s = JSON.parse(await readBounded(res, MAX_STATE_BYTES)) as RunnerState;
    if (typeof s !== 'object' || s === null || (s.sandbox !== 'gvisor' && s.sandbox !== 'unavailable' && s.sandbox !== 'pending') || (s.class !== 'trial' && s.class !== 'production')) throw new Error('runner state malformed');
    return { ...s, loaded: s.loaded ?? null, tenantId: s.tenantId ?? null, rootLimits: s.rootLimits === 'supervised' ? 'supervised' : s.rootLimits === 'strict' ? 'strict' : undefined, keyCheck: s.keyCheck === 'shape' ? 'shape' : s.keyCheck === 'strict' ? 'strict' : undefined };
  }

  async load(runnerId: string, req: RunnerLoadRequest): Promise<void> {
    // The runner verifies the plugin in one list sandbox (≤ 20 s) before answering.
    const res = await this.request(runnerId, 'POST', '/load', req, 45_000);
    if (res.status === 200) {
      await res.body?.cancel();
      return;
    }
    let code = 'load-failed';
    try {
      const body = JSON.parse(await readBounded(res, MAX_STATE_BYTES)) as { code?: unknown };
      if (typeof body.code === 'string' && /^[a-z-]{1,40}$/.test(body.code)) code = body.code;
    } catch {
      // keep load-failed
    }
    throw new RunnerLoadError(code);
  }

  async recycle(runnerId: string): Promise<void> {
    const res = await this.request(runnerId, 'POST', '/recycle', undefined, 5_000);
    await res.body?.cancel();
    if (res.status !== 202 && res.status !== 200) throw new Error(`runner HTTP ${res.status}`);
  }
}

export class DataPlanePluginCatalog implements PluginCatalogControl {
  private readonly baseUrl: string;
  private readonly signer: Ed25519TokenSigner;
  constructor(baseUrl: string, signer: Ed25519TokenSigner) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signer = signer;
  }

  private async post(path: string, runnerId: string, timeoutMs: number): Promise<Response> {
    const token = this.signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: randomUUID(), runnerId }, 60);
    return fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ runnerId }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async refresh(runnerId: string): Promise<{ collected: boolean; manifest: PluginManifestTool[]; manifestHash: string | null; problems: PluginProblem[] }> {
    const res = await this.post('/internal/plugins/refresh', runnerId, 20_000);
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`data plane HTTP ${res.status}`);
    }
    const body = JSON.parse(await readBounded(res, 512 * 1024)) as { collected: boolean; manifest: PluginManifestTool[]; manifestHash: string | null; problems: PluginProblem[] };
    return { collected: body.collected === true, manifest: Array.isArray(body.manifest) ? body.manifest : [], manifestHash: typeof body.manifestHash === 'string' ? body.manifestHash : null, problems: Array.isArray(body.problems) ? body.problems : [] };
  }

  async evict(runnerId: string): Promise<void> {
    // The data plane waits up to 15 s for in-flight calls before confirming.
    const res = await this.post('/internal/plugins/evict', runnerId, 25_000);
    // Only an explicit confirmation counts (security review L1).
    const body = res.status === 200 ? ((await readBounded(res, 4096).then((t) => JSON.parse(t) as unknown).catch(() => undefined)) as { evicted?: unknown } | undefined) : (await res.body?.cancel(), undefined);
    if (body?.evicted !== true) throw new Error(`data plane eviction not confirmed (HTTP ${res.status})`);
  }
}
