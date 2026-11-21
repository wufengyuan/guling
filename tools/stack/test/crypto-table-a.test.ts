// Spec 021 AC17 (NFR-CMP-001), design "规格修订" table A: one test per stage 9 row. Rows "随套件" go through the CryptoSuite —
// intl results byte-identical to the previous direct SHA-256 / Ed25519 code (recomputed here the old way), the sm suite
// switches the algorithm; exception rows are listed in the source-constraint allow-list with their row and reason. A4 /
// A5 / A17 changed to keyed HMACs (T024; behaviour in kernel-permissions.test.ts, workbench-skills and member-mac tests).
import { createHash, createHmac, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleHash, canonicalJson, dataPlugins, detailSha256, manifestHash, ModelGatewayService, presetContentHash, presetFileHash, toolSignature } from '@guling/core';
import { Ed25519TokenSigner, INTL, serviceTokenSignerFromPem, SM, sm3, stampBodyDigest, verifiersFor, testSuite } from '@guling/crypto';
import { newStampKey, parseStamp, signStamp, verifyStamp, type HostRegistration } from '@guling/relay-stamp';
import { EXCEPTIONS } from './crypto-usage.test.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const oldSha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const exception = (row: string, files: string[]) => {
  for (const f of files) expect(EXCEPTIONS[f]?.reason, f).toMatch(new RegExp(`^表 A [A0-9 /]*\\b${row}\\b`));
};
const TENANT = '11111111-1111-4111-8111-111111111111';

describe('NFR-CMP-001 原语清单：阶段 9 的密码用途（规格 021 表 A）', () => {
  it('NFR-CMP-001 原语清单：中继标注签名（A1）', async () => {
    const key = newStampKey(INTL);
    const sm = newStampKey(SM);
    const reg = (k: typeof key): HostRegistration => ({ tenantId: TENANT, hostClass: 'personal', publicKeyPem: k.publicKeyPem, keyId: k.keyId });
    const ctx = { credential: { tenantId: TENANT, instanceId: 'pi-x1', hostId: 'runtime-dsh-p1' }, method: 'POST', rawTarget: '/mcp', body: Buffer.from('{}'), tlsClientHost: 'runtime-dsh-p1', now: 1_000 };
    const stampOf = (k: typeof key) => signStamp(k, { host: 'runtime-dsh-p1', tenant: TENANT, inst: 'pi-x1', m: 'POST', p: '/mcp', body: Buffer.from('{}'), now: 1_000 });
    const nonces = { claim: async () => true };
    // intl: v 1 = Ed25519, verifiable exactly as before (node:crypto Ed25519 over the encoded payload).
    const s1 = parseStamp(stampOf(key))!;
    expect(s1.claims.v).toBe(1);
    expect(verify(null, Buffer.from(s1.encoded), createPublicKey(key.publicKeyPem), s1.signature)).toBe(true);
    const intl = verifiersFor(INTL).stampVersions;
    expect(await verifyStamp(stampOf(key), ctx, { hosts: { lookup: async () => reg(key) }, nonces, versions: intl })).toMatchObject({ ok: true });
    // sm (part 2): v 2 = SM2; an intl verifier refuses it by its identifier, an sm verifier accepts it; never cross-tried.
    expect(parseStamp(stampOf(sm))!.claims.v).toBe(2);
    expect(await verifyStamp(stampOf(sm), ctx, { hosts: { lookup: async () => reg(sm) }, nonces, versions: intl })).toMatchObject({ ok: false, code: 'stamp-invalid', reason: 'version-not-allowed' });
    expect(await verifyStamp(stampOf(sm), ctx, { hosts: { lookup: async () => reg(sm) }, nonces, versions: verifiersFor(SM).stampVersions })).toMatchObject({ ok: true });
    expect(await verifyStamp(stampOf(key), ctx, { hosts: { lookup: async () => reg(key) }, nonces, versions: verifiersFor(SM).stampVersions })).toMatchObject({ ok: false, reason: 'version-not-allowed' });
    // The host process takes the suite; listeners pass the suite's allowed versions.
    expect(src('apps/runtime-host/src/personal/main.ts')).toContain('suite: suiteFromEnv(env)');
    for (const f of ['apps/data-plane/src/composition.ts', 'apps/model-gateway/src/main.ts', 'apps/package-source/src/main.ts']) expect(src(f), f).toContain('verifiersFor(suite).stampVersions');
  });

  it('NFR-CMP-001 原语清单：标注请求体摘要与标注公钥 keyId（A2）', () => {
    const body = Buffer.from('{"model":"x"}');
    expect(stampBodyDigest(1, body)).toBe(oldSha(body));
    expect(stampBodyDigest(2, body)).toBe(sm3(body).toString('hex'));
    const key = newStampKey(INTL);
    expect(key.keyId).toBe(createHash('sha256').update(key.publicKeyPem).digest('base64url').slice(0, 16));
    const sm = newStampKey(SM);
    expect(sm.keyId).toBe(sm3(sm.publicKeyPem).toString('base64url').slice(0, 16));
  });

  it('NFR-CMP-001 原语清单：数据插件与连接器插件运行器的调用令牌（A3）', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const viaSuite = serviceTokenSignerFromPem(INTL, 'data-plane', priv, pub);
    const token = viaSuite.sign({ sub: 'data-plane', aud: 'data-runner', typ: 'data-call' }, 60, 1_000);
    // intl: the same EdDSA token the direct Ed25519 signer verifies (unchanged format).
    expect(Ed25519TokenSigner.fromPem('data-plane', undefined, pub).verify(token, { aud: 'data-runner', typ: 'data-call' }, 1_010)).toMatchObject({ sub: 'data-plane' });
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())).toMatchObject({ alg: 'EdDSA' });
    for (const f of ['apps/plugin-runner/src/main.ts', 'apps/plugin-runner/src/data/main.ts', 'apps/server/src/composition.ts', 'apps/data-plane/src/composition.ts']) expect(src(f), f).toMatch(/serviceTokenSignerFromPem\(suite/);
    for (const f of ['apps/data-plane/src/plugin-catalog.ts', 'apps/data-plane/src/plugin-invoker.ts', 'apps/server/src/plugins.ts', 'apps/plugin-runner/src/main.ts', 'apps/plugin-runner/src/data/main.ts']) expect(src(f), f).not.toContain('Ed25519TokenSigner');
  });

  it('NFR-CMP-001 原语清单：内核权限待办冻结参数杂凑（A4，进程内例外 + 边界租户 HMAC）', () => {
    exception('A4', ['packages/kernel-dsh/src/driver.ts', 'packages/kernel-contract/src/fake-kernel.ts']);
    expect(src('packages/kernel-dsh/package.json')).not.toContain('@guling/crypto');
    const core = src('packages/core/src/kernel-permissions.ts');
    expect(core).not.toMatch(/createHash/);
    expect(core).toContain('KERNEL_INPUT_MAC_DOMAIN');
  });

  it('NFR-CMP-001 原语清单：审计中的技能名与路径摘要（A5，租户 HMAC）', () => {
    for (const f of ['packages/core/src/sessions.ts', 'packages/core/src/kernel-permissions.ts']) {
      expect(src(f), f).not.toMatch(/createHash|nameSha256|pathSha256/);
      expect(EXCEPTIONS[f], f).toBeUndefined();
    }
    expect(src('packages/core/src/sessions.ts')).toContain('nameMac');
    expect(src('packages/core/src/kernel-permissions.ts')).toContain('pathMac');
  });

  it('NFR-CMP-001 原语清单：model.requested 的转发请求体杂凑（A6）', () => {
    const deps = { tokenKeys: () => undefined, instances: { lookup: async () => undefined }, routes: { get: async () => undefined, list: async () => [] }, usage: { record: async () => undefined }, audit: { record: async () => undefined }, formats: [], backends: new Map([['sim', { egress: false }]]), defaultLocal: { backend: 'sim', model: 'm' } };
    const body = JSON.stringify({ model: 'm', messages: [] });
    expect(new ModelGatewayService({ ...deps, suite: INTL } as never).requestDigest(body)).toBe(oldSha(body));
    expect(new ModelGatewayService({ ...deps, suite: SM } as never).requestDigest(body)).toBe(sm3(body).toString('hex'));
    expect(src('apps/model-gateway/src/http.ts')).toContain('svc.requestDigest(forwarded)');
  });

  it('NFR-CMP-001 原语清单：数据插件工具定义指纹（A7）', () => {
    const t = { name: 'count_by_ward', description: '合成', inputSchema: { type: 'object' } };
    const old = oldSha(canonicalJson({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    expect(toolSignature(t, testSuite().hash)).toBe(old);
    expect(toolSignature(t, INTL.hash)).toBe(old);
    expect(toolSignature(t, SM.hash)).toBe(sm3(canonicalJson({ name: t.name, description: t.description, inputSchema: t.inputSchema })).toString('hex'));
    expect(src('apps/plugin-runner/src/data/main.ts')).toContain('toolHash: suite!.hash');
  });

  it('NFR-CMP-001 原语清单：插件源码包、清单杂凑与规则摘要（A8）', () => {
    const bundle = { files: { 'b.js': 'x', 'a.js': 'y' } };
    const h = createHash('sha256');
    for (const p of ['a.js', 'b.js']) h.update(`${p}\0${bundle.files[p as 'a.js']}\0`, 'utf8');
    expect(bundleHash(bundle, testSuite().hash)).toBe(h.digest('hex'));
    expect(bundleHash(bundle, SM.hash)).not.toBe(bundleHash(bundle, testSuite().hash));
    const tools = [{ name: 'b', inputSchema: {} }, { name: 'a', description: 'd' }];
    const normalised = [{ name: 'a', title: null, description: 'd', inputSchema: null, guling: null }, { name: 'b', title: null, description: null, inputSchema: {}, guling: null }];
    expect(manifestHash(tools as never, testSuite().hash)).toBe(oldSha(canonicalJson(normalised)));
    expect(manifestHash(tools as never, SM.hash)).toBe(sm3(canonicalJson(normalised)).toString('hex'));
    expect(src('apps/plugin-runner/src/main.ts')).toContain('bundleHash: suite!.hash');
  });

  it('NFR-CMP-001 原语清单：preset 内容杂凑、说明文件杂凑与工作目录段（A9）', () => {
    const c = { title: 't', description: 'd', instructions: 'i', tools: ['b', 'a'], routes: {} };
    const canonical = JSON.stringify({ description: 'd', instructions: 'i', routes: {}, title: 't', tools: ['a', 'b'] });
    expect(presetContentHash(c, testSuite().hash)).toBe(oldSha(canonical));
    expect(presetContentHash(c, SM.hash)).toBe(sm3(canonical).toString('hex'));
    expect(presetFileHash('# x\n', testSuite().hash)).toEqual(createHash('sha256').update('# x\n').digest());
    expect(presetFileHash('# x\n', SM.hash)).toEqual(sm3('# x\n'));
  });

  it('NFR-CMP-001 原语清单：入库报告中被裁剪路径的 HMAC（A10）', () => {
    // The launcher hands its suite's hash to the sandbox script (behaviour: apps/runtime-host/test/intake.test.ts).
    expect(src('apps/runtime-host/src/launcher/main.ts')).toContain('intakeHmacAlg: suite!.hash.name');
    expect(src('apps/runtime-host/sandbox/intake.ts')).toContain('createHmac(hmacAlg, hmacKey)');
  });

  it('NFR-CMP-001 原语清单：市场与平台归档内容地址（A11，外部格式例外候选）', () => {
    exception('A11', ['packages/core/src/dsh-plugins/archive.ts', 'packages/core/src/market/intake-worker.ts', 'packages/core/src/market/market-service.ts', 'packages/core/src/authoring/authoring-service.ts', 'packages/core/src/data-plugins/service.ts', 'apps/runtime-host/sandbox/intake.ts', 'apps/plugin-runner/src/data/install.ts']);
  });

  it('NFR-CMP-001 原语清单：npm 完整性值（A12，外部格式）', () => {
    exception('A12', ['packages/core/src/dsh-plugins/archive.ts', 'packages/core/src/market/intake-worker.ts', 'apps/runtime-host/sandbox/intake.ts']);
  });

  it('NFR-CMP-001 原语清单：外部发布物的固定杂凑（A13，外部格式）', () => {
    exception('A13', ['apps/runtime-host/src/launcher/main.ts', 'apps/plugin-runner/image/build-data-sandbox.ts', 'apps/plugin-runner/image/gen-seccomp.ts', 'apps/runtime-host/image/check.ts', 'tools/plugin-archive/src/vulndb.ts', 'tools/stack/src/market-checks.ts']);
  });

  it('NFR-CMP-001 原语清单：个人 / 创作实例键与组合哈希（A14，非密码用途）', () => {
    exception('A14', ['packages/core/src/personal-instances.ts']);
  });

  it('NFR-CMP-001 原语清单：数据插件句柄命名空间与沙箱标识（A15，非密码用途）', () => {
    exception('A15', ['packages/core/src/data-plugins/confirmation.ts', 'packages/core/src/data-plugins/mounts.ts']);
    // Persisted identifiers never follow the suite.
    expect(dataPlugins.dataHandleNamespace('install-1')).toBe(`dp-${oldSha('install-1').slice(0, 24)}`);
  });

  it('NFR-CMP-001 原语清单：缓存键、咨询锁键、沙箱规格与标识格式摘要（A16，非密码用途）', () => {
    exception('A16', ['packages/core/src/dsh-plugins/effective-set.ts', 'packages/core/src/market/conflicts.ts', 'apps/plugin-runner/src/data/sandboxes.ts', 'apps/model-gateway/src/main.ts', 'apps/server/src/composition.ts', 'packages/core/src/data-plugins/service.ts']);
  });

  it('NFR-CMP-001 原语清单：包源日志中的成员摘要（A17，每进程密钥 HMAC）', () => {
    const server = src('apps/package-source/src/server.ts');
    expect(server).not.toMatch(/createHash/);
    expect(server).toContain('suite.hmac(key');
    expect(EXCEPTIONS['apps/package-source/src/server.ts']).toBeUndefined();
  });

  it('NFR-CMP-001 原语清单：控制密钥与宿主共享密钥的等长比较（A18，非密码用途）', () => {
    exception('A18', ['apps/plugin-runner/src/auth.ts', 'apps/runtime-host/src/personal/host.ts']);
  });

  it('NFR-CMP-001 原语清单：个人监听 mTLS（A19，同"服务之间"的 TLS 例外）', () => {
    for (const f of ['apps/data-plane/src/mcp.ts', 'apps/model-gateway/src/personal.ts', 'apps/package-source/src/server.ts']) expect(src(f), f).toContain("requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3'");
  });

  it('NFR-CMP-001 原语清单：数据网关声明签名（A20，sm 切换的外部格式例外）', () => {
    // Already through @guling/crypto's Ed25519 signer: not a source-constraint exception; stays Ed25519 under sm.
    expect(src('apps/data-plane/src/composition.ts')).toContain("Ed25519TokenSigner.fromPem('data-claims'");
    expect(EXCEPTIONS['apps/data-plane/src/composition.ts']).toBeUndefined();
  });

  it('NFR-CMP-001 原语清单：入库决定请求的详情摘要（A21）', () => {
    const detail = { id: 'CVE-0000-0001', severity: 'HIGH' };
    expect(detailSha256(detail)).toBe(oldSha(canonicalJson(detail)));
    expect(detailSha256(detail, SM.hash)).toBe(sm3(canonicalJson(detail)).toString('hex'));
    expect(src('packages/core/src/market/market-service.ts')).toContain('detailSha256(d.detail, this.suite.hash)');
  });

  it('NFR-CMP-001 原语清单：入库报告中的 SBOM 摘要（A22）', () => {
    expect(src('packages/core/src/market/intake-worker.ts')).toContain('const sbomSha256 = this.d.suite.hash.hex(');
  });

  it('NFR-CMP-001 原语清单：SBOM 序列号派生（A23，非密码用途）', () => {
    exception('A23', ['packages/core/src/market/sbom.ts']);
  });

  it('NFR-CMP-001 原语清单：准备核对的行清单摘要（A24，非密码用途）', () => {
    exception('A24', ['packages/core/src/dsh-plugins/pipeline.ts']);
  });

  it('NFR-CMP-001 原语清单：安装列表游标的过滤条件摘要（A25，非密码用途）', () => {
    exception('A25', ['packages/core/src/market/installs-admin.ts']);
  });

  it('NFR-CMP-001 原语清单：数据插件安装沙箱的锁文件摘要（A26，非密码用途）', () => {
    exception('A26', ['apps/plugin-runner/sandbox/data-install.ts']);
  });

  it('NFR-CMP-001 原语清单：内核适配层 dump-config 的配置变化摘要（A27，非密码用途，实施中补登）', () => {
    exception('A27', ['packages/kernel-dsh/src/dump-config.ts']);
    expect(src('packages/kernel-dsh/package.json')).not.toContain('@guling/crypto');
  });

  it('NFR-CMP-001 原语清单：市场审核意见、撤回原因与草稿打包路径的审计摘要（A28，租户 HMAC）', () => {
    const market = src('packages/core/src/market/market-service.ts');
    expect(market).not.toMatch(/commentSha256|reasonSha256/);
    expect(market).toContain("'audit-comment:'");
    expect(market).toContain("'audit-reason:'");
    const authoring = src('packages/core/src/authoring/authoring-service.ts');
    expect(authoring).not.toContain('pathSha256');
    expect(authoring).toContain('audit-path:');
    // The tenantless platform table keeps no digest of the reason (0033).
    expect(src('packages/db/migrations/0033_keyed_digests_free_text.sql')).toContain('alter table revoked_archives drop column reason_sha256');
    // Behaviour: packages/core/test/market-hmac.test.ts.
    expect(createHmac('sha256', 'k').update('x').digest('hex')).not.toBe(oldSha('x'));
  });
});
