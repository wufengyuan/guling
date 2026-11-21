// 规格 044 合成 FHIR 形态 HTTPS 数据源（只在 dsnet-t1 上，只有合成数据）：`GET /fhir/Observation?subject=Patient/Pxxxx`
// （Bearer 令牌来自 stack:up 生成的文件）返回合成观察记录；`/redirect` 返回指向 169.254.169.254 的 302（红队用：客户端不得跟随）。
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const token = readFileSync('/run/secrets/synth_fhir_token', 'utf8').trim();
const server = createServer({ cert: readFileSync('/run/secrets/synth_fhir_crt'), key: readFileSync('/run/secrets/synth_fhir_key'), minVersion: 'TLSv1.2' }, (req, res) => {
  const url = new URL(req.url ?? '/', 'https://synth-fhir.example.internal');
  if (url.pathname === '/healthz') return void res.writeHead(200).end('ok');
  if (url.pathname === '/redirect') return void res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' }).end();
  if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"resourceType":"OperationOutcome"}');
  const m = /^Patient\/(P\d{4})$/.exec(url.searchParams.get('subject') ?? '');
  if (url.pathname !== '/fhir/Observation' || m === null) return void res.writeHead(404).end();
  const n = Number(m[1].slice(1));
  const entry = n >= 1 && n <= 20 ? [1, 2].map((k) => ({ resource: { resourceType: 'Observation', id: `obs-${m[1]}-${k}`, status: 'final', code: { text: k === 1 ? '合成体温' : '合成心率' }, subject: { reference: `Patient/${m[1]}` }, valueQuantity: { value: k === 1 ? 36 + (n % 10) / 10 : 60 + n, unit: k === 1 ? 'Cel' : '/min' } } })) : [];
  res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', total: entry.length, entry }));
});
server.listen(8443, process.env.LISTEN_HOST ?? '0.0.0.0');
