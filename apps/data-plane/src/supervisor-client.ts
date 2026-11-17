// HTTP adapter of the external supervisor port (spec 038 design 3a), same as the server's: data-plane cannot import apps/server.
// `GET /v1/verify` with the supervisor's own key. Read-only; anything but a well-formed Verdict rejects (fail closed).
import { readLimited } from './rpc.ts';
import { parseVerdict, type SupervisorClient, type Verdict } from '@guling/core';

/** A Verdict is small; a larger body is refused unread. */
const MAX_BODY_BYTES = 4096;

export class HttpSupervisorClient implements SupervisorClient {
  private readonly url: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  constructor(baseUrl: string, key: string, timeoutMs = 5_000) {
    this.url = `${baseUrl.replace(/\/+$/, '')}/v1/verify`;
    this.key = key;
    this.timeoutMs = timeoutMs;
  }

  async verify(): Promise<Verdict> {
    // Never follow a redirect: the key would travel elsewhere.
    const res = await fetch(this.url, { headers: { authorization: `Bearer ${this.key}` }, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`supervisor HTTP ${res.status}`);
    }
    // Streamed with a cap (independent review L2): never read the whole body first.
    const text = (await readLimited(res, MAX_BODY_BYTES)).toString('utf8');
    return parseVerdict(JSON.parse(text));
  }
}
