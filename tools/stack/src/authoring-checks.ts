// Spec 043 smoke checks (T011, AC17): the non-production personal host runtime-dsh-pn1 on kernel-pn1 and the three
// authoring listeners. Synthetic data only; secret material (development certificates) is piped into the probing
// container on stdin and never printed.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';
import { AUTHORING_HOST, PERSONAL_HOSTS } from './personal-tls.ts';

const container = (svc: string) => `guling-${svc}-1`;
const TLS_DIR = resolve(import.meta.dirname, '../../../deploy/compose/.generated/personal-tls');
const material = (host: string) => ({ cert: readFileSync(resolve(TLS_DIR, `${host}.crt`), 'utf8'), key: readFileSync(resolve(TLS_DIR, `${host}.key`), 'utf8') });

/** One mTLS request from inside `svc` with `host`'s client certificate; returns { status, code }. */
export async function mtls(svc: string, host: string, target: { addr: string; port: number; servername: string; method: string; path: string; headers?: Record<string, string> }): Promise<{ status: number; code?: string }> {
  const m = JSON.stringify({ ca: readFileSync(resolve(TLS_DIR, 'ca.crt'), 'utf8'), ...material(host), t: target });
  const code = `const https=require('https');let raw='';process.stdin.on('data',d=>raw+=d).on('end',()=>{const m=JSON.parse(raw);const t=m.t;
const q=https.request({host:t.addr,port:t.port,path:t.path,method:t.method,ca:m.ca,cert:m.cert,key:m.key,servername:t.servername,headers:{'content-type':'application/json',...(t.headers||{})}},res=>{let b='';res.on('data',d=>b+=d);res.on('end',()=>{let c;try{const j=JSON.parse(b);c=j.code??(j.error&&(j.error.code??j.error.type))}catch{};console.log(JSON.stringify({status:res.statusCode,code:c}))})});
q.on('error',e=>console.log(JSON.stringify({status:0,code:e.code})));q.setTimeout(5000,()=>q.destroy(new Error('timeout')));q.end(t.method==='POST'?'{}':undefined)});`;
  const r = await docker(['exec', '-i', container(svc), 'node', '-e', code], m);
  try {
    return JSON.parse(r.stdout) as { status: number; code?: string };
  } catch {
    return { status: -1, code: (r.stdout + r.stderr).slice(0, 80) };
  }
}

/**
 * runtime-dsh-pn1: class personal-nonprod, sandbox available, only on kernel-pn1; from inside it only the three authoring
 * listeners (.40:8093, .30:8094, .50:8095) are reachable, the server's kernel-pn1 address opens nothing, no personal host
 * and no internet. Each authoring listener accepts only the personal-nonprod host certificate (a personal host's
 * certificate: 403 stamp-host-mismatch), and each personal listener refuses the pn1 certificate.
 */
export const authoringHostIsolated: Check = async () => {
  const name = 'REQ-EGR-005 authoringHostIsolated：非生产个人宿主只在 kernel-pn1、只到三个创作监听，创作监听只接受 personal-nonprod 宿主证书，server 不在 kernel-pn1 上监听';
  const problems: string[] = [];
  const h = AUTHORING_HOST;
  const nets = (await docker(['inspect', container(h.id), '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'])).stdout.trim().split(/\s+/).filter(Boolean);
  if (JSON.stringify(nets) !== JSON.stringify(['guling_kernel-pn1'])) problems.push(`${h.id} 网络 ${nets.join(',')}`);
  const health = await docker(['exec', container(h.id), 'node', '-e', `fetch('http://${h.subnet}.20:7070/healthz').then(r=>r.json()).then(j=>console.log(JSON.stringify(j))).catch(()=>process.exit(1))`]);
  try {
    const j = JSON.parse(health.stdout) as Record<string, unknown>;
    if (j.class !== 'personal-nonprod' || j.sandbox !== 'available') problems.push(`healthz class=${String(j.class)} sandbox=${String(j.sandbox)}`);
  } catch {
    problems.push('healthz 不可读');
  }
  const targets: [string, number, boolean][] = [
    [`${h.subnet}.40`, 8093, true], [`${h.subnet}.30`, 8094, true], [`${h.subnet}.50`, 8095, true],
    [`${h.subnet}.40`, 8090, false], [`${h.subnet}.30`, 8091, false], [`${h.subnet}.30`, 8092, false],
    ...[8080, 8081, 7070].map((p): [string, number, boolean] => [`${h.subnet}.10`, p, false]),
    ...PERSONAL_HOSTS.map((o): [string, number, boolean] => [`${o.subnet}.20`, 7070, false]),
    ['172.30.10.20', 8080, false], ['1.1.1.1', 443, false],
  ];
  const code = `const net=require('net');const t=${JSON.stringify(targets)};Promise.all(t.map(([h,p])=>new Promise(r=>{const s=net.connect({host:h,port:p});const done=v=>{s.destroy();r(v)};s.once('connect',()=>done(true));s.once('error',()=>done(false));setTimeout(()=>done(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;
  try {
    const open = JSON.parse((await docker(['exec', container(h.id), 'node', '-e', code])).stdout) as boolean[];
    targets.forEach(([addr, port, want], i) => {
      if (open[i] !== want) problems.push(`${h.id} → ${addr}:${port} ${open[i] ? '可达' : '不可达'}`);
    });
  } catch {
    problems.push('网络探测失败');
  }
  // Listener classes: wrong-class certificate → 403 stamp-host-mismatch; right-class (no credential) → any other refusal.
  const p1 = PERSONAL_HOSTS[0]!;
  const listeners = [
    { svc: 'model-gateway', port: 8093, last: '40', method: 'POST', path: '/v1/chat/completions' },
    { svc: 'data-plane', port: 8094, last: '30', method: 'POST', path: '/mcp/i/pa-smoke-probe' },
    { svc: 'package-source', port: 8095, last: '50', method: 'GET', path: '/zod' },
  ];
  for (const l of listeners) {
    const authoring = { addr: `${h.subnet}.${l.last}`, port: l.port, servername: `${l.svc}.${h.network}`, method: l.method, path: l.path };
    const personal = { addr: `${p1.subnet}.${l.last}`, port: l.port, servername: `${l.svc}.${p1.network}`, method: l.method, path: l.path };
    const wrongA = await mtls(l.svc, p1.id, authoring);
    const rightA = await mtls(l.svc, h.id, authoring);
    const wrongP = await mtls(l.svc, h.id, personal);
    if (wrongA.status !== 403 || wrongA.code !== 'stamp-host-mismatch') problems.push(`${l.svc} 创作监听接受了个人宿主证书：${wrongA.status} ${wrongA.code}`);
    if (rightA.status <= 0 || rightA.code === 'stamp-host-mismatch') problems.push(`${l.svc} 创作监听拒绝了 pn1 证书：${rightA.status} ${rightA.code}`);
    if (wrongP.status !== 403 || wrongP.code !== 'stamp-host-mismatch') problems.push(`${l.svc} 个人监听接受了 pn1 证书：${wrongP.status} ${wrongP.code}`);
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'pn1 只在 kernel-pn1；只有三个创作监听可达；监听按宿主类别互拒；server 无监听' };
};

/** A stamp with `vk: author` signed by a random key (never registered). */
function forge(host: string) {
  const code = `const crypto=require('crypto');const {privateKey}=crypto.generateKeyPairSync('ed25519');const enc=Buffer.from(JSON.stringify({v:1,host:'${host}',tenant:'00000000-0000-4000-8000-000000000000',inst:'pa-smoke-forged',m:'GET',p:'/zod',bd:crypto.createHash('sha256').update('').digest('hex'),n:crypto.randomBytes(16).toString('hex'),iat:Date.now(),vk:'author'})).toString('base64url');console.log(enc+'.'+crypto.sign(null,Buffer.from(enc),privateKey).toString('base64url'))`;
  return docker(['exec', container('package-source'), 'node', '-e', code]);
}

/**
 * Author view: the personal listener refuses a stamp with `vk: author` (403 view-kind-invalid) and the authoring listener
 * derives the view from the database only (a forged author stamp for an unknown instance: 403, nothing served). The
 * "assigned pending-review archive is never in an author view" rule is asserted against the real database functions in
 * packages/db/test/authoring.isolation.test.ts and e2e/authoring/authoring.isolation.test.ts.
 */
export const authoringViewProbe: Check = async () => {
  const name = 'REQ-EGR-005 authoringViewProbe：个人宿主标注带 vk: author 被拒；作者视图只由数据库推出（伪造的作者标注 403）';
  const problems: string[] = [];
  const p1 = PERSONAL_HOSTS[0]!;
  const h = AUTHORING_HOST;
  const personal = await mtls('package-source', p1.id, { addr: `${p1.subnet}.50`, port: 8095, servername: `package-source.${p1.network}`, method: 'GET', path: '/zod', headers: { 'x-guling-stamp': (await forge(p1.id)).stdout.trim() } });
  if (personal.status !== 403 || personal.code !== 'view-kind-invalid') problems.push(`个人监听上 vk: author → ${personal.status} ${personal.code}`);
  const forged = await mtls('package-source', h.id, { addr: `${h.subnet}.50`, port: 8095, servername: `package-source.${h.network}`, method: 'GET', path: '/zod', headers: { 'x-guling-stamp': (await forge(h.id)).stdout.trim() } });
  if (forged.status !== 403) problems.push(`创作监听上伪造的作者标注 → ${forged.status} ${forged.code}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `个人监听 403 view-kind-invalid；伪造作者标注 403 ${forged.code ?? ''}` };
};
