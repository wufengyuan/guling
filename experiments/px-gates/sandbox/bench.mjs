// PX gates (NOT product): N sequential GETs from inside the sandbox through forwarder + relay to the upstream.
import { request } from 'node:http';
const n = Number(process.argv[2] ?? 50);
const times = [];
for (let i = 0; i < n; i++) {
  const t = performance.now();
  await new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: 18080, path: '/v1/models', method: 'GET', headers: { authorization: `Bearer ${process.env.GULING_MODEL_KEY}` }, agent: false }, (res) => { res.resume(); res.on('end', resolve); });
    r.on('error', reject); r.end();
  });
  times.push(performance.now() - t);
}
console.log(JSON.stringify({ times }));
