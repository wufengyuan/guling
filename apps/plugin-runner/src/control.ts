// Control API :7171 (spec 038 design 3; docs/04-api/openapi/plugin-runner.yaml). Only server calls it, with this
// runner container's own control key. GET /healthz needs no key and returns nothing but `{ ok }`.
import { createServer, type Server } from 'node:http';
import { bearerMatches } from './auth.ts';
import { BodyTooLarge, errorBody, readJsonBody, sendJson } from './http.ts';
import { parseLoadRequest, RunnerError, type Runner } from './runner.ts';

/** A bundle is ≤ 1 MiB of source plus JSON escaping and the envelope. */
export const LOAD_BODY_LIMIT = 3 * 1024 * 1024;

export function createControlServer(runner: Runner, key: Buffer, log: (event: string, data?: Record<string, unknown>) => void = () => {}): Server {
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://runner').pathname;
      if (path === '/healthz' && req.method === 'GET') return sendJson(res, 200, { ok: true });
      if (!['/state', '/load', '/recycle'].includes(path)) return sendJson(res, 404, errorBody('not-found', '接口不存在'));
      if (!bearerMatches(req, key)) return sendJson(res, 401, errorBody('unauthorized', '未认证'));
      if (path === '/state') {
        if (req.method !== 'GET') return sendJson(res, 405, errorBody('invalid', '方法不允许'));
        return sendJson(res, 200, runner.state());
      }
      if (req.method !== 'POST') return sendJson(res, 405, errorBody('invalid', '方法不允许'));
      if (path === '/recycle') {
        log('plugin.runner-recycle');
        sendJson(res, 202, { recycling: true });
        res.once('finish', () => runner.recycle());
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, LOAD_BODY_LIMIT);
      } catch (error) {
        return sendJson(res, error instanceof BodyTooLarge ? 413 : 400, errorBody('invalid', '请求体无效'));
      }
      const request = parseLoadRequest(body);
      if (request === undefined) return sendJson(res, 400, errorBody('invalid', '请求体无效'));
      try {
        const out = await runner.load(request);
        log('plugin.runner-loaded', { bundleHash: request.bundleHash });
        return sendJson(res, 200, out);
      } catch (error) {
        if (error instanceof RunnerError) {
          log('plugin.runner-load-refused', { code: error.code });
          return sendJson(res, error.status, errorBody(error.code, error.message));
        }
        return sendJson(res, 500, errorBody('internal', '内部错误'));
      }
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, errorBody('internal', '内部错误'));
    });
  });
  server.requestTimeout = 60_000;
  return server;
}
