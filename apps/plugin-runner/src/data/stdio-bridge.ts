// stdio JSON-RPC bridge to one data MCP server (spec 044 design 4.4, 4.6; security M4). The runner allocates every id;
// at most `concurrency` calls in flight; one line ≤ 1 MiB; per-call timeout with a cancel notification; notifications are
// dropped; server-initiated requests are answered with an error. Every raw line, decoded string and key, and every error
// object is checked for credential echoes before anything is handed back; error texts are never forwarded (fixed codes).
import { credentialEchoes, dataPlugins } from '@guling/core';

const stringsOf = dataPlugins.stringsOf;
const EchoWalkLimitError = dataPlugins.EchoWalkLimitError;

export const MAX_LINE_BYTES = 1024 * 1024;
export const CALL_TIMEOUT_MS = 30_000;
export const PROTOCOL_VERSION = '2025-06-18';

export type BridgeErrorCode = 'credential-leak' | 'call-timeout' | 'result-too-large' | 'busy' | 'sandbox-not-ready' | 'bad-output';
export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  constructor(code: BridgeErrorCode) {
    super(code);
    this.code = code;
  }
}

export type ToolErrorCode = 'tool-error' | 'invalid-params' | 'method-not-found' | 'server-error';
export interface BridgedResult {
  content: unknown[];
  structuredContentText?: string;
  isError: boolean;
  errorCode?: ToolErrorCode;
}

export interface Pipe {
  write(line: string): boolean;
  /** Subscribes to stdout chunks. */
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: () => void): void;
}

interface Pending {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The raw text of `result.structuredContent` inside a JSON-RPC line (lossless numbers), or undefined. */
export function structuredContentText(line: string, parsed: Record<string, unknown>): string | undefined {
  const sc = (parsed.result as Record<string, unknown> | undefined)?.structuredContent;
  if (sc === undefined || sc === null) return undefined;
  // Re-serialising would round long numbers; locate the original text instead: the value of the first top-level
  // `"structuredContent"` key of `result`. A balanced scan over the raw line (strings respected).
  const key = '"structuredContent"';
  let at = line.indexOf(key);
  while (at >= 0) {
    let i = at + key.length;
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (line[i] === ':') {
      i++;
      while (i < line.length && /\s/.test(line[i]!)) i++;
      const start = i;
      let depth = 0;
      let inStr = false;
      for (; i < line.length; i++) {
        const ch = line[i]!;
        if (inStr) {
          if (ch === '\\') i++;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth === 0) {
            const text = line.slice(start, i + 1);
            try {
              // Must be the decoded result's own structuredContent (a same-named key elsewhere is skipped).
              if (JSON.stringify(JSON.parse(text)) === JSON.stringify(sc)) return text;
            } catch {
              // not this one
            }
            break;
          }
        }
      }
    }
    at = line.indexOf(key, at + 1);
  }
  return undefined;
}

/**
 * The JSON-RPC response of a `tools/call` → the restricted result (shared with the HTTP bridge, spec 046 design 4.3 step 7):
 * errors and `isError` only as fixed codes, the echo check over the raw text and the decoded error / result, at most 64
 * content items, `structuredContent` as its raw text.
 */
export function toBridgedResult(raw: string, r: Record<string, unknown>, checkEcho: (raw: string, decoded: unknown, where: 'call' | 'error') => void): BridgedResult {
  if (r.error !== undefined) {
    checkEcho(raw, r.error, 'error');
    const code = isObj(r.error) ? r.error.code : undefined;
    return { content: [], isError: true, errorCode: code === -32602 ? 'invalid-params' : code === -32601 ? 'method-not-found' : 'server-error' };
  }
  checkEcho(raw, r.result, 'call');
  const result = isObj(r.result) ? r.result : undefined;
  if (result === undefined) throw new BridgeError('bad-output');
  if (result.isError === true) return { content: [], isError: true, errorCode: 'tool-error' };
  const content = Array.isArray(result.content) ? result.content.slice(0, 64) : [];
  const text = structuredContentText(raw, r);
  return { content, ...(text === undefined ? {} : { structuredContentText: text }), isError: false };
}

export class StdioBridge {
  private readonly pipe: Pipe;
  private readonly secrets: () => readonly Buffer[];
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly onLeak: (where: 'call' | 'tools' | 'error') => void;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, Pending & { raw?: string }>();
  private closed = false;
  private inFlight = 0;

  constructor(pipe: Pipe, o: { secrets: () => readonly Buffer[]; concurrency?: number; timeoutMs?: number; onLeak: (where: 'call' | 'tools' | 'error') => void }) {
    this.pipe = pipe;
    this.secrets = o.secrets;
    this.concurrency = o.concurrency ?? 4;
    this.timeoutMs = o.timeoutMs ?? CALL_TIMEOUT_MS;
    this.onLeak = o.onLeak;
    pipe.onData((chunk) => this.receive(chunk));
    pipe.onClose(() => this.close());
  }

  get busy(): number {
    return this.inFlight;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new BridgeError('sandbox-not-ready'));
    }
    this.pending.clear();
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) {
        if (this.buffer.length > MAX_LINE_BYTES) {
          // An oversized line voids every pending call (no partial output is ever used).
          this.buffer = Buffer.alloc(0);
          for (const [id, p] of this.pending) {
            clearTimeout(p.timer);
            this.pending.delete(id);
            p.reject(new BridgeError('result-too-large'));
          }
        }
        return;
      }
      const line = this.buffer.subarray(0, nl).toString('utf8');
      this.buffer = this.buffer.subarray(nl + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) continue;
      this.line(line);
    }
  }

  private line(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObj(msg)) return;
    // A server-initiated request (has a method and an id): refused, never processed.
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) this.pipe.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } })}\n`);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (p === undefined) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve({ ...msg, rawLine: line });
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new BridgeError('sandbox-not-ready'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.pipe.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } })}\n`);
        reject(new BridgeError('call-timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.pipe.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** The echo check over a raw line plus every decoded string and key (design 4.6); throws on a hit. */
  private checkEcho(raw: string, decoded: unknown, where: 'call' | 'tools' | 'error'): void {
    const secrets = this.secrets();
    if (secrets.length === 0) return;
    let echoed: boolean;
    try {
      echoed = credentialEchoes([raw, ...stringsOf(decoded)], secrets);
    } catch (error) {
      // Security review L6: an output too large to walk completely is never handed back.
      if (error instanceof EchoWalkLimitError) throw new BridgeError('bad-output');
      throw error;
    }
    if (echoed) {
      this.onLeak(where);
      throw new BridgeError('credential-leak');
    }
  }

  async initialize(timeoutMs = 20_000): Promise<void> {
    const r = await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'guling-data-runner', version: '1' } }, timeoutMs);
    this.checkEcho(String(r.rawLine), r, r.error !== undefined ? 'error' : 'tools');
    if (!isObj(r.result)) throw new BridgeError('bad-output');
    this.pipe.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }

  /** `tools/list` (one page; a cursor is not followed — servers with more tools than one page are not supported). */
  async listTools(): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    const r = await this.request('tools/list', {});
    this.checkEcho(String(r.rawLine), r, r.error !== undefined ? 'error' : 'tools');
    const tools = isObj(r.result) && Array.isArray(r.result.tools) ? r.result.tools : undefined;
    if (tools === undefined) throw new BridgeError('bad-output');
    return tools.filter(isObj).filter((t) => typeof t.name === 'string').slice(0, 256).map((t) => ({ name: t.name as string, ...(typeof t.description === 'string' ? { description: t.description } : {}), ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}) }));
  }

  async call(tool: string, args: Record<string, unknown>, claims?: string): Promise<BridgedResult> {
    if (this.inFlight >= this.concurrency) throw new BridgeError('busy');
    this.inFlight++;
    try {
      const r = await this.request('tools/call', { name: tool, arguments: args, ...(claims === undefined ? {} : { _meta: { guling: { claims } } }) });
      return toBridgedResult(String(r.rawLine), r, (raw, decoded, where) => this.checkEcho(raw, decoded, where));
    } finally {
      this.inFlight--;
    }
  }
}
