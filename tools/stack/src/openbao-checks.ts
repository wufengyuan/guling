// Smoke checks of spec 019 (T011): OpenBao's production shape, the audit device failing closed, AppRole address binding,
// key_ref models through the gateway, SeaweedFS mTLS / JWT, the pg_auth_members baseline, capabilities, rotation under
// traffic and the seal drill. Details carry statuses and counts only — never a secret value.
import { randomBytes } from 'node:crypto';
import type { Check, CheckResult } from './check-types.ts';
import { stackPaths, stackRunner } from './compose.ts';
import { Bao, DEMO_MODEL_KEY_NAME, ownerSql, rootToken, status, unseal, type Runner } from './openbao.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fail = (name: string, error: unknown): CheckResult => ({ name, ok: false, detail: String(error instanceof Error ? error.message : error).slice(0, 300) });

let runnerCache: Runner | undefined;
const runner = () => (runnerCache ??= stackRunner());
const root = () => new Bao(runner(), rootToken(stackPaths()));

/** Runs a Node script inside a service with `input` on stdin (secrets stay off the command line); stdout is JSON. */
function nodeIn(service: string, script: string, input = ''): Record<string, unknown> {
  const r = runner().exec(service, ['node', '--input-type=module', '-e', script], { input });
  try {
    return JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
  } catch {
    return { error: `exit ${r.code}` };
  }
}

const HTTPS_JS = (extra: string) => `
import https from 'node:https'; import net from 'node:net'; import { readFileSync } from 'node:fs';
let input = ''; for await (const c of process.stdin) input += c;
const ca = (() => { try { return readFileSync('/run/secrets/openbao_ca'); } catch { return undefined; } })();
const call = (method, path, opts = {}) => new Promise((resolve) => {
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const req = https.request({ host: '172.30.10.73', port: 8200, method, path: '/v1/' + path, ca, minVersion: 'TLSv1.2', maxVersion: opts.max ?? 'TLSv1.3', timeout: 5000,
    headers: { ...(opts.token ? { 'x-vault-token': opts.token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
    let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = undefined; } resolve({ status: res.statusCode, body: j }); });
  });
  req.on('error', (e) => resolve({ status: 0, error: e.code ?? 'error' }));
  req.on('timeout', () => req.destroy(new Error('timeout')));
  if (body) req.write(body); req.end();
});
${extra}`;

/** AC1: not dev mode, raft, unsealed, TLS 1.3 only with the OpenBao CA, in-container listener unreachable, audit on. */
export const openbaoCheck: Check = async () => {
  const name = 'openbao：生产形态（raft、已解封、TLS 1.3、容器内监听不可达、审计设备在用）';
  try {
    const s = JSON.parse(runner().exec('openbao', ['bao', 'status', '-address=http://127.0.0.1:8201', '-format=json']).stdout) as { initialized: boolean; sealed: boolean; storage_type: string };
    const audit = root().json<Record<string, { type: string }>>(['audit', 'list']);
    const out = nodeIn(
      'server',
      HTTPS_JS(`
const ok = await call('GET', 'sys/health');
const v12 = await call('GET', 'sys/health', { max: 'TLSv1.2' });
const internal = await new Promise((r) => { const s = net.connect(8201, '172.30.10.73'); s.on('connect', () => { s.destroy(); r('open'); }); s.on('error', (e) => r(e.code)); setTimeout(() => r('timeout'), 3000); });
const devPorts = await new Promise((r) => { const s = net.connect(8200, '172.30.10.80'); s.on('connect', () => { s.destroy(); r('open'); }); s.on('error', (e) => r(e.code)); setTimeout(() => r('timeout'), 3000); });
console.log(JSON.stringify({ health: ok.status, tls12: v12.status === 0 ? v12.error : v12.status, internal, devPorts }));`),
    );
    const ok = s.initialized && !s.sealed && s.storage_type === 'raft' && Object.values(audit).some((d) => d.type === 'file') && out.health === 200 && out.tls12 !== 200 && out.internal !== 'open' && out.devPorts !== 'open';
    return { name, ok, detail: JSON.stringify({ storage: s.storage_type, sealed: s.sealed, audit: Object.keys(audit), ...out }) };
  } catch (error) {
    return fail(name, error);
  }
};

/** AC1: with the audit device unwritable, OpenBao refuses requests (fail closed); restored afterwards. Local only. */
export const openbaoAuditFailClosedCheck: Check = async () => {
  const name = 'openbao：审计设备不可写时拒绝请求（失败即拒绝；本地破坏性步骤，随即恢复）';
  const r = runner();
  const bao = root();
  try {
    const before = bao.run(['token', 'lookup', '-format=json']).code;
    const stamp = Date.now();
    r.exec('openbao', ['sh', '-c', `mv /openbao/logs/audit.log /openbao/logs/audit-smoke-${stamp}.log && chmod 0500 /openbao/logs && kill -HUP $(pidof bao)`], { user: 'openbao' });
    await sleep(1500);
    const broken = bao.run(['token', 'lookup', '-format=json']).code;
    r.exec('openbao', ['sh', '-c', 'chmod 0700 /openbao/logs && kill -HUP $(pidof bao)'], { user: 'openbao' });
    await sleep(1500);
    const after = bao.run(['token', 'lookup', '-format=json']).code;
    return { name, ok: before === 0 && broken !== 0 && after === 0, detail: `正常 ${before}，审计不可写 ${broken}，恢复后 ${after}` };
  } catch (error) {
    r.exec('openbao', ['sh', '-c', 'chmod 0700 /openbao/logs; kill -HUP $(pidof bao)'], { user: 'openbao' });
    return fail(name, error);
  }
};

/** AC2: data-plane's secret_id cannot log in from another address; a data-plane token is refused elsewhere. */
export const approleBindingCheck: Check = async () => {
  const name = 'openbao：AppRole 绑定服务地址（他容器以 data-plane 的 secret_id 登录被拒、其令牌在他处被拒）';
  // Accessors of tokens issued by this check; revoked in `finally` so a throw never leaves a live token (review low).
  const issued = new Set<string>();
  const revoke = () => {
    for (const accessor of issued) {
      try {
        root().write('auth/token/revoke-accessor', { accessor });
        issued.delete(accessor);
      } catch {
        // Already revoked or OpenBao unreachable: the token expires with its 1 h TTL; nothing else to do here.
      }
    }
  };
  try {
    const p = stackPaths();
    const { readFileSync } = await import('node:fs');
    const roleId = readFileSync(`${p.secrets}/data_plane_approle_role_id`, 'utf8').trim();
    const secretId = readFileSync(`${p.secrets}/data_plane_approle_secret_id`, 'utf8').trim();
    const creds = JSON.stringify({ role_id: roleId, secret_id: secretId });
    const login = HTTPS_JS(`const r = await call('POST', 'auth/approle/login', { body: JSON.parse(input) }); console.log(JSON.stringify({ status: r.status, token: r.body?.auth?.client_token ?? null, accessor: r.body?.auth?.accessor ?? null }));`);
    const home = nodeIn('data-plane', login, creds);
    const away = nodeIn('model-gateway', login, creds);
    for (const t of [home, away]) if (typeof t.accessor === 'string') issued.add(t.accessor);
    const token = typeof home.token === 'string' ? home.token : '';
    const use = HTTPS_JS(`const r = await call('GET', 'auth/token/lookup-self', { token: input.trim() }); console.log(JSON.stringify({ status: r.status }));`);
    const elsewhere = nodeIn('model-gateway', use, token);
    const there = nodeIn('data-plane', use, token);
    // No live token is left behind (security review I2): the services may not revoke themselves (their policies deny
    // auth/token/revoke*), so the local root token revokes this one by accessor.
    revoke();
    const revoked = nodeIn('data-plane', use, token);
    const ok = home.status === 200 && token !== '' && typeof away.status === 'number' && away.status >= 400 && away.status < 500 && elsewhere.status === 403 && there.status === 200 && revoked.status === 403;
    return { name, ok, detail: `本址登录 ${home.status}，他址登录 ${away.status}；令牌本址 ${there.status}、他址 ${elsewhere.status}；检查后已按访问器吊销（${revoked.status}）` };
  } catch (error) {
    return fail(name, error);
  } finally {
    revoke();
  }
};

/** AC5: a catalog model with key_ref works through the gateway; a missing key is 503 key_unavailable. */
export const modelKeyRefCheck: Check = async (env) => {
  const name = '模型网关：带 key_ref 的模型可用，缺失的密钥 503（规格 019 AC5）';
  // Spec 022 AC1: a key_ref is used only on a backend declared `auth: tenant` (the local stack's `cloud-keyed`, egress); a
  // key_ref on an `auth: none` backend such as `sim` is refused as key_unavailable.
  const r = runner();
  const instance = `gsmoke-${randomBytes(4).toString('hex')}-keyref`;
  let egressBefore = '';
  let tenantId = '';
  try {
    const code = env.DEMO_TENANT_CODE ?? 'demo-hospital';
    if (!/^[a-z0-9-]+$/.test(code)) throw new Error('bad tenant code');
    const tenant = ownerSql(r, `select id from tenants where code = '${code}';\n`).trim();
    if (!/^[0-9a-f-]{36}$/.test(tenant)) throw new Error('demo tenant missing');
    const admin = ownerSql(r, `select id from members where tenant_id = '${tenant}' and login = 'admin';\n`).trim();
    if (!/^[0-9a-f-]{36}$/.test(admin)) throw new Error('demo admin missing');
    // `cloud-keyed` is an egress backend: with the tenant's egress off the gateway reroutes to the local model (no key read
    // at all), so the check allows egress for its duration and restores the tenant's setting afterwards.
    egressBefore = ownerSql(r, `select egress_allowed from tenants where id = '${tenant}';\n`).trim();
    tenantId = tenant;
    ownerSql(r, `update tenants set egress_allowed = true where id = '${tenant}';\n`);
    ownerSql(
      r,
      `insert into model_catalog (tenant_id, name, backend, backend_model, egress, key_ref, updated_by) values
         ('${tenant}', 'smoke-keyed', 'cloud-keyed', 'sim-orchestrator', true, 'openbao:kv/guling/${tenant}/models/${DEMO_MODEL_KEY_NAME}', '${admin}'),
         ('${tenant}', 'smoke-keyed-missing', 'cloud-keyed', 'sim-orchestrator', true, 'openbao:kv/guling/${tenant}/models/vendor-missing', '${admin}')
       on conflict (tenant_id, name) do nothing;
       insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ('${instance}', '${tenant}', 'smoke', 'smoke', 'smoke', 'smoke', 'ready');\n`,
    );
    const models = 'smoke-keyed,smoke-keyed-missing';
    const msg = Buffer.from(`guling-model-token-v3\0${instance}\0${models}`);
    // Local smoke only: the root token signs a credential for the synthetic instance, exactly as the server does.
    const sig = root().write<{ data: { signature: string } }>('transit/sign/guling-model-token', { input: msg.toString('base64') }).data.signature;
    const m = /^vault:v(\d+):(.+)$/.exec(sig)!;
    const token = `glm3_${instance}.${Buffer.from(models).toString('base64url')}.${m[1]}.${Buffer.from(m[2]!, 'base64').toString('base64url')}`;
    const js = `let t=''; for await (const c of process.stdin) t += c; const one = async (model) => (await fetch('http://172.30.20.40:8090/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + t.trim(), 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }) })).status; console.log(JSON.stringify({ keyed: await one('smoke-keyed'), missing: await one('smoke-keyed-missing') }));`;
    const out = nodeIn('runtime-dsh', js, token);
    return { name, ok: out.keyed === 200 && out.missing === 503, detail: JSON.stringify(out) };
  } catch (error) {
    return fail(name, error);
  } finally {
    try {
      ownerSql(r, `delete from kernel_instances where id = '${instance}';\n`);
      if (tenantId !== '' && (egressBefore === 't' || egressBefore === 'f')) ownerSql(r, `update tenants set egress_allowed = ${egressBefore === 't'} where id = '${tenantId}';\n`);
    } catch {
      // best effort
    }
  }
};

/** AC12: gRPC 18333 needs a pki-seaweed client certificate; volume / filer HTTP writes need a JWT. */
export const seaweedGrpcMtlsCheck: Check = async () => {
  const name = 'seaweedfs：18333 gRPC 无证书被拒；volume / filer 无 JWT 写入与删除被拒（规格 019 AC12）';
  try {
    const grpc = nodeIn('archiver', `import tls from 'node:tls'; const r = await new Promise((res) => { const s = tls.connect({ host: '172.30.50.10', port: 18333, ALPNProtocols: ['h2'], rejectUnauthorized: false }); let got = false; s.on('secureConnect', () => { s.write(Buffer.from('PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n')); s.write(Buffer.from([0,0,0,4,0,0,0,0,0])); }); s.on('data', () => { got = true; s.destroy(); res('h2-ok'); }); s.on('error', (e) => res('err:' + (e.code ?? 'error'))); s.on('close', () => { if (!got) res('closed'); }); setTimeout(() => { s.destroy(); res(got ? 'h2-ok' : 'timeout'); }, 4000); }); console.log(JSON.stringify({ grpc: r }));`);
    const w = runner().exec('seaweedfs', [
      'sh',
      '-c',
      `a=$(curl -s http://127.0.0.1:9333/dir/assign); fid=$(echo "$a" | sed -n 's/.*"fid":"\\([^"]*\\)".*/\\1/p'); url=$(echo "$a" | sed -n 's/.*"url":"\\([^"]*\\)".*/\\1/p'); echo "volume=$(echo x | curl -s -o /dev/null -w '%{http_code}' -F file=@- http://$url/$fid)"; echo "filerPut=$(echo x | curl -s -o /dev/null -w '%{http_code}' -F file=@- http://127.0.0.1:8888/smoke/a.txt)"; echo "filerDelete=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE http://127.0.0.1:8888/buckets/guling-audit-archive)"`,
    ]);
    const http = Object.fromEntries(w.stdout.trim().split('\n').map((l) => l.split('=') as [string, string]));
    const ok = typeof grpc.grpc === 'string' && grpc.grpc !== 'h2-ok' && http.volume === '401' && http.filerPut === '401' && http.filerDelete === '401';
    return { name, ok, detail: JSON.stringify({ ...grpc, ...http }) };
  } catch (error) {
    return fail(name, error);
  }
};

// Spec 040: + guling_pkgsrc (migration 0024, the package source).
const BASELINE = ['guling_app', 'guling_archiver', 'guling_dataplane', 'guling_gateway', 'guling_pkgsrc'].map((r) => `${r}|guling_bao|t|f|f`);
/** AC8: pg_auth_members rows touching the service roles or guling_bao equal the baseline exactly. */
export const authMembersCheck: Check = async () => {
  const name = 'postgres：pg_auth_members 与基线完全相同（guling_bao 只对五个服务角色有 ADMIN OPTION）';
  try {
    const rows = ownerSql(
      runner(),
      `select r.rolname || '|' || m.rolname || '|' || a.admin_option || '|' || a.inherit_option || '|' || a.set_option from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
        where r.rolname in ('guling_app','guling_dataplane','guling_gateway','guling_archiver','guling_bao') or m.rolname in ('guling_app','guling_dataplane','guling_gateway','guling_archiver','guling_bao') order by 1;\n`,
    )
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.replace(/true/g, 't').replace(/false/g, 'f'));
    return { name, ok: JSON.stringify(rows) === JSON.stringify(BASELINE), detail: `${rows.length} 行${JSON.stringify(rows) === JSON.stringify(BASELINE) ? '' : `：${rows.join('; ')}`}` };
  } catch (error) {
    return fail(name, error);
  }
};

/**
 * Spec 020 AC5 (H1): each tenant's two KEKs exist, and the policies give the server the columns KEK operations but
 * nothing on guling-handles-*, the data plane the handles operations but no columns datakey, the gateway and the
 * archiver nothing. Short-lived child tokens with exactly one policy, revoked by accessor afterwards.
 */
const allow = (c: string[]) => c.includes('update');
const deny = (c: string[]) => c.length === 1 && c[0] === 'deny';

export const openbaoPoliciesCheck: Check = async () => {
  const name = 'openbao：租户 KEK 策略（server 不能解开 guling-handles-*，data-plane 不能为列系列生成 DEK，网关与 archiver 无租户 KEK 操作）';
  const bao = root();
  const accessors: string[] = [];
  try {
    const tenant = ownerSql(runner(), "select id from tenants order by created_at limit 1;\n").trim();
    if (!/^[0-9a-f-]{36}$/.test(tenant)) return { name, ok: false, detail: '没有租户' };
    const keys = (['tenant', 'handles'] as const).map((k) => bao.run(['read', '-format=json', `transit/keys/guling-${k}-${tenant}`]).code === 0);
    const caps = (policy: string, paths: string[]): string[][] => {
      const t = JSON.parse(bao.must(['token', 'create', '-format=json', `-policy=${policy}`, '-no-default-policy', '-ttl=2m', '-orphan']).stdout) as { auth: { client_token: string; accessor: string } };
      accessors.push(t.auth.accessor);
      // sys/capabilities with the token in the request body (stdin), never on a command line.
      return paths.map((p) => {
        const r = bao.write<{ data?: Record<string, string[]> }>('sys/capabilities', { token: t.auth.client_token, paths: [p] });
        return [...(r.data?.[p] ?? r.data?.capabilities ?? ['none'])].toSorted();
      });
    };
    const T = `guling-tenant-${tenant}`;
    const H = `guling-handles-${tenant}`;
    const [sDk, sDe, sHm, sHdk, sHde, sHhm, sEnc, sRew] = caps('guling-server', [`transit/datakey/plaintext/${T}`, `transit/decrypt/${T}`, `transit/hmac/${T}`, `transit/datakey/plaintext/${H}`, `transit/decrypt/${H}`, `transit/hmac/${H}`, `transit/encrypt/${T}`, `transit/rewrap/${T}`]);
    const [dHdk, dHde, dDe, dDk, dHm] = caps('guling-data-plane', [`transit/datakey/plaintext/${H}`, `transit/decrypt/${H}`, `transit/decrypt/${T}`, `transit/datakey/plaintext/${T}`, `transit/hmac/${T}`]);
    const others = [...caps('guling-model-gateway', [`transit/decrypt/${T}`, `transit/datakey/plaintext/${H}`]), ...caps('guling-archiver', [`transit/decrypt/${T}`, `transit/decrypt/${H}`])];
    const result = {
      keks: keys.every(Boolean),
      server: allow(sDk!) && allow(sDe!) && allow(sHm!) && [sHdk!, sHde!, sHhm!, sEnc!, sRew!].every(deny),
      dataPlane: allow(dHdk!) && allow(dHde!) && allow(dDe!) && deny(dDk!) && deny(dHm!),
      gatewayArchiver: others.every(deny),
    };
    return { name, ok: Object.values(result).every(Boolean), detail: JSON.stringify(result) };
  } catch (error) {
    return fail(name, error);
  } finally {
    for (const accessor of accessors) {
      try {
        bao.write('auth/token/revoke-accessor', { accessor });
      } catch {
        // expires with its 2-minute TTL
      }
    }
  }
};

/** AC16: infrastructure containers have no NET_RAW in their effective capability set. */
export const capabilitiesCheck: Check = async () => {
  const name = '基础设施容器的有效能力集不含 NET_RAW（规格 019 AC16）';
  try {
    const out: Record<string, string> = {};
    for (const svc of ['postgres', 'valkey', 'seaweedfs', 'openbao']) {
      const line = runner()
        .exec(svc, ['sh', '-c', 'grep CapEff /proc/1/status; for p in /proc/[0-9]*; do grep CapEff $p/status 2>/dev/null; done'])
        .stdout.split('\n')
        .filter((l) => l.startsWith('CapEff'))
        .map((l) => BigInt(`0x${l.split(/\s+/)[1]}`));
      out[svc] = line.length === 0 ? 'unreadable' : line.some((c) => (c >> 13n) & 1n) ? 'NET_RAW' : 'ok';
    }
    return { name, ok: Object.values(out).every((v) => v === 'ok'), detail: JSON.stringify(out) };
  } catch (error) {
    return fail(name, error);
  }
};

/** AC14: rotate the gateway's database password and the model-token key under traffic; requests keep working. */
export const rotationCheck: Check = async (env, ctx) => {
  const name = '轮换：secrets:rotate db-guling-gateway 与 model-token 之后请求照常（规格 019 AC14）';
  try {
    const bao = root();
    bao.must(['write', '-f', 'database/rotate-role/guling-gateway']);
    bao.must(['write', '-f', 'transit/keys/guling-model-token/rotate']);
    await sleep(500);
    const r = await modelKeyRefCheck(env, ctx);
    return { name, ok: r.ok, detail: r.detail };
  } catch (error) {
    return fail(name, error);
  }
};

/** AC10: sealing OpenBao stops the four services (exit, no keys from cache); unsealing brings them back. Runs last. */
export const openbaoSealCheck: Check = async (env) => {
  const name = 'openbao：封存 → server / data-plane / 网关 / archiver 退出且接口不可用 → 解封后恢复';
  const r = runner();
  const services = ['server', 'data-plane', 'model-gateway', 'archiver'];
  const restarts = () => Object.fromEntries(services.map((s) => [s, Number(r.docker(['inspect', '-f', '{{.RestartCount}}', `${r.project()}-${s}-1`]).stdout.trim() || '0')]));
  try {
    const before = restarts();
    root().must(['operator', 'seal']);
    let exited: string[] = [];
    for (let i = 0; i < 40 && exited.length < services.length; i++) {
      await sleep(1000);
      const now = restarts();
      exited = services.filter((s) => now[s]! > before[s]! || !r.running(s));
    }
    const api = await fetch(`http://127.0.0.1:${env.EDGE_PORT}/api/me`, { signal: AbortSignal.timeout(5000) })
      .then((x) => x.status)
      .catch(() => 0);
    unseal(r, stackPaths());
    for (let i = 0; i < 60 && status(r)?.sealed !== false; i++) await sleep(500);
    // The four restart on their own (restart policy) once unsealed; wait up to 3 minutes for all of them to be healthy.
    // (`compose up --wait` would also re-run the one-shot migrate dependency.)
    const healthy = () => services.every((s) => r.docker(['inspect', '-f', '{{.State.Health.Status}}', `${r.project()}-${s}-1`]).stdout.trim() === 'healthy');
    let back = false;
    for (let i = 0; i < 90 && !back; i++) {
      back = healthy();
      if (!back) await sleep(2000);
    }
    const after = await fetch(`http://127.0.0.1:${env.EDGE_PORT}/api/me`, { signal: AbortSignal.timeout(5000) })
      .then((x) => x.status)
      .catch(() => 0);
    const ok = exited.length === services.length && api !== 200 && api !== 401 && back && after === 401;
    return { name, ok, detail: `退出 ${exited.length}/${services.length}（${exited.join(',')}），封存时接口 ${api}，解封后恢复 ${back ? '是' : '否'}、接口 ${after}` };
  } catch (error) {
    if (status(r)?.sealed === true) unseal(r, stackPaths());
    return fail(name, error);
  }
};

/**
 * AC11 scan set from OpenBao and its local files: current static-role passwords, every KV value (platform and the demo
 * model key), the AppRole secret_ids, the unseal key and the root token. Values stay in memory; checks report names.
 */
export async function openbaoSecretValues(): Promise<{ name: string; value: string }[]> {
  const { existsSync, readFileSync } = await import('node:fs');
  const p = stackPaths();
  const bao = root();
  const out: { name: string; value: string }[] = [];
  for (const role of ['guling-app', 'guling-dataplane', 'guling-gateway', 'guling-archiver']) out.push({ name: `database ${role}`, value: bao.json<{ data: { password: string } }>(['read', `database/static-creds/${role}`]).data.password });
  const walk = (mount: string, prefix: string): void => {
    const listed = bao.run(['kv', 'list', `-mount=${mount}`, '-format=json', prefix]);
    if (listed.code !== 0) return;
    for (const k of JSON.parse(listed.stdout) as string[]) {
      if (k.endsWith('/')) walk(mount, `${prefix}${k}`);
      else for (const [field, value] of Object.entries(bao.kvGet(mount, `${prefix}${k}`))) {
        // Identifiers, not secrets: the S3 access key name.
        if (value === 'none' || field === 'accessKey') continue;
        // PEM values: the longest base64 line (a key logged on one line would hide a whole-PEM match).
        const v = value.includes('-----BEGIN') ? (value.split('\n').filter((l) => !l.startsWith('-----')).toSorted((a, b) => b.length - a.length)[0] ?? '') : value;
        // Public keys are public: skip them.
        if (!value.includes('PUBLIC KEY')) out.push({ name: `${mount}:${prefix}${k}#${field}`, value: v });
      }
    }
  };
  walk('platform', '');
  walk('kv', '');
  for (const f of ['server', 'data_plane', 'model_gateway', 'archiver']) out.push({ name: `${f}_approle_secret_id`, value: readFileSync(`${p.secrets}/${f}_approle_secret_id`, 'utf8').trim() });
  for (const f of ['unseal', 'root-token']) if (existsSync(`${p.openbao}/${f}`)) out.push({ name: `openbao ${f}`, value: readFileSync(`${p.openbao}/${f}`, 'utf8').trim() });
  return out.filter((s) => s.value.length >= 8);
}

/** The current password of a static role (local smoke and tests; root token). */
export function staticPassword(role: 'guling-app' | 'guling-dataplane' | 'guling-gateway' | 'guling-archiver'): string {
  return root().json<{ data: { password: string } }>(['read', `database/static-creds/${role}`]).data.password;
}

/**
 * Spec 044 security re-review 7: the data runner's policy is exactly read on its own tenant's data source credentials —
 * another tenant's path, the claims private key and every platform path are denied; the server only sees metadata.
 */
const notReadable = (c: string[]) => !c.includes('read');

export const dataRunnerPolicyCheck: Check = async () => {
  const name = 'NFR-SEC-008 数据插件运行器的 OpenBao 策略只读本租户的数据源凭据（他租户路径、声明私钥与平台路径被拒）；server 只读元数据';
  const bao = root();
  try {
    const tenant = (process.env.DATA_RUNNER_T1_TENANT ?? '').trim();
    if (!/^[0-9a-f-]{36}$/.test(tenant)) return { name, ok: false, detail: '没有 DATA_RUNNER_T1_TENANT' };
    const other = '00000000-0000-4000-8000-0000000000ff';
    const caps = (policy: string, paths: string[]): string[][] => {
      const t = JSON.parse(bao.must(['token', 'create', '-format=json', `-policy=${policy}`, '-no-default-policy', '-ttl=2m', '-orphan']).stdout) as { auth: { client_token: string; accessor: string } };
      try {
        return paths.map((p) => {
          const r = bao.write<{ data?: Record<string, string[]> }>('sys/capabilities', { token: t.auth.client_token, paths: [p] });
          return [...(r.data?.[p] ?? r.data?.capabilities ?? ['none'])].toSorted();
        });
      } finally {
        bao.write('auth/token/revoke-accessor', { accessor: t.auth.accessor });
      }
    };
    const [own, foreign, claims, platform, ownMeta] = caps('guling-data-runner-t1', [`kv/data/guling/data-sources/${tenant}/synth-pg-ro`, `kv/data/guling/data-sources/${other}/x`, 'platform/data/data-plane/claims', 'platform/data/server/data-runner/data-runner-t1', `kv/metadata/guling/data-sources/${tenant}/synth-pg-ro`]);
    const [serverData, serverMeta] = caps('guling-server', [`kv/data/guling/data-sources/${tenant}/synth-pg-ro`, `kv/metadata/guling/data-sources/${tenant}/synth-pg-ro`]);
    const result = { own: own!.includes('read'), foreign: notReadable(foreign!), claims: notReadable(claims!), platform: notReadable(platform!), ownMeta: notReadable(ownMeta!), serverData: notReadable(serverData!), serverMeta: serverMeta!.includes('read') };
    return { name, ok: Object.values(result).every(Boolean), detail: JSON.stringify(result) };
  } catch (error) {
    return { name, ok: false, detail: String(error).slice(0, 200) };
  }
};
