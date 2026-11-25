/**
 * Host half of the demo pipeline bundle: starts the plugin's own Python backend (standard library only) and serves it to
 * the plugin's browser module through `ctx.webServer` routes under /guling-demo-pipeline. The backend lives exactly as
 * long as this plugin (ctx.effect); nothing here needs a network.
 */
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'guling-demo-pipeline';
const ROUTE = '/guling-demo-pipeline';
const HERE = dirname(fileURLToPath(import.meta.url));
const BODY_MAX = 16 * 1024 * 1024;

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

export function apply(ctx) {
  const backend = { state: 'starting', port: 0, python: '', error: '' };

  ctx.effect(() => {
    const child = spawn(process.env.PYTHON || 'python3', ['-u', '-I', join(HERE, 'backend', 'pipeline.py')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1', PIPELINE_OUT: join(tmpdir(), 'guling-demo-pipeline') },
    });
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^READY (\d+) (\S+)$/.exec(line);
        if (m) Object.assign(backend, { state: 'ready', port: Number(m[1]), python: m[2], error: '' });
      }
    });
    child.stderr.on('data', (chunk) => {
      backend.error = chunk.toString('utf8').slice(-300);
    });
    child.on('error', (error) => Object.assign(backend, { state: 'failed', error: error.message }));
    child.on('exit', (code) => {
      if (backend.state !== 'failed') Object.assign(backend, { state: 'failed', error: backend.error || `python exited with ${code}` });
    });
    return () => child.kill();
  }, 'guling-demo-pipeline: python backend');

  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => wctx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const sub = url.pathname.slice(ROUTE.length) || '/';
        if (sub === '/status') return json(res, 200, { state: backend.state, python: backend.python, error: backend.state === 'failed' ? backend.error : '' });
        if (backend.state !== 'ready') return json(res, 503, { error: backend.state === 'failed' ? `后端不可用：${backend.error}` : '后端启动中' });
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
          size += c.length;
          if (size > BODY_MAX) req.destroy();
          else chunks.push(c);
        });
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          const up = request({ host: '127.0.0.1', port: backend.port, method: req.method, path: sub + url.search, headers: { 'content-type': req.headers['content-type'] || 'application/octet-stream', 'content-length': body.length } }, (ures) => {
            res.writeHead(ures.statusCode || 502, { 'content-type': ures.headers['content-type'] || 'application/octet-stream', 'cache-control': 'no-store' });
            ures.pipe(res);
          });
          up.on('error', (error) => json(res, 502, { error: error.message }));
          up.end(body);
        });
      },
    }), 'guling-demo-pipeline: routes');
  });
}
