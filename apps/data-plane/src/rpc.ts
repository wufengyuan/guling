// Stateless JSON-RPC to an MCP Streamable HTTP endpoint (connectors and plugin runners are stateless services).
// Spec 038 design 5 (AC9), for every connector: redirects are refused (the token would travel elsewhere) and the
// response is read as a stream with a byte limit, so an oversized or endless answer never fills memory.
export class RpcError extends Error {
  readonly status: number;
  /** `too-large`: the response exceeded the byte limit. */
  readonly reason: 'http' | 'too-large' | 'rpc' | 'malformed';
  constructor(status: number, message: string, reason: RpcError['reason'] = 'http') {
    super(message);
    this.name = 'RpcError';
    this.status = status;
    this.reason = reason;
  }
}

/** Operator connectors: 4 MiB per response. */
export const CONNECTOR_RESPONSE_LIMIT = 4 * 1024 * 1024;

/** Reads the body as a stream; stops and throws as soon as more than `limit` bytes arrive. */
export async function readLimited(res: Response, limit: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new RpcError(res.status, 'response too large', 'too-large');
  }
  if (res.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new RpcError(res.status, 'response too large', 'too-large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** A Streamable HTTP answer is JSON or one SSE `message` event carrying the JSON-RPC response. */
function parseBody(text: string): { result?: unknown; error?: { message?: string } } {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as { result?: unknown; error?: { message?: string } };
  const data = trimmed
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .join('');
  return JSON.parse(data) as { result?: unknown; error?: { message?: string } };
}

export async function mcpRpc(url: string, token: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000, limitBytes = CONNECTOR_RESPONSE_LIMIT, abort?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    redirect: 'error',
    signal: abort === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([AbortSignal.timeout(timeoutMs), abort]),
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new RpcError(res.status, `HTTP ${res.status}`);
  }
  const raw = await readLimited(res, limitBytes);
  let body: { result?: unknown; error?: { message?: string } };
  try {
    body = parseBody(raw.toString('utf8'));
  } catch {
    throw new RpcError(200, 'malformed response', 'malformed');
  }
  if (body.error !== undefined) throw new RpcError(200, body.error.message ?? 'rpc error', 'rpc');
  return body.result;
}
