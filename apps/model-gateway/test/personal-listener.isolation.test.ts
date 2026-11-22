// Spec 039 AC5 / AC7 against the compose PostgreSQL: the personal listener (mTLS, relay stamps, shared nonces), the
// listener class of personal credentials and the domain-only reroute. Synthetic tenants and keys only.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { Database, PgAuditSink, PgHostRegistry, PgModelInstanceAuth, PgModelRouteSource, PgTurnWindow, PgUsageSink } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { CachedHostRegistry, devPki, newStampKey, personalListenerConfig, signStamp, STAMP_HEADER, ValkeyNonceStore, type DevPki, type NonceStore, type StampKey } from '@guling/relay-stamp';
import { listenGateway, type Listening } from '../src/http.ts';
import { ListenerGuard, PgInstanceClassSource } from '../src/listener-class.ts';
import { listenPersonal, OutsideTurnAudit } from '../src/personal.ts';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const KEY = testTokenKey();
const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const db = new Database(localDbConfig('guling_gateway'));
const tag = randomUUID().slice(0, 6);
const H1 = `pg-${tag}-p1`;
const H2 = `pg-${tag}-p2`;
const TMP_ROOT = join(import.meta.dirname, '../../../.tmp');
mkdirSync(TMP_ROOT, { recursive: true });
const TMP = mkdtempSync(join(TMP_ROOT, 'gw-personal-'));
let pki: DevPki;
const certs: Record<string, { cert: string; key: string }> = {};
const T = { a: '', member: '', space: '' };
const inst = { pa: `pi-${tag}-a`, pb: `pi-${tag}-b`, pd: `pi-${tag}-d`, sp: `sp-${tag}` };
const keys: Record<string, StampKey> = {};
let local: Server;
let cloud: Server;
const hits = { local: 0, cloud: 0 };
/** Spec 044 T010: the last body each backend received (the audited hash must be of exactly these bytes). */
const lastBody: Record<string, Buffer> = {};
let noAuditUrl = '';
const listeners: Listening[] = [];
let personalUrl = '';
let replicaUrl = '';
let downUrl = '';
let spaceUrl = '';
let gatedUrl = '';
let brokenUrl = '';

const backend = (which: 'local' | 'cloud') => createServer((req, res) => {
  hits[which]++;
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => (lastBody[which] = Buffer.concat(chunks)));
  req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: which } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })));
});
const urlOf = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;

/** Shared in-memory nonce store standing in for Valkey across the two "replicas". */
class SharedNonces implements NonceStore {
  readonly seen = new Set<string>();
  async claim(host: string, n: string): Promise<boolean> {
    if (this.seen.has(`${host}:${n}`)) return false;
    this.seen.add(`${host}:${n}`);
    return true;
  }
}

beforeAll(async () => {
  pki = devPki(TMP, 'gw-test-ca', 2);
  certs.server = pki.issue('gw', ['model-gateway.kernel-p1', 'localhost'], 'serverAuth');
  certs.h1 = pki.issue('h1', H1, 'clientAuth');
  certs.h2 = pki.issue('h2', H2, 'clientAuth');
  certs.stranger = pki.issue('x', `pg-${tag}-zz`, 'clientAuth');
  certs.serverEku = pki.issue('se', H1, 'serverAuth');
  await owner.withOwner(async (tx) => {
    T.a = (await tx.query<{ id: string }>("insert into tenants (code, name, egress_allowed) values ($1, $1, true) returning id", [`pg-${tag}`])).rows[0]!.id;
    T.member = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'doc', '医生（合成）') returning id", [T.a])).rows[0]!.id;
    T.space = (await tx.query<{ id: string }>("insert into spaces (tenant_id, name) values ($1, 'synthetic') returning id", [T.a])).rows[0]!.id;
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ($1, $2, 'k', 'v', 'd', 'h', 'ready')", [inst.sp, T.a]);
    for (const [id, host, purpose, domainOnly] of [[inst.pa, H1, 'clinical', false], [inst.pb, H1, 'research', false], [inst.pd, H2, 'qc_audit', true]] as const) {
      await tx.query(
        `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, domain_only, status)
         values ($1, $2, 'pk', 'v', 'd', $3, 'personal', $3, $4, $5, $6, $7, $8, 'ready')`,
        [id, T.a, host, T.member, T.space, purpose, createHash('sha256').update(id).digest(), domainOnly],
      );
    }
    await tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, 'cloud', 'openai-compatible', 'remote-x', true, $2)", [T.a, T.member]);
  });
  for (const h of [H1, H2]) {
    keys[h] = newStampKey();
    await app.withTenant(T.a, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, 'sup-1')", [h, T.a, keys[h]!.publicKeyPem, keys[h]!.keyId]));
  }
  local = backend('local');
  cloud = backend('cloud');
  for (const s of [local, cloud]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: new PgModelInstanceAuth(db),
    routes: new PgModelRouteSource(db),
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }], ['openai-compatible', { egress: true }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  const backends = { sim: { url: urlOf(local) }, 'openai-compatible': { url: urlOf(cloud) } };
  const classes = new PgInstanceClassSource(db);
  const registry = new CachedHostRegistry(new PgHostRegistry(db));
  const shared = new SharedNonces();
  // Spec 039 cases run with an open turn window; spec 040 AC14 cases use the database window (gated) below.
  const common = { port: 0, tls: { ca: pki.ca, ...certs.server! }, hosts: new Set([H1, H2]), registry, audit: new PgAuditSink(db), guard: new ListenerGuard('personal', classes), log: (e: unknown) => { if (process.env.GW_DEBUG) console.error('GWLOG', e); }, turns: { open: async () => true } };
  const p1 = await listenPersonal(svc, backends, { ...common, host: '127.0.0.1', nonces: shared });
  const p2 = await listenPersonal(svc, backends, { ...common, host: '127.0.0.1', nonces: shared });
  const down = await listenPersonal(svc, backends, { ...common, host: '127.0.0.1', nonces: new ValkeyNonceStore({ host: '127.0.0.1', port: 1, user: 'stamp', password: 'x', timeoutMs: 100 }) });
  const space = await listenGateway(svc, backends, 0, '127.0.0.1', () => undefined, { guard: new ListenerGuard('production', classes) });
  const gated = await listenPersonal(svc, backends, { ...common, host: '127.0.0.1', nonces: shared, turns: new PgTurnWindow(db, 30, 0) });
  const broken = await listenPersonal(svc, backends, { ...common, host: '127.0.0.1', nonces: shared, turns: { open: async () => { throw new Error('database down'); } } });
  // Spec 044 T010: a service whose audit sink fails (model.requested cannot be written).
  const failing = new ModelGatewayService({ tokenKeys: KEY.keyFor, instances: new PgModelInstanceAuth(db), routes: new PgModelRouteSource(db), usage: new PgUsageSink(db), audit: { record: async (e) => { if (e.type === 'model.requested') throw new Error('audit down (test)'); } }, formats: compileFormats([]), backends: new Map([['sim', { egress: false }], ['openai-compatible', { egress: true }]]), defaultLocal: { backend: 'sim', model: 'sim-orchestrator' } });
  const noAudit = await listenPersonal(failing, backends, { ...common, host: '127.0.0.1', nonces: shared });
  noAuditUrl = noAudit.url;
  listeners.push(p1, p2, down, space, gated, broken, noAudit);
  gatedUrl = gated.url;
  brokenUrl = broken.url;
  personalUrl = p1.url;
  replicaUrl = p2.url;
  downUrl = down.url;
  spaceUrl = space.url;
});
afterAll(async () => {
  for (const l of listeners) await l.close();
  for (const s of [local, cloud]) await new Promise((r) => s.close(r));
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [[H1, H2]]));
  await Promise.all([owner.close(), app.close(), db.close()]);
  rmSync(TMP, { recursive: true, force: true });
});

interface Call {
  base?: string;
  client?: keyof typeof certs | 'none';
  method?: string;
  path?: string;
  instance: string;
  model?: string;
  stamp?: string | ((body: Buffer) => string) | null;
  stampHost?: string;
  stampInst?: string;
  stampPath?: string;
}
const send = (c: Call): Promise<{ status: number; body: string; headers: Record<string, unknown>; stamp: string }> => {
  const method = c.method ?? 'POST';
  const path = c.path ?? (method === 'GET' ? '/v1/models' : '/v1/chat/completions');
  const body = Buffer.from(method === 'GET' ? '' : JSON.stringify({ model: c.model ?? 'guling-default', messages: [{ role: 'user', content: 'hi' }] }));
  const host = c.stampHost ?? H1;
  const stamp = c.stamp === null ? undefined : typeof c.stamp === 'function' ? c.stamp(body) : (c.stamp ?? signStamp(keys[host] ?? newStampKey(), { host, tenant: T.a, inst: c.stampInst ?? c.instance, m: method, p: c.stampPath ?? path, body }));
  const url = new URL(c.base ?? personalUrl);
  const client = c.client === 'none' ? undefined : certs[c.client ?? 'h1'];
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, method, path, servername: 'localhost', ca: pki.ca, ...client, agent: false, headers: { authorization: `Bearer ${mintTestToken(KEY, c.instance, ['cloud'])}`, 'content-type': 'application/json', 'content-length': body.length, ...(stamp === undefined ? {} : { [STAMP_HEADER]: stamp }) } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers, stamp: stamp ?? '' }));
    });
    req.on('error', reject);
    req.end(body);
  });
};
const code = (r: { body: string }) => (JSON.parse(r.body) as { error?: { code?: string } }).error?.code;

describe('REQ-EGR-005 模型网关个人监听（规格 039 AC5、AC7，真实数据库）', () => {
  it('REQ-EGR-005 有效标注的个人实例请求被转发，缺失、伪造与重放的标注被拒', async () => {
    expect((await send({ instance: inst.pa })).status).toBe(200);
    expect((await send({ instance: inst.pa, method: 'GET' })).status).toBe(200);
    expect(code(await send({ instance: inst.pa, stamp: null }))).toBe('stamp-missing');
    expect(code(await send({ instance: inst.pa, stamp: () => 'eyJ2IjoxfQ.AAAA' }))).toBe('stamp-invalid');
    expect(code(await send({ instance: inst.pa, stamp: (b) => signStamp(newStampKey(), { host: H1, tenant: T.a, inst: inst.pa, m: 'POST', p: '/v1/chat/completions', body: b }) }))).toBe('stamp-invalid');
    const first = await send({ instance: inst.pa });
    expect(first.status).toBe(200);
    expect(code(await send({ instance: inst.pa, stamp: first.stamp }))).toBe('stamp-replayed');
    const audits = await owner.withOwner((tx) => tx.query<{ n: string }>("select count(*) n from audit_events where tenant_id = $1 and type = 'model.stamp-rejected'", [T.a]));
    expect(Number(audits.rows[0]!.n)).toBeGreaterThanOrEqual(4);
  });

  it('REQ-EGR-005 标注宿主须等于 TLS 客户端 SAN 与实例行宿主', async () => {
    // Stamp by H1 over an H2 client certificate.
    expect(code(await send({ instance: inst.pa, client: 'h2' }))).toBe('stamp-host-mismatch');
    // Instance row on H2 (pd), stamp and certificate from H1.
    expect(code(await send({ instance: inst.pd, client: 'h1', stampHost: H1 }))).toBe('stamp-host-mismatch');
    // A certificate outside the manifest, a server-EKU certificate, no certificate.
    expect(code(await send({ instance: inst.pa, client: 'stranger' }))).toBe('stamp-host-mismatch');
    // A server-EKU certificate fails the TLS client-purpose check; no certificate fails the handshake.
    await expect(send({ instance: inst.pa, client: 'serverEku' })).rejects.toThrow();
    await expect(send({ instance: inst.pa, client: 'none' })).rejects.toThrow();
  });

  it('REQ-EGR-005 原始请求目标与标注路径须完全相等', async () => {
    expect(code(await send({ instance: inst.pa, method: 'GET', stampPath: '/v1/chat/completions' }))).toBe('stamp-target-mismatch');
    for (const path of ['/v1/models/', '/v1//models', '/v1/models?x=1', '/v1/%6dodels', '/v1/embeddings']) expect((await send({ instance: inst.pa, method: 'GET', path })).status, path).toBe(404);
  });

  it('REQ-EGR-005 跨副本重放被共享随机数拒绝', async () => {
    const r = await send({ instance: inst.pa });
    expect(r.status).toBe(200);
    expect(code(await send({ base: replicaUrl, instance: inst.pa, stamp: r.stamp }))).toBe('stamp-replayed');
  });

  it('REQ-EGR-005 随机数存储不可用即 503', async () => {
    const r = await send({ base: downUrl, instance: inst.pa });
    expect(r.status).toBe(503);
    expect(code(r)).toBe('stamp-store-unavailable');
  });

  it('REQ-EGR-005 登记宿主列表与配置不一致即启动失败', () => {
    const manifest = join(TMP, 'personal-hosts.json');
    writeFileSync(manifest, JSON.stringify({ v: 1, hosts: [{ id: 'runtime-dsh-p1', network: 'kernel-p1' }, { id: 'runtime-dsh-p2', network: 'kernel-p2' }] }));
    const base = { MODEL_GATEWAY_HOSTS_P: '172.30.22.40', PERSONAL_HOSTS_MANIFEST: manifest, PERSONAL_TLS_CA_FILE: join(TMP, 'gw-test-ca.pem'), PERSONAL_TLS_CERT_FILE: join(TMP, 'gw-test-ca.pem'), PERSONAL_TLS_KEY_FILE: join(TMP, 'gw-test-ca.key'), VALKEY_URL: 'redis://valkey:6379', VALKEY_STAMP_PASSWORD: 'synthetic' };
    expect(personalListenerConfig({ ...base, PERSONAL_HOSTS: 'runtime-dsh-p1,runtime-dsh-p2' }, 'MODEL_GATEWAY_HOSTS_P', 'MODEL_GATEWAY_PORT_P', 8093)?.hosts).toEqual(new Set(['runtime-dsh-p1', 'runtime-dsh-p2']));
    for (const hosts of ['runtime-dsh-p1', 'runtime-dsh-p1,runtime-dsh-p2,runtime-dsh-prt', 'runtime-dsh-p1,runtime-dsh-p1']) expect(() => personalListenerConfig({ ...base, PERSONAL_HOSTS: hosts }, 'MODEL_GATEWAY_HOSTS_P', 'MODEL_GATEWAY_PORT_P', 8093), hosts).toThrow(/manifest/);
    expect(() => personalListenerConfig({ ...base, PERSONAL_HOSTS: 'runtime-dsh-p1,runtime-dsh-p2', VALKEY_URL: undefined }, 'MODEL_GATEWAY_HOSTS_P', 'MODEL_GATEWAY_PORT_P', 8093)).toThrow(/VALKEY_URL/);
    expect(personalListenerConfig({}, 'MODEL_GATEWAY_HOSTS_P', 'MODEL_GATEWAY_PORT_P', 8093)).toBeUndefined();
  });

  it('NFR-SEC-001 个人凭据只在个人监听上有效', async () => {
    const onSpace = await fetch(`${spaceUrl}/v1/models`, { headers: { authorization: `Bearer ${mintTestToken(KEY, inst.pa, ['cloud'])}` } });
    expect(onSpace.status, await onSpace.clone().text()).toBe(401);
    // A space instance's credential with a valid stamp on the personal listener.
    expect((await send({ instance: inst.sp, method: 'GET' })).status).toBe(401);
  });

  it('NFR-SEC-008 以他实例凭据调用被拒', async () => {
    // pb's credential with a stamp the relay of pa produced.
    expect(code(await send({ instance: inst.pb, stampInst: inst.pa }))).toBe('stamp-invalid');
  });

  it('REQ-EGR-005 只限域内实例的模型请求全部改投域内后端', async () => {
    const before = { ...hits };
    const r = await send({ instance: inst.pd, client: 'h2', stampHost: H2, model: 'cloud' });
    expect(r.status).toBe(200);
    expect(r.headers['x-guling-rerouted']).toBe('domain-only');
    expect(hits.cloud).toBe(before.cloud);
    expect(hits.local).toBe(before.local + 1);
    // A non-domain-only instance reaches the egress backend for the same model.
    expect((await send({ instance: inst.pa, model: 'cloud' })).headers['x-guling-rerouted']).toBeUndefined();
    expect(hits.cloud).toBe(before.cloud + 1);
    const audit = await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'egress.rerouted' and target = $2", [T.a, inst.pd]));
    expect(audit.rows.map((x) => (JSON.parse(x.payload) as { after: { reason: string } }).after)[0]).toMatchObject({ reason: 'domain-only' });
  });
});

describe('NFR-SEC-008 模型请求的回合门控（规格 040 AC14，真实数据库）', () => {
  let session = '';
  beforeAll(async () => {
    session = randomUUID();
    await app.withTenant(T.a, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [session, T.a, T.space, T.member, inst.pa]));
  });
  const reset = () => owner.withOwner(async (tx) => {
    await tx.query('update sessions set turn_id = null, turn_started_at = null where id = $1', [session]);
    await tx.query('update kernel_instances set last_turn_ended_at = null where id = $1', [inst.pa]);
  });

  it('NFR-SEC-008 用例 8a 回合外的模型请求被拒而模型列表放行', async () => {
    await reset();
    const r = await send({ base: gatedUrl, instance: inst.pa });
    expect(r.status).toBe(409);
    expect(code(r)).toBe('outside-turn');
    expect((await send({ base: gatedUrl, instance: inst.pa, method: 'GET' })).status).toBe(200);
    await app.withTenant(T.a, (tx) => tx.query('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [session]));
    expect((await send({ base: gatedUrl, instance: inst.pa })).status).toBe(200);
    const audits = await owner.withOwner((tx) => tx.query("select 1 from audit_events where tenant_id = $1 and type = 'model.outside-turn'", [T.a]));
    expect(audits.rowCount).toBeGreaterThanOrEqual(1);
  });

  it('NFR-SEC-008 回合结束后宽限期内放行、之后被拒', async () => {
    await reset();
    await owner.withOwner((tx) => tx.query("update kernel_instances set last_turn_ended_at = now() - interval '10 seconds' where id = $1", [inst.pa]));
    expect((await send({ base: gatedUrl, instance: inst.pa })).status).toBe(200);
    await owner.withOwner((tx) => tx.query("update kernel_instances set last_turn_ended_at = now() - interval '31 seconds' where id = $1", [inst.pa]));
    expect(code(await send({ base: gatedUrl, instance: inst.pa }))).toBe('outside-turn');
  });

  it('NFR-SEC-008 回合标记超过 120 秒未刷新即视为不在回合中', async () => {
    await reset();
    await app.withTenant(T.a, (tx) => tx.query('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [session]));
    await owner.withOwner((tx) => tx.query("update sessions set turn_seen_at = now() - interval '121 seconds' where id = $1", [session]));
    expect(code(await send({ base: gatedUrl, instance: inst.pa }))).toBe('outside-turn');
    await reset();
  });

  it('NFR-SEC-008 个人监听上未列出的方法与路径一律拒绝；回合状态不可用即 503', async () => {
    for (const [method, path, status] of [['GET', '/v1/embeddings', 404], ['POST', '/v1/embeddings', 404], ['DELETE', '/v1/models', 405], ['PUT', '/v1/chat/completions', 405], ['GET', '/v1/chat/completions', 405], ['POST', '/healthz', 404]] as const) {
      expect((await send({ base: gatedUrl, instance: inst.pa, method, path })).status, `${method} ${path}`).toBe(status);
    }
    expect(code(await send({ base: brokenUrl, instance: inst.pa }))).toBe('turn-state-unavailable');
  });

  it('NFR-SEC-008 回合外审计按实例每分钟一条，被抑制次数由定时任务补写', async () => {
    const rows: { instanceId: string; suppressed: number }[] = [];
    let t = 1_000_000;
    const a = new OutsideTurnAudit({ record: (e) => void rows.push(e.after as never) }, () => undefined, () => t);
    for (let i = 0; i < 5; i++) await a.record('t', 'i-1');
    await a.record('t', 'i-2');
    expect(rows).toEqual([{ instanceId: 'i-1', suppressed: 0 }, { instanceId: 'i-2', suppressed: 0 }]);
    await a.flush();
    expect(rows.at(-1)).toEqual({ instanceId: 'i-1', suppressed: 4 });
    t += 61_000;
    await a.record('t', 'i-1');
    expect(rows.at(-1)).toEqual({ instanceId: 'i-1', suppressed: 0 });
  });
});

const requested = async (instanceId: string) => (await owner.withOwner((tx) => tx.query<{ payload: string; actor: string }>("select payload, actor from audit_events where tenant_id = $1 and type = 'model.requested' and target = $2 order by seq", [T.a, instanceId]))).rows.map((r) => ({ actor: r.actor, ...(JSON.parse(r.payload).after as Record<string, unknown>) }) as Record<string, unknown>);

describe('NFR-SEC-009 个人与创作实例的模型请求审计（规格 044 T010，真实数据库）', () => {

  it('NFR-SEC-009 个人监听的每个模型请求在转发前写 model.requested，字段齐全且不含请求内容', async () => {
    const before = (await requested(inst.pa)).length;
    const r = await send({ instance: inst.pa });
    expect(r.status).toBe(200);
    const rows = await requested(inst.pa);
    expect(rows).toHaveLength(before + 1);
    const row = rows.at(-1)!;
    expect(row).toMatchObject({ actor: T.member, instanceId: inst.pa, memberId: T.member, spaceId: T.space, purpose: null, instanceClass: 'personal', kernelVersion: 'v', domainOnly: false, model: 'guling-default', origin: 'personal-instance', findings: [] });
    expect(row.compositionHash).toBe(createHash('sha256').update(inst.pa).digest('hex'));
    // The hash is of exactly the bytes the backend received.
    expect(row.requestSha256).toBe(createHash('sha256').update(lastBody.local!).digest('hex'));
    expect(JSON.stringify(row)).not.toContain('"hi"');
  });

  it('NFR-SEC-009 审计写入失败时模型请求被拒绝（503），请求不转发', async () => {
    const before = hits.local;
    const r = await send({ base: noAuditUrl, instance: inst.pa });
    expect([r.status, code(r)]).toEqual([503, 'audit_unavailable']);
    expect(hits.local).toBe(before);
  });

  it('NFR-SEC-009 共享实例的模型请求不写 model.requested', async () => {
    const body = JSON.stringify({ model: 'guling-default', messages: [{ role: 'user', content: 'hi' }] });
    const r = (await fetch(`${spaceUrl}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${mintTestToken(KEY, inst.sp, ['cloud'])}`, 'content-type': 'application/json' }, body })).status;
    expect(r).toBe(200);
    expect(await requested(inst.sp)).toEqual([]);
  });
});
