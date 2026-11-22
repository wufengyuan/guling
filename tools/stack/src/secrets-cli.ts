#!/usr/bin/env node
// pnpm secrets:* — OpenBao operations for the local stack (spec 019 AC14, AC15; operations manual). Every command uses a
// 15-minute guling-ops token issued with the local root token (production: the operator's own OpenBao identity). Values
// are read from stdin and passed on stdin; nothing prints a secret.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Bao, BaoError, configureOpenBao, ensureTenantKeys, ensureSeaweedSecurity, issueSecretId, openbaoUp, opsToken, ownerSql, pathsOf, rootToken, secretIdValid, status, unseal, APPROLES, DB_ROLES, type Paths, type Runner } from './openbao.ts';
import { ensureEnv, SERVICES } from './env.ts';
import { composeRunner } from './runner.ts';
import { retireTenantKek, sqlLiteral } from './crypto-cli.ts';
import { baoKv, initSm, retireModelTokenSm2, retireSoftKek, rotateSm2, rotateSoftKey } from './sm-secrets.ts';
import { GATEWAY_PEER_KEYS_PATH, writeGatewayPeerKeys } from './peer-keys.ts';
import { COMPOSE_DIR, composeArgs, ENV_PATH, ROOT } from './compose.ts';
import { assertSmSecretCommandAllowed } from './crypto-suite.ts';

type Log = (s: string) => void;
const TENANT_CODE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MODEL_NAME = /^[a-z0-9-]{1,64}$/;
const COMPOSE_SERVICE: Record<(typeof SERVICES)[number], string> = { server: 'server', data_plane: 'data-plane', model_gateway: 'model-gateway', archiver: 'archiver' };

export function rotateDb(bao: Bao, role: string): void {
  if (!(role in DB_ROLES)) throw new BaoError(`unknown database role ${role} (one of ${Object.keys(DB_ROLES).join(', ')})`);
  bao.must(['write', '-f', `database/rotate-role/${role}`]);
}

export function rotateTransit(bao: Bao, key: 'guling-model-token' | 'guling-audit-checkpoint'): number {
  bao.must(['write', '-f', `transit/keys/${key}/rotate`]);
  return bao.json<{ data: { latest_version: number } }>(['read', `transit/keys/${key}`]).data.latest_version;
}

/** Key algorithm and version of running instances (owner, `ops_model_key_versions()`, spec 021); null versions count as 0. */
export function runningModelKeys(r: Runner): { alg: string; version: number }[] {
  return ownerSql(r, "select coalesce(model_key_alg, 'ed25519') || '|' || coalesce(model_key_version, 0) from ops_model_key_versions();\n")
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(ed25519|sm2)\|\d+$/.test(l))
    .map((l) => ({ alg: l.split('|')[0]!, version: Number(l.split('|')[1]) }));
}
/** Transit key versions of running instances: only `model_key_alg = 'ed25519'` (spec 019's retire, filtered by spec 021). */
export function runningModelKeyVersions(r: Runner): number[] {
  return runningModelKeys(r)
    .filter((k) => k.alg === 'ed25519')
    .map((k) => k.version);
}

/**
 * `retire model-token --below N`: refused while a running instance uses a lower version; otherwise both minimum versions
 * become N (the gateway's set drops the old keys within 60 s). `retire audit-checkpoint --below N` only stops signing with
 * older versions: old checkpoints must stay verifiable forever.
 */
export function retire(bao: Bao, key: 'guling-model-token' | 'guling-audit-checkpoint', below: number, running: number[]): void {
  if (!Number.isInteger(below) || below < 2) throw new BaoError('--below must be an integer ≥ 2');
  const latest = bao.json<{ data: { latest_version: number } }>(['read', `transit/keys/${key}`]).data.latest_version;
  if (below > latest) throw new BaoError(`--below ${below} is above the latest version ${latest}`);
  if (key === 'guling-model-token') {
    const old = running.filter((v) => v < below);
    if (old.length > 0) throw new BaoError(`refused: ${old.length} running instance(s) still use a model-token version below ${below} (restart them first)`);
    bao.write(`transit/keys/${key}/config`, { min_decryption_version: below, min_encryption_version: below });
  } else {
    bao.write(`transit/keys/${key}/config`, { min_encryption_version: below });
  }
}

/**
 * `rotate approle-<service>`: issue a new secret_id and write it, destroy the old one by accessor, revoke every token the
 * role issued (by accessor, `meta.role_name`), then the caller recreates the service container.
 */
export function rotateAppRole(bao: Bao, p: Paths, svc: (typeof SERVICES)[number]): { revoked: number } {
  const a = APPROLES[svc];
  const file = resolve(p.secrets, `${svc}_approle_secret_id`);
  const old = readFileSync(file, 'utf8').trim();
  const fresh = issueSecretId(bao, a.role);
  writeFileSync(file, fresh, { mode: 0o600 });
  if (old !== '' && secretIdValid(bao, a.role, old)) {
    const acc = bao.write<{ data: { secret_id_accessor: string } }>(`auth/approle/role/${a.role}/secret-id/lookup`, { secret_id: old }).data.secret_id_accessor;
    bao.write(`auth/approle/role/${a.role}/secret-id-accessor/destroy`, { secret_id_accessor: acc });
  }
  let revoked = 0;
  const accessors = bao.json<{ data: { keys: string[] } }>(['list', 'auth/token/accessors']).data.keys ?? [];
  for (const acc of accessors) {
    const meta = bao.run(['write', '-format=json', 'auth/token/lookup-accessor', '-'], JSON.stringify({ accessor: acc }));
    if (meta.code !== 0) continue;
    const role = (JSON.parse(meta.stdout) as { data?: { meta?: { role_name?: string } | null } }).data?.meta?.role_name;
    if (role !== a.role) continue;
    bao.write('auth/token/revoke-accessor', { accessor: acc });
    revoked++;
  }
  return { revoked };
}

export function modelKeyPath(tenantId: string, name: string): string {
  if (!/^[0-9a-f-]{36}$/.test(tenantId) || !MODEL_NAME.test(name)) throw new BaoError('invalid tenant id or model key name');
  return `guling/${tenantId}/models/${name}`;
}
export function tenantIdOf(r: Runner, code: string): string {
  if (!TENANT_CODE.test(code)) throw new BaoError('invalid tenant code');
  const id = ownerSql(r, `select id from tenants where code = '${code}';\n`).trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new BaoError(`tenant ${code} not found`);
  return id;
}
/** `model-key put`: the key from stdin, passed on stdin (`apiKey=-`); prints the path, never the value. */
export function putModelKey(bao: Bao, path: string, value: string): void {
  const v = value.replace(/\r?\n$/, '');
  if (v === '' || /\s/.test(v)) throw new BaoError('the model key from stdin is empty or contains whitespace');
  bao.must(['kv', 'put', '-mount=kv', path, 'apiKey=-'], v);
}
/** `model-key delete`: deletes the KV metadata — every version is destroyed (no `?version=N` read afterwards). */
export function deleteModelKey(bao: Bao, path: string): void {
  bao.must(['kv', 'metadata', 'delete', '-mount=kv', path]);
}

/** Spec 044 AC4: KV v2 path of a data source credential reference (`kv/guling/data-sources/<tenant>/<ref>`, field `value`). */
export function dataSourcePath(tenantId: string, ref: string): string {
  if (!/^[0-9a-f-]{36}$/.test(tenantId) || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(ref)) throw new BaoError('invalid tenant id or credential reference');
  return `guling/data-sources/${tenantId}/${ref}`;
}
/** `data-source put`: the credential from stdin (≥ 16 characters, no whitespace), passed on stdin; never printed. */
export function putDataSource(bao: Bao, path: string, value: string): void {
  const v = value.replace(/\r?\n$/, '');
  if (v.length < 16 || /\s/.test(v)) throw new BaoError('the credential from stdin is shorter than 16 characters or contains whitespace');
  bao.must(['kv', 'put', '-mount=kv', path, 'value=-'], v);
}
/** `data-source list`: the tenant's references only (never a value). */
export function listDataSourceRefs(bao: Bao, tenantId: string): string[] {
  const r = bao.run(['kv', 'list', '-format=json', '-mount=kv', `guling/data-sources/${tenantId}`]);
  if (r.code !== 0) return [];
  return (JSON.parse(r.stdout) as string[]).filter((k) => /^[a-z0-9][a-z0-9-]{2,62}$/.test(k)).toSorted();
}

/** Spec 027 AC3: KV v2 path of a lake source's role passwords (`platform/connector-lake/sources/<source>`, fields L1, L2, L3?). */
export function lakeSourcePath(source: string): string {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(source)) throw new BaoError('invalid lake source name');
  return `connector-lake/sources/${source}`;
}
/** `lake-source put <source>`: a JSON object `{ "L1": "…", "L2": "…", "L3"?: "…" }` from stdin (each ≥ 16 characters); never printed. */
export function putLakeSource(bao: Bao, path: string, raw: string): void {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new BaoError('stdin must be a JSON object with L1, L2 and optionally L3');
  }
  const o = v as Record<string, unknown>;
  const keys = v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.keys(o) : [];
  const ok = keys.includes('L1') && keys.includes('L2') && keys.every((k) => ['L1', 'L2', 'L3'].includes(k) && typeof o[k] === 'string' && (o[k] as string).length >= 16 && !/\s/.test(o[k] as string));
  if (!ok) throw new BaoError('stdin must be a JSON object with L1, L2 and optionally L3 (each ≥ 16 characters, no whitespace)');
  bao.must(['kv', 'put', '-mount=platform', path, '-'], JSON.stringify(Object.fromEntries(keys.map((k) => [k, o[k]]))));
}
/** `lake-source show-version <source>`: the current version only (never a value). */
export function lakeSourceVersion(bao: Bao, path: string): number | undefined {
  const r = bao.run(['kv', 'metadata', 'get', '-format=json', '-mount=platform', path]);
  return r.code === 0 ? (JSON.parse(r.stdout) as { data: { current_version: number } }).data.current_version : undefined;
}

/** `snapshot --out <dir>`: raft snapshot through the in-container listener; returns the file and its SHA-256. */
export function snapshot(r: Runner, bao: Bao, outDir: string): { file: string; sha256: string; bytes: number } {
  const name = `/tmp/snap-${randomBytes(4).toString('hex')}.bin`;
  bao.must(['operator', 'raft', 'snapshot', 'save', name]);
  const b64 = r.exec('openbao', ['sh', '-c', `base64 ${name}; rm -f ${name}`]);
  if (b64.code !== 0) throw new BaoError('reading the snapshot failed');
  const buf = Buffer.from(b64.stdout.replace(/\s+/g, ''), 'base64');
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const file = resolve(outDir, `openbao-${new Date().toISOString().replace(/[:.]/g, '-')}.snap`);
  writeFileSync(file, buf, { mode: 0o600 });
  return { file, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * `restore-drill` (local only, AC15): snapshot → destroy baodata → a fresh OpenBao restores the snapshot → unseal with the
 * kept key → full configuration again (the TLS certificate is a volume file, re-issued by the restored PKI).
 */
export async function restoreDrill(r: Runner, p: Paths, log: Log): Promise<{ sha256: string }> {
  const bao = new Bao(r, opsToken(r, p));
  const snap = snapshot(r, bao, resolve(p.openbao, 'drill'));
  log(`1. 快照：${snap.bytes} 字节，SHA-256 ${snap.sha256}`);
  r.compose(['rm', '-sf', 'openbao']);
  const vol = `${r.project()}_baodata`;
  if (r.docker(['volume', 'rm', vol]).code !== 0) throw new BaoError(`removing ${vol} failed`);
  log(`2. 已销毁数据卷 ${vol}`);
  process.env.BAO_CONFIG = 'config-bootstrap.hcl';
  if (r.compose(['up', '-d', '--no-deps', 'openbao']) !== 0) throw new BaoError('fresh openbao did not start');
  let s = undefined;
  for (let i = 0; i < 120 && s === undefined; i++) {
    s = status(r);
    if (s === undefined) await sleep(500);
  }
  if (s === undefined) throw new BaoError('fresh openbao does not answer');
  // A throwaway initialisation only to be allowed to restore; its key and token are kept in memory and die with it.
  const init = JSON.parse(r.exec('openbao', ['bao', 'operator', 'init', '-address=http://127.0.0.1:8201', '-key-shares=1', '-key-threshold=1', '-format=json']).stdout) as { unseal_keys_b64: string[]; root_token: string };
  new Bao(r, 'none').must(['write', '-format=json', 'sys/unseal', '-'], JSON.stringify({ key: init.unseal_keys_b64[0] }));
  for (let i = 0; i < 60 && status(r)?.sealed !== false; i++) await sleep(500);
  await sleep(2000);
  const b64 = readFileSync(snap.file).toString('base64');
  if (r.exec('openbao', ['sh', '-c', 'base64 -d > /tmp/restore.snap'], { input: b64 }).code !== 0) throw new BaoError('copying the snapshot failed');
  new Bao(r, init.root_token).must(['operator', 'raft', 'snapshot', 'restore', '-force', '/tmp/restore.snap']);
  r.exec('openbao', ['rm', '-f', '/tmp/restore.snap']);
  for (let i = 0; i < 60 && status(r)?.sealed !== true; i++) await sleep(500);
  unseal(r, p);
  log('3. 新 OpenBao 已恢复快照并以原解封密钥解封');
  await openbaoUp(r, p, log);
  rootToken(p);
  return { sha256: snap.sha256 };
}

/** `stack:dev-secrets`: current values for host-mode development, under .generated/dev-secrets (0700 / 0600). */
export function devSecrets(bao: Bao, p: Paths): string[] {
  const dir = resolve(p.composeDir, '.generated/dev-secrets');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  for (const role of Object.keys(DB_ROLES)) {
    const pw = bao.json<{ data: { password: string } }>(['read', `database/static-creds/${role}`]).data.password;
    writeFileSync(resolve(dir, `database__${role}`), pw, { mode: 0o600 });
    written.push(`database__${role}`);
  }
  return written;
}

async function stdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

async function main(): Promise<void> {
  const composeDir = COMPOSE_DIR;
  const envPath = ENV_PATH;
  const r = composeRunner(ROOT, composeArgs);
  const p = pathsOf(composeDir);
  const [cmd = 'help', target = '', ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const ops = () => new Bao(r, opsToken(r, p));
  // Step 4.3c part 1: sm-suite key commands (init-sm, the sm rotate / retire targets) refuse until part 2.
  assertSmSecretCommandAllowed(cmd, target);
  switch (cmd) {
    case 'rotate': {
      if (target.startsWith('db-')) {
        rotateDb(ops(), target.slice(3));
        console.log(`已轮换数据库静态角色 ${target.slice(3)} 的口令（已有连接不断开；新连接取新口令）`);
      } else if (target === 'model-token' || target === 'audit-checkpoint') {
        const v = rotateTransit(ops(), `guling-${target}` as 'guling-model-token');
        console.log(`guling-${target} 新版本 ${v}`);
        if (target === 'audit-checkpoint') {
          // The server and the archiver load the audit key set at start (spec 019 AC7): restart both.
          r.compose(['restart', 'server', 'archiver']);
        }
      } else if (target.startsWith('approle-')) {
        const svc = target.slice(8).replace(/-/g, '_') as (typeof SERVICES)[number];
        if (!(svc in APPROLES)) throw new BaoError(`unknown service ${target.slice(8)}`);
        const { revoked } = rotateAppRole(ops(), p, svc);
        console.log(`已签发新 secret_id、销毁旧 secret_id、吊销 ${revoked} 个已签发令牌；重建 ${COMPOSE_SERVICE[svc]}`);
        if (r.compose(['up', '-d', '--no-deps', '--force-recreate', '--wait', COMPOSE_SERVICE[svc]]) !== 0) throw new BaoError('recreating the service failed');
      } else if (target === 'tenant-kek') {
        // Spec 020 AC14: a new version of the tenant's KEK; new DEKs are wrapped with it, old ones still unwrap.
        const code = flag('--tenant') ?? '';
        const purpose = flag('--purpose') ?? 'columns';
        if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(code) || (purpose !== 'columns' && purpose !== 'handles')) throw new BaoError('用法：secrets:rotate tenant-kek --tenant <代码> [--purpose columns|handles]');
        const id = ownerSql(r, `select id from tenants where code = '${code}';\n`).trim();
        if (!/^[0-9a-f-]{36}$/.test(id)) throw new BaoError(`未找到租户：${code}`);
        const key = `guling-${purpose === 'columns' ? 'tenant' : 'handles'}-${id}`;
        ops().must(['write', '-f', `transit/keys/${key}/rotate`]);
        console.log(`${key} 已轮换；随后执行 pnpm crypto:rewrap --tenant ${code} 与 pnpm crypto:verify-keys --tenant ${code} --wait`);
      } else if (target === 'tenant-kek-sm' || target === 'instruction-hmac-sm') {
        // Spec 021: a new software key version, create-only; an existing v<N+1> aborts as tampering.
        const purpose = target === 'instruction-hmac-sm' ? 'instructions' : (flag('--purpose') ?? 'columns');
        if (purpose !== 'columns' && purpose !== 'handles' && purpose !== 'instructions') throw new BaoError('用法：secrets:rotate tenant-kek-sm --tenant <代码> [--purpose columns|handles] | instruction-hmac-sm --tenant <代码>');
        const v = rotateSoftKey(baoKv(ops()), purpose, tenantIdOf(r, flag('--tenant') ?? ''), (e) => console.error(JSON.stringify(e)));
        console.log(`${target}（${purpose}）新版本 ${v}；服务在 60 秒内使用新版本${purpose === 'instructions' ? '' : `；随后 pnpm crypto:rewrap --tenant ${flag('--tenant')}`}`);
      } else if (target === 'model-token-sm2' || target === 'checkpoint-sm2') {
        const v = rotateSm2(baoKv(ops()), target === 'model-token-sm2' ? 'model-token' : 'checkpoint');
        console.log(`${target} 新版本 ${v}（公钥已先写入校验方的集合）`);
        if (target === 'checkpoint-sm2') r.compose(['restart', 'server', 'archiver']);
      } else throw new BaoError('用法：secrets:rotate db-<角色> | model-token | audit-checkpoint | approle-<服务> | tenant-kek --tenant <代码> [--purpose …] | tenant-kek-sm | instruction-hmac-sm | model-token-sm2 | checkpoint-sm2');
      break;
    }
    case 'retire': {
      const below = Number(flag('--below'));
      if (target === 'tenant-kek') {
        const purpose = flag('--purpose');
        if (purpose !== 'columns' && purpose !== 'handles') throw new BaoError('用法：secrets:retire tenant-kek --tenant <代码> --purpose columns|handles --below <N>');
        const deps = { sql: (q: string) => ownerSql(r, q), bao: new Bao(r, rootToken(p)), paths: p, policyText: '', log: (l: string) => console.log(l) };
        retireTenantKek(deps, ops(), flag('--tenant') ?? '', purpose, below);
        console.log(`租户 KEK（${purpose}）低于 ${below} 的版本已退役（min_decryption_version = ${below}）；退役前须已做 OpenBao 快照`);
        break;
      }
      if (target === 'tenant-kek-sm') {
        // Spec 021: spec 020's precondition first (no DEK row wrapped or verified below N), then destroy the old versions.
        const purpose = flag('--purpose');
        const code = flag('--tenant') ?? '';
        if (purpose !== 'columns' && purpose !== 'handles') throw new BaoError('用法：secrets:retire tenant-kek-sm --tenant <代码> --purpose columns|handles --below <N>');
        const id = tenantIdOf(r, code);
        const blocking = Number(ownerSql(r, `select count(*) from tenant_data_keys where tenant_id = ${sqlLiteral(id)} and purpose = ${sqlLiteral(purpose)} and alg = 2 and (kek_version < ${below} or coalesce(verified_kek_version, 0) < ${below});\n`).trim());
        if (!Number.isInteger(below) || blocking > 0) throw new BaoError(`仍有 ${blocking} 个 DEK 行以低于 ${below} 的软件 KEK 版本包装或尚未核验：先 crypto:rewrap 并等待 crypto:verify-keys 完成`);
        const destroyed = retireSoftKek(baoKv(ops()), purpose, id, below);
        console.log(`软件 KEK（${purpose}）已退役并销毁版本 ${destroyed.join(', ')}；退役前须已做 OpenBao 快照`);
        break;
      }
      if (target === 'model-token-sm2') {
        const destroyed = retireModelTokenSm2(baoKv(ops()), runningModelKeys(r), below);
        console.log(`model-token-sm2 低于 ${below} 的私钥已销毁（版本 ${destroyed.join(', ')}），公钥已移出集合`);
        break;
      }
      if (target !== 'model-token' && target !== 'audit-checkpoint') throw new BaoError('用法：secrets:retire model-token|audit-checkpoint|tenant-kek|tenant-kek-sm|model-token-sm2 --below <N>');
      retire(ops(), `guling-${target}` as 'guling-model-token', below, target === 'model-token' ? runningModelKeyVersions(r) : []);
      console.log(`guling-${target} 低于 ${below} 的版本已退役`);
      break;
    }
    case 'model-key': {
      const code = flag('--tenant');
      const name = flag('--name');
      if (code === undefined || name === undefined || (target !== 'put' && target !== 'delete')) throw new BaoError('用法：secrets:model-key put|delete --tenant <租户代码> --name <名称>（put 从标准输入读入）');
      const path = modelKeyPath(tenantIdOf(r, code), name);
      if (target === 'put') putModelKey(ops(), path, await stdin());
      else deleteModelKey(ops(), path);
      console.log(`${target === 'put' ? '已写入' : '已删除（全部版本）'} kv/${path}（key_ref：openbao:kv/${path}）`);
      break;
    }
    case 'data-source': {
      // Spec 044 AC4: the operator writes data source credentials; the console and the API only ever see references.
      const code = flag('--tenant') ?? rest[0];
      if (code === undefined || (target !== 'put' && target !== 'list')) throw new BaoError('用法：secrets:data-source put <租户代码> <引用>（标准输入）| list <租户代码>');
      const tenantId = tenantIdOf(r, code);
      if (target === 'list') {
        for (const ref of listDataSourceRefs(ops(), tenantId)) console.log(ref);
        break;
      }
      const ref = rest[1] ?? flag('--ref') ?? '';
      const path = dataSourcePath(tenantId, ref);
      putDataSource(ops(), path, await stdin());
      console.log(`已写入 kv/${path}（凭据引用：${ref}）`);
      break;
    }
    case 'lake-source': {
      // Spec 027 AC3: the operator writes a lake source's role passwords; only connector-lake's AppRole reads them.
      const source = rest[0] ?? '';
      if (target !== 'put' && target !== 'show-version') throw new BaoError('用法：secrets:lake-source put <数据源>（标准输入 JSON：{"L1":…,"L2":…,"L3"?:…}）| show-version <数据源>');
      const path = lakeSourcePath(source);
      if (target === 'show-version') {
        const v = lakeSourceVersion(ops(), path);
        console.log(v === undefined ? `platform/${path} 不存在` : `platform/${path} 当前版本 ${v}`);
        break;
      }
      putLakeSource(ops(), path, await stdin());
      console.log(`已写入 platform/${path}；connector-lake 下次建立连接池时生效（重启连接器以立即生效）`);
      break;
    }
    case 'platform': {
      const field = rest[0];
      if (target === '' || field === undefined || !/^[a-z0-9/-]+$/.test(target) || !/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) throw new BaoError('用法：secrets:platform put <路径> <字段>（标准输入）[--destroy-old]');
      const bao = ops();
      const value = (await stdin()).replace(/\r?\n$/, '');
      if (value === '') throw new BaoError('empty value');
      const exists = bao.kvExists('platform', target);
      bao.must(['kv', exists ? 'patch' : 'put', '-mount=platform', target, `${field}=-`], value);
      if (rest.includes('--destroy-old')) {
        const meta = bao.json<{ data: { current_version: number } }>(['kv', 'metadata', 'get', '-mount=platform', target]).data.current_version;
        if (meta > 1) bao.must(['kv', 'destroy', `-mount=platform`, `-versions=${Array.from({ length: meta - 1 }, (_, i) => i + 1).join(',')}`, target]);
      }
      console.log(`已写入 platform/${target}#${field}；重启使用它的服务后确认，再以 --destroy-old 销毁旧版本`);
      break;
    }
    case 'peer-keys': {
      // Spec 022 T003: the model gateway's copy of its peers' service-token public keys (after a rotation).
      if (target !== 'model-gateway') throw new BaoError('用法：secrets:peer-keys model-gateway');
      const r2 = writeGatewayPeerKeys(baoKv(ops()));
      console.log(r2.changed ? `已更新 platform/${GATEWAY_PEER_KEYS_PATH}（字段：${r2.fields.join(', ')}）；网关 60 秒内重新读取` : '对端公钥未变化，未写入');
      break;
    }
    case 'init-sm': {
      // Spec 021: the sm suite's SM2 keys and public copies (idempotent; nothing existing is overwritten).
      const written = initSm(baoKv(ops()));
      console.log(written.length === 0 ? '国密密钥已就绪（未写入任何条目）' : `已写入 ${written.length} 个国密密钥条目：${written.join(', ')}`);
      break;
    }
    case 'tenant-keys': {
      // Spec 020: tenants created by the bootstrap CLI (owner SQL) after stack:up get their two KEKs here.
      console.log(`已确保 ${ensureTenantKeys(r, new Bao(r, rootToken(p)))} 个租户的列 KEK 与句柄 KEK`);
      break;
    }
    case 'snapshot': {
      const out = flag('--out') ?? target;
      if (out === '' || out === undefined) throw new BaoError('用法：secrets:snapshot --out <目录>');
      const s = snapshot(r, ops(), resolve(out));
      console.log(`快照 ${s.file}（${s.bytes} 字节）SHA-256 ${s.sha256}；按运维文档离线托管（与解封份额分开存放）`);
      break;
    }
    case 'restore-drill': {
      const { sha256 } = await restoreDrill(r, p, console.log);
      const env = ensureEnv(envPath);
      configureOpenBao(r, p, { env, policyDir: resolve(composeDir, 'openbao/policies'), log: console.log });
      r.compose(['up', '-d', '--wait']);
      console.log(`恢复演练完成（快照 ${sha256}）；接着运行 pnpm stack:smoke`);
      break;
    }
    case 'renew': {
      if (target === 'seaweedfs') {
        ensureSeaweedSecurity(new Bao(r, rootToken(p)), p, console.log, true);
        r.compose(['restart', 'seaweedfs']);
      } else if (target === 'openbao') {
        await openbaoUp(r, p, console.log);
      } else throw new BaoError('用法：secrets:renew seaweedfs|openbao');
      break;
    }
    case 'dev-secrets': {
      const files = devSecrets(ops(), p);
      console.log(`已写入 deploy/compose/.generated/dev-secrets/（0700）：${files.join(', ')}；宿主机开发以 NODE_ENV=development SECRETS_BACKEND=file GULING_ALLOW_FILE_SECRETS=1 SECRETS_DIR=<该目录> 使用`);
      break;
    }
    default:
      console.log('用法：pnpm secrets:<rotate|retire|model-key|platform|snapshot|restore-drill|renew> …；pnpm stack:dev-secrets');
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const code = (error as { code?: unknown }).code;
    console.error(`失败：${(error as Error).message}${typeof code === 'string' && code.startsWith('crypto.') ? `（${code}）` : ''}`);
    process.exit(1);
  });
}
