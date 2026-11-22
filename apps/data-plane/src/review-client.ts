// Review client of the data plane (spec 022 AC6 / AC13): tool results and connector metadata go to the model gateway's
// internal review endpoint (MODEL_GATEWAY_REVIEW_URL, app network) with a short-lived service token (`sub: data-plane`,
// `aud: model-gateway`, `typ: review`). node:http, no redirects followed; any non-200, malformed answer or timeout rejects
// (the caller refuses: fail closed). Unit text is never logged.
import { request } from 'node:http';
import type { ReviewPort } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';

type Verdicts = { injection: boolean; identifiers: boolean }[];

export class ReviewClient {
  private readonly url: URL;
  private readonly signer: ServiceTokenSigner;
  constructor(o: { url: string; signer: ServiceTokenSigner }) {
    this.url = new URL('/internal/review', o.url);
    if (this.url.protocol !== 'http:' && this.url.protocol !== 'https:') throw new Error('MODEL_GATEWAY_REVIEW_URL must be http(s)');
    this.signer = o.signer;
  }

  private post(body: unknown, deadlineMs: number): Promise<Verdicts> {
    const payload = JSON.stringify(body);
    const token = this.signer.sign({ sub: 'data-plane', aud: 'model-gateway', typ: 'review' }, 60);
    return new Promise<Verdicts>((resolve, reject) => {
      const req = request(this.url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: `Bearer ${token}`, 'x-review-deadline-ms': String(deadlineMs) }, signal: AbortSignal.timeout(deadlineMs + 1000) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1024 * 1024) res.destroy(new Error('review answer too large'));
          else chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`review status ${res.statusCode ?? 0}`));
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { results?: unknown };
            if (!Array.isArray(j.results) || !j.results.every((r) => r !== null && typeof r === 'object' && typeof (r as { injection?: unknown }).injection === 'boolean' && typeof (r as { identifiers?: unknown }).identifiers === 'boolean')) throw new Error('malformed');
            resolve(j.results as Verdicts);
          } catch {
            reject(new Error('malformed review answer'));
          }
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  /** Tool results and data plugin results (per tenant, space and instance). */
  readonly review: ReviewPort = async (ctx, units, deadlineMs) => {
    const out: Verdicts = [];
    // The endpoint takes at most 4000 units / 64 Ki characters per call.
    for (let i = 0; i < units.length; ) {
      const part: string[] = [];
      let chars = 0;
      while (i < units.length && part.length < 4000 && chars + units[i]!.length <= 64 * 1024) {
        chars += units[i]!.length;
        part.push(units[i++]!);
      }
      if (part.length === 0) throw new Error('unit too large');
      const r = await this.post({ tenantId: ctx.tenantId, spaceId: ctx.spaceId, instanceId: ctx.instanceId, units: part }, deadlineMs);
      if (r.length !== part.length) throw new Error('review answer count');
      out.push(...r);
    }
    return out;
  };

  /** Connector tool metadata (shared catalog, no tenant). */
  async reviewMetadata(units: string[], deadlineMs: number): Promise<boolean[]> {
    if (units.length === 0) return [];
    const r = await this.post({ purpose: 'metadata', units }, deadlineMs);
    if (r.length !== units.length) throw new Error('review answer count');
    return r.map((x) => x.injection);
  }
}
