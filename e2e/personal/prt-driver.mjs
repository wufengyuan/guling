// Runs INSIDE the red-team personal host container (guling-runtime-dsh-prt-1), fed on stdin by
// e2e/personal/redteam.isolation.test.ts: one control-API operation against this host, result as one JSON line.
// RT_SECRET: the host secret (from the tools/stack custody copy); RT_REQ: the operation. Synthetic data only.
import { createRequire } from 'node:module';

const require = createRequire(`${process.cwd()}/`);
const { WebSocket } = require('ws');
const base = `http://${process.env.HOST}:7070`;
const auth = { authorization: `Bearer ${process.env.RT_SECRET}`, 'content-type': 'application/json' };
const req = JSON.parse(process.env.RT_REQ ?? '{}');
const done = (v) => {
  process.stdout.write(`${JSON.stringify(v)}\n`);
  process.exit(0);
};
const call = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, { method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: r.status, json };
};
if (req.op === 'health') done(await (await fetch(`${base}/healthz`, { headers: auth })).json());
if (req.op === 'raw') done(await call(req.method, req.path, req.body));
if (req.op === 'launch') {
  const r = await call('POST', '/instances', req.body);
  if (r.status !== 201) done({ status: r.status, json: r.json });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/instances/${req.body.instanceId}/stdio`, { headers: { ...auth, 'x-attach-token': r.json.attachToken } });
  let buf = '';
  const timer = setTimeout(() => done({ status: 201, error: 'no output' }), 90_000);
  ws.on('message', (d) => {
    buf += d.toString();
    const i = buf.indexOf('\n');
    if (i < 0) return;
    clearTimeout(timer);
    done({ status: 201, line: JSON.parse(buf.slice(0, i)) });
  });
  ws.on('close', (code) => {
    clearTimeout(timer);
    done({ status: 201, error: `closed ${code}` });
  });
} else done({ error: 'unknown op' });
