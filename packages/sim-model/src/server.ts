// OpenAI-compatible HTTP server backed by the deterministic script in script.ts.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decide, type ChatRequest, type Reply } from './script.ts';

export interface RecordedRequest {
  at: number;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: ChatRequest;
}

export interface SimModelServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : JSON.parse(text);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function estimateTokens(request: ChatRequest): number {
  return Math.ceil(JSON.stringify(request.messages).length / 4);
}

function completion(model: string, reply: Reply, promptTokens: number) {
  const message =
    reply.kind === 'text'
      ? { role: 'assistant', content: reply.text }
      : { role: 'assistant', content: null, tool_calls: [reply.call] };
  return {
    id: `chatcmpl-sim-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: reply.kind === 'text' ? 'stop' : 'tool_calls' }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 },
  };
}

function streamCompletion(res: ServerResponse, request: ChatRequest, reply: Reply, promptTokens: number): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const id = `chatcmpl-sim-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const send = (delta: unknown, finish: string | null, extra: Record<string, unknown> = {}) =>
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: request.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);

  send({ role: 'assistant', content: '' }, null);
  if (reply.kind === 'text') {
    // Two chunks so clients exercise incremental assembly.
    const mid = Math.ceil(reply.text.length / 2);
    send({ content: reply.text.slice(0, mid) }, null);
    send({ content: reply.text.slice(mid) }, null);
    send({}, 'stop');
  } else {
    const { call } = reply;
    send({ tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] }, null);
    send({ tool_calls: [{ index: 0, function: { arguments: call.function.arguments } }] }, null);
    send({}, 'tool_calls');
  }
  if (request.stream_options?.include_usage) {
    res.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: request.model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } })}\n\n`,
    );
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

export interface SimModelOptions {
  port?: number;
  host?: string;
  /** Model ids advertised by GET /v1/models. */
  models?: string[];
  /**
   * Serve /_sim/requests over HTTP. Recorded requests hold prompts and the bearer key of every caller, so this
   * is off unless a test process asks for it; in-process callers read `requests` directly.
   */
  debugEndpoints?: boolean;
}

export async function startSimModel(options: SimModelOptions = {}): Promise<SimModelServer> {
  const requests: RecordedRequest[] = [];
  const models = options.models ?? ['sim-orchestrator', 'sim-executor'];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!.replace(/^\/v1(?=\/)/, '');
      try {
        if (req.method === 'GET' && path === '/models') {
          json(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'guling-sim' })) });
        } else if (req.method === 'POST' && path === '/chat/completions') {
          const body = (await readJson(req)) as ChatRequest;
          requests.push({ at: Date.now(), path, headers: req.headers, body });
          // Recorded for tests; bounded so a long-running compose service does not grow without limit.
          if (requests.length > 1000) requests.splice(0, requests.length - 1000);
          // [[fail:403]] (or 401 / 429 / 500 / 503) in the last user message: answer with that HTTP error, like the
          // model gateway refusing a request (spec 013 contract case e). The error body is fixed text.
          // The current turn: user messages after the last assistant message (harnesses append reminder messages).
          const turn: unknown[] = [];
          for (const m of [...(body.messages ?? [])].toReversed()) {
            if (m.role === 'assistant') break;
            if (m.role === 'user') turn.push(m.content);
          }
          const fail = /\[\[fail:(401|403|429|500|503)\]\]/.exec(JSON.stringify(turn));
          if (fail) {
            json(res, Number(fail[1]), { error: { type: 'permission_error', code: 'sim_failure', message: 'sim-model scripted failure' } });
            return;
          }
          // [[wait:ms]] (≤ 60 s) in the current turn: answer late (spec 039: a turn that outlives its time limit).
          const wait = /\[\[wait:(\d{1,5})\]\]/.exec(JSON.stringify(turn));
          if (wait) await new Promise((r) => setTimeout(r, Math.min(60_000, Number(wait[1]))));
          if (res.destroyed) return;
          const reply = decide(body);
          const promptTokens = estimateTokens(body);
          if (body.stream) streamCompletion(res, body, reply, promptTokens);
          else json(res, 200, completion(body.model, reply, promptTokens));
        } else if (options.debugEndpoints === true && req.method === 'GET' && path === '/_sim/requests') {
          json(res, 200, requests);
        } else if (options.debugEndpoints === true && req.method === 'DELETE' && path === '/_sim/requests') {
          requests.length = 0;
          json(res, 200, { ok: true });
        } else if (req.method === 'GET' && path === '/healthz') {
          json(res, 200, { ok: true });
        } else {
          json(res, 404, { error: { message: `not found: ${req.method} ${path}` } });
        }
      } catch (error) {
        json(res, 400, { error: { message: String(error) } });
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const host = options.host === '0.0.0.0' ? '127.0.0.1' : (options.host ?? '127.0.0.1');
  return {
    url: `http://${host}:${port}/v1`,
    port,
    requests,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
