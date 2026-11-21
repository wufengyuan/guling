// Spec 039 smoke checks (T014, AC13): the personal hosts as compose actually started them, their networks, the Valkey
// `stamp` ACL user and the host manifest. Synthetic data only; nothing here reads secret values into the output.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';
import { PERSONAL_HOSTS, REDTEAM_HOST, personalHostsFor, type PersonalHostDef } from './personal-tls.ts';

const PROJECT = 'guling';
const container = (svc: string) => `${PROJECT}-${svc}-1`;
const running = async (svc: string) => (await docker(['inspect', container(svc), '--format', '{{.State.Running}}'])).stdout.trim() === 'true';
const hostsNow = async (): Promise<PersonalHostDef[]> => [...PERSONAL_HOSTS, ...((await running(REDTEAM_HOST.id)) ? [REDTEAM_HOST] : [])];
const nodeIn = (svc: string, code: string, user?: string) => docker(['exec', ...(user === undefined ? [] : ['-u', user]), container(svc), 'node', '-e', code]);

/** `/healthz` of every personal host: class, pin state, sandbox, dev form; the host process (uid 10010) cannot open the secrets. */
export const personalHostCheck: Check = async () => {
  const name = 'NFR-SEC-008 个人宿主：类别 personal、沙箱可用、宿主进程非 root 且读不到宿主密钥与 mTLS 私钥';
  const problems: string[] = [];
  for (const h of await hostsNow()) {
    const health = await nodeIn(h.id, `fetch('http://${h.subnet}.20:7070/healthz').then(r=>r.json()).then(j=>console.log(JSON.stringify(j))).catch(()=>process.exit(1))`);
    let j: Record<string, unknown> = {};
    try {
      j = JSON.parse(health.stdout) as Record<string, unknown>;
    } catch {
      problems.push(`${h.id}: healthz 不可读`);
      continue;
    }
    if (j.class !== 'personal' || j.sandbox !== 'available' || j.form !== 'dev') problems.push(`${h.id}: class=${String(j.class)} sandbox=${String(j.sandbox)} form=${String(j.form)}`);
    // Security review L1: the unauthenticated health check discloses neither the pinned tenant nor the stamp key.
    for (const k of ['pinnedTenant', 'stampKeyId', 'stampPublicKey']) if (k in j) problems.push(`${h.id}: healthz 未认证即返回 ${k}`);
    // N6: the secret files are root 0400 and covered by an empty tmpfs once read; uid 10010 opens nothing.
    const probe = await nodeIn(h.id, "const fs=require('fs');const out=[];for(const f of ['/run/secrets/runtime_host_secret','/run/secrets/relay_key','/run/secrets/relay_cert']){try{fs.readFileSync(f);out.push(f)}catch{}}console.log(JSON.stringify(out))", '10010:10010');
    if (probe.stdout.trim() !== '[]') problems.push(`${h.id}: uid 10010 可读 ${probe.stdout.trim()}`);
    const status = await docker(['exec', container(h.id), 'sh', '-c', "for p in /proc/[0-9]*; do grep -qs 'runtime-host/src/main.ts' $p/cmdline && grep -E '^(Uid|CapEff|NoNewPrivs):' $p/status; done"]);
    if (!/Uid:\s+10010/.test(status.stdout) || !/CapEff:\s+0+\b/.test(status.stdout) || !/NoNewPrivs:\s+1/.test(status.stdout)) problems.push(`${h.id}: 宿主进程 ${status.stdout.replace(/\s+/g, ' ').trim()}`);
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'personal、沙箱可用、开发形态，宿主进程 uid 10010 无能力，读不到密钥' };
};

/**
 * From inside each personal host: on its own network the model gateway opens only 8093 and the data plane only 8094,
 * the server opens nothing, and every other personal host (control port) is unreachable (review C1, N3).
 */
export const personalNetworkProbe: Check = async () => {
  const name = 'NFR-SEC-008 个人宿主网络：网关只开放 8093、数据平面只开放 8094、server 不开放端口、其他个人宿主不可达';
  const problems: string[] = [];
  const hosts = await hostsNow();
  for (const h of hosts) {
    const targets: [string, number, boolean][] = [
      [`${h.subnet}.40`, 8093, true], [`${h.subnet}.40`, 8090, false], [`${h.subnet}.40`, 8094, false],
      [`${h.subnet}.30`, 8094, true], [`${h.subnet}.30`, 8091, false], [`${h.subnet}.30`, 8092, false], [`${h.subnet}.30`, 8093, false],
      // The server's own (fixed) address on this network: it never listens there (security review L2).
      ...[8080, 8081, 7070].map((p): [string, number, boolean] => [`${h.subnet}.10`, p, false]),
      ...hosts.filter((o) => o.id !== h.id).map((o): [string, number, boolean] => [`${o.subnet}.20`, 7070, false]),
      ['1.1.1.1', 443, false],
    ];
    const code = `const net=require('net');const t=${JSON.stringify(targets)};Promise.all(t.map(([h,p])=>new Promise(r=>{const s=net.connect({host:h,port:p});const done=v=>{s.destroy();r(v)};s.once('connect',()=>done(true));s.once('error',()=>done(false));setTimeout(()=>done(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;
    const r = await nodeIn(h.id, code);
    let open: boolean[] = [];
    try {
      open = JSON.parse(r.stdout) as boolean[];
    } catch {
      problems.push(`${h.id}: 探测失败`);
      continue;
    }
    targets.forEach(([addr, port, want], i) => {
      if (open[i] !== want) problems.push(`${h.id} → ${addr}:${port} ${open[i] ? '可达' : '不可达'}`);
    });
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `${hosts.map((h) => h.id).join('、')}：只有 8093 / 8094 可达` };
};

/** Valkey: noeviction; the `stamp` user can SET stamp:* only (no GET, no other keys, no admin commands). */
export const valkeyStampAcl: Check = async (env) => {
  const name = 'REQ-EGR-005 Valkey noeviction；stamp 用户只能 SET stamp:*；缺省用户没有任何键且不能执行危险、配置与清空命令';
  const cli = (args: string[]) => docker(['exec', '-e', `REDISCLI_AUTH=${env.VALKEY_STAMP_PASSWORD ?? ''}`, container('valkey'), 'valkey-cli', '--user', 'stamp', '--no-auth-warning', ...args]);
  const problems: string[] = [];
  // The default user may not read the configuration (L3): the policy is checked on the container's command line.
  const cmd = (await docker(['inspect', container('valkey'), '--format', '{{json .Config.Cmd}}'])).stdout;
  if (!/"--maxmemory-policy","noeviction"/.test(cmd)) problems.push(`maxmemory-policy 未设为 noeviction：${cmd.trim()}`);
  // L3: the default user cannot flush or reconfigure.
  for (const args of [['config', 'get', '*'], ['flushall'], ['set', `stamp:smoke-default:${Date.now()}`, '1', 'NX', 'PX', '60000'], ['get', 'stamp:smoke'], ['keys', '*']]) {
    const r = await docker(['exec', container('valkey'), 'valkey-cli', '--no-auth-warning', ...args]);
    if (!/NOPERM|no permissions/i.test(r.stdout + r.stderr)) problems.push(`default ${args.join(' ')} 未被拒绝`);
  }
  const ok = await cli(['set', `stamp:smoke:${Date.now()}`, '1', 'NX', 'PX', '60000']);
  if (ok.stdout.trim() !== 'OK') problems.push(`SET stamp:* → ${ok.stdout.trim()}`);
  for (const args of [['get', 'stamp:smoke'], ['set', 'other:key', '1'], ['config', 'get', '*'], ['keys', '*'], ['flushall']]) {
    const r = await cli(args);
    if (!/NOPERM|no permissions/i.test(r.stdout + r.stderr)) problems.push(`${args.join(' ')} 未被拒绝`);
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'noeviction，stamp 用户只能 SET stamp:*' };
};

const envOf = async (svc: string, key: string) => ((await docker(['inspect', container(svc), '--format', '{{range .Config.Env}}{{println .}}{{end}}'])).stdout.split('\n').find((l) => l.startsWith(`${key}=`)) ?? '').slice(key.length + 1);

/** The manifest the services read equals RUNTIME_HOSTS_PERSONAL of the active profiles (default and isolation, N3). */
export const personalHostManifest: Check = async () => {
  const name = 'REQ-EGR-005 个人宿主清单与 RUNTIME_HOSTS_PERSONAL 一致（缺省与 isolation profile）';
  const problems: string[] = [];
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../deploy/compose/.generated/personal-tls/personal-hosts.json'), 'utf8')) as { hosts: { id: string; placement?: boolean; class?: string }[] };
  const inManifest = manifest.hosts.map((h) => h.id).toSorted().join(',');
  // Spec 043: personal-nonprod hosts are placed through RUNTIME_HOSTS_AUTHORING.
  const placed = manifest.hosts.filter((h) => h.placement !== false && h.class !== 'personal-nonprod').map((h) => h.id).toSorted().join(',');
  const nonprod = manifest.hosts.filter((h) => h.class === 'personal-nonprod').map((h) => h.id).toSorted().join(',');
  const authoringHosts = (await envOf('server', 'RUNTIME_HOSTS_AUTHORING')).split(',').filter(Boolean).map((e) => e.slice(0, e.indexOf('='))).toSorted().join(',');
  if (authoringHosts !== nonprod) problems.push(`server RUNTIME_HOSTS_AUTHORING ${authoringHosts} ≠ 清单中 personal-nonprod ${nonprod}`);
  const serverHosts = (await envOf('server', 'RUNTIME_HOSTS_PERSONAL')).split(',').filter(Boolean).map((e) => e.slice(0, e.indexOf('='))).toSorted().join(',');
  if (serverHosts !== placed) problems.push(`server ${serverHosts} ≠ 清单中可放置的 ${placed}`);
  if (serverHosts.includes(REDTEAM_HOST.id)) problems.push('红队宿主被用于真实放置');
  for (const svc of ['model-gateway', 'data-plane', 'package-source']) {
    const v = (await envOf(svc, 'PERSONAL_HOSTS')).split(',').toSorted().join(',');
    if (v !== inManifest) problems.push(`${svc} ${v} ≠ 清单 ${inManifest}`);
  }
  // The manifest follows the profile the stack runs under.
  const expected = personalHostsFor((await running(REDTEAM_HOST.id)) ? 'isolation' : '').map((h) => h.id).toSorted().join(',');
  if (inManifest !== expected) problems.push(`清单 ${inManifest} ≠ 当前 profile ${expected}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `清单 = ${inManifest}` };
};

// ── Spec 040 (T016, AC19) ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The package source listens only on the personal network addresses (8095); requests without a stamp, with a stamp of an
 * unregistered key or for a view nobody authorised are refused. Run from inside the package-source container with the
 * p1 host's client certificate from the development CA (synthetic material of the local stack).
 */
export const packageSourceProbe: Check = async () => {
  const name = 'REQ-EGR-005 包源只在个人网络地址上开放 8095；无标注、视图外、未授权视图的请求被拒';
  const problems: string[] = [];
  const dir = resolve(import.meta.dirname, '../../../deploy/compose/.generated/personal-tls');
  const material = JSON.stringify({ ca: readFileSync(resolve(dir, 'ca.crt'), 'utf8'), cert: readFileSync(resolve(dir, 'runtime-dsh-p1.crt'), 'utf8'), key: readFileSync(resolve(dir, 'runtime-dsh-p1.key'), 'utf8') });
  const code = `const https=require('https'),net=require('net'),crypto=require('crypto');let raw='';process.stdin.on('data',d=>raw+=d).on('end',async()=>{const m=JSON.parse(raw);
const tcp=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2000)});
const get=(path,headers={})=>new Promise(r=>{const q=https.request({host:'172.30.22.50',port:8095,path,method:'GET',ca:m.ca,cert:m.cert,key:m.key,servername:'package-source.kernel-p1',headers},res=>{let b='';res.on('data',d=>b+=d);res.on('end',()=>{let c;try{c=JSON.parse(b).code}catch{};r({status:res.statusCode,code:c})})});q.on('error',e=>r({status:0,code:e.code}));q.end()});
const {privateKey}=crypto.generateKeyPairSync('ed25519');const enc=Buffer.from(JSON.stringify({v:1,host:'runtime-dsh-p1',tenant:'00000000-0000-4000-8000-000000000000',inst:'pi-smoke-probe',m:'GET',p:'/zod',bd:crypto.createHash('sha256').update('').digest('hex'),n:crypto.randomBytes(16).toString('hex'),iat:Date.now(),vw:['${'a'.repeat(64)}'],gen:1})).toString('base64url');
const forged=enc+'.'+crypto.sign(null,Buffer.from(enc),privateKey).toString('base64url');
console.log(JSON.stringify({app:await tcp('172.30.10.26',8095),p1:await tcp('172.30.22.50',8095),none:await get('/zod'),forged:await get('/zod',{'x-guling-stamp':forged}),path:await get('/-/whoami')}))});`;
  const r = await docker(['exec', '-i', container('package-source'), 'node', '-e', code], material);
  let o: Record<string, { status: number; code?: string } | boolean> = {};
  try {
    o = JSON.parse(r.stdout) as typeof o;
  } catch {
    return { name, ok: false, detail: `探测失败：${(r.stdout + r.stderr).slice(0, 200)}` };
  }
  if (o.app !== false) problems.push('app 网络上 8095 可达');
  if (o.p1 !== true) problems.push('kernel-p1 上 8095 不可达');
  const none = o.none as { status: number; code?: string };
  const forged = o.forged as { status: number; code?: string };
  const path = o.path as { status: number };
  if (none.status !== 403 || none.code !== 'stamp-missing') problems.push(`无标注 → ${none.status} ${none.code}`);
  if (forged.status !== 403) problems.push(`伪造 / 未授权视图 → ${forged.status} ${forged.code}`);
  if (path.status !== 404) problems.push(`非注册表路径 → ${path.status}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `app 不监听；无标注 403 stamp-missing；未授权 ${forged.code}；非注册表路径 404` };
};

/** Fixture plugin set and fixture store only in the explicitly enabled development form (AC20, R116). */
export const pluginFixturesGuard: Check = async () => {
  const name = 'REQ-KER-011 夹具存储与夹具指派只在显式开启的开发形态下启用';
  const problems: string[] = [];
  for (const svc of ['server', 'data-plane', 'package-source']) if ((await envOf(svc, 'PLUGIN_FIXTURES_ENABLED')) !== '1') problems.push(`${svc}: PLUGIN_FIXTURES_ENABLED 未设`);
  if ((await envOf('server', 'PERSONAL_ALLOW_DEV_FORM')) !== '1') problems.push('server 不是开发形态');
  // The package source refuses to start in a production configuration.
  const prod = await docker(['exec', '-e', 'NODE_ENV=production', container('package-source'), 'node', 'src/main.ts']);
  if (!/production/.test(prod.stderr + prod.stdout)) problems.push(`NODE_ENV=production 时包源未拒绝启动：${(prod.stderr + prod.stdout).slice(0, 120)}`);
  const off = await docker(['exec', '-e', 'PLUGIN_FIXTURES_ENABLED=0', container('package-source'), 'node', 'src/main.ts']);
  if (!/PLUGIN_FIXTURES_ENABLED/.test(off.stderr + off.stdout)) problems.push('未显式开启时包源未拒绝启动');
  const profile = (await running(REDTEAM_HOST.id)) ? 'isolation' : 'default';
  if ((await envOf('package-source', 'PACKAGE_SOURCE_PROFILE')) !== profile) problems.push(`包源 profile ≠ ${profile}`);
  if (profile === 'default') {
    const m = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../deploy/compose/.generated/plugin-fixtures/default/manifest.json'), 'utf8')) as { fixtures: Record<string, unknown> };
    if (['redteam-bundle', 'redteam-kernel-row'].some((f) => f in m.fixtures)) problems.push('缺省 profile 的产物含红队夹具');
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `开发形态显式开启；生产配置与未开启时拒绝；profile ${profile}` };
};
