#!/usr/bin/env node
// pnpm stack:<command> — wraps docker compose for the local deployment (ADR-0009).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureArchiveBucket } from './archive-setup.ts';
import { auditFingerprints, ensureEnv, restrictGenerated, setEnvValue, writeGenerated } from './env.ts';
import { configureLake } from './lake-stack.ts';
import { alwaysDenyFromCompose, configureDataRunner, dataDnsServersFor, demoTenantId, DEV_DATA_RUNNERS, ensureDataTls, testRecorderFor } from './data-stack.ts';
import { bootstrapDemo2, seedDemo } from './demo-seed.ts';
import { composeRunner } from './runner.ts';
import { Bao, configureOpenBao, openbaoUp, ownerSql, pathsOf, rootToken } from './openbao.ts';
import { baoKv, initSm } from './sm-secrets.ts';
import { REALM_FILE } from './keycloak-realm.ts';
import { runChecks } from './smoke.ts';
import { cleanDemoTenant } from './smoke-cleanup.ts';
import { ensurePluginRunnerKeys, keyDirOf, KeyDirError } from './plugin-runner-keys.ts';
import { ensurePersonalTls, personalComposeEnv, personalHostsFor, writeValkeyAcl } from './personal-tls.ts';
import { capacityWarning, cleanupSlices, waitRunnerSelfChecks } from './plugin-stack.ts';
import { PendingBackfill, upgradePlaintextVolume } from './upgrade.ts';
import { ensurePluginFixtures, setPkgsrcPassword } from './plugin-fixtures.ts';
import { ensureMarketVulndb } from './market-checks.ts';
import { initCryptoSuite, policySetFor } from './crypto-suite.ts';
import { suiteFromEnv } from '@guling/crypto';

import { COMPOSE_DIR as composeDir, composeArgs, ENV_PATH as envPath, ROOT as root } from './compose.ts';

function compose(args: string[]): number {
  const result = spawnSync('docker', composeArgs(args), {
    stdio: 'inherit',
    cwd: root,
  });
  return result.status ?? 1;
}

/** The platform record's suite of an existing volume (undefined before migration 0032 or before initialisation). */
function recordedSuite(r: ReturnType<typeof composeRunner>): 'intl' | 'sm' | undefined {
  // A subquery on a missing table fails at parse time: check the table first.
  if (ownerSql(r, "select to_regclass('public.platform_crypto_suite') is not null;\n").trim() !== 't') return undefined;
  const v = ownerSql(r, 'select suite from platform_crypto_suite;\n').trim();
  return v === 'intl' || v === 'sm' ? v : undefined;
}

const [command = 'help', ...rest] = process.argv.slice(2);
const env = ensureEnv(envPath);
// The DSH runtime version always follows the support matrix's production version (ADR-0004).
const matrix = JSON.parse(readFileSync(resolve(root, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string };
process.env.DSH_VERSION = matrix.production;
writeGenerated(composeDir, env);
// Spec 038 T010: per-runner control keys and per-supervisor keys (0700 directory, 0444 files); wrong permissions stop here.
try {
  ensurePluginRunnerKeys(composeDir);
} catch (error) {
  if (error instanceof KeyDirError) {
    console.error(`插件运行容器密钥目录不符合要求：${error.message}`);
    process.exit(1);
  }
  throw error;
}
// Spec 039: development CA, host certificates, the Valkey ACL and the personal host manifest; the host list follows the
// compose profiles (the `isolation` profile adds the red-team host prt, N3) and reaches compose through this environment.
const personalHosts = personalHostsFor(process.env.COMPOSE_PROFILES ?? '');
ensurePersonalTls(composeDir, personalHosts);
writeValkeyAcl(composeDir, env);
// Spec 044: DATA_ALWAYS_DENY lists every compose network except dsnet-* (security M6); the data TLS material exists before
// any compose call (compose validates secret files); the runner's certificate is re-issued once the demo tenant is known.
const alwaysDeny = alwaysDenyFromCompose(readFileSync(resolve(composeDir, 'docker-compose.yml'), 'utf8')).join(',');
setEnvValue(envPath, 'DATA_ALWAYS_DENY', alwaysDeny);
process.env.DATA_ALWAYS_DENY = alwaysDeny;
// Spec 044 AC17: in the isolation profile the runner resolves through the controllable DNS ds-dns (red-team rebinding);
// otherwise the container resolver. Set per compose call from COMPOSE_PROFILES (never persisted in the env file).
process.env.DATA_DNS_SERVERS = dataDnsServersFor(process.env.COMPOSE_PROFILES ?? '');
// Spec 023 AC18 (security review M3): the leak run's recorders (data plane → relay responses, model gateway inbound) only in
// the isolation profile; per compose call, never persisted (the services refuse any other setting outside compose-dev).
process.env.GULING_TEST_RECORDER = testRecorderFor(process.env.COMPOSE_PROFILES ?? '');
ensureDataTls(composeDir, Object.fromEntries(DEV_DATA_RUNNERS.flatMap((r) => (env[r.envKey] === undefined ? [] : [[r.envKey, env[r.envKey]!]]))));
for (const r of DEV_DATA_RUNNERS) if (env[r.envKey] !== undefined) process.env[r.envKey] ??= env[r.envKey];
Object.assign(process.env, personalComposeEnv(personalHosts, matrix.production));
// Spec 040 T016: the fixture archives must match the committed manifest; the assignments file exists (empty by default).
if (command === 'up') ensurePluginFixtures(root, composeDir);
// Spec 016: a changed demo realm recreates keycloak (label guling.realm-hash), whose fresh database imports it again.
process.env.KEYCLOAK_REALM_HASH = createHash('sha256').update(readFileSync(resolve(composeDir, '.generated/keycloak', REALM_FILE))).digest('hex').slice(0, 16);
// The sso profile (Keycloak) is enabled with COMPOSE_PROFILES=sso pnpm stack:up: compose reads COMPOSE_PROFILES from
// this process's environment, inherited by every compose call below.

switch (command) {
  case 'up': {
    const noBuild = rest.includes('--no-build');
    rest.splice(0, rest.length, ...rest.filter((a) => a !== '--no-build'));
    // A partial `up <services>` (infrastructure-only mode, spec 015) starts just those services; the OpenBao bootstrap
    // and the archive steps belong to the full start.
    const partial = rest.some((a) => !a.startsWith('-'));
    if (partial) {
      process.exit(compose(['up', '-d', '--build', '--wait', ...rest]));
    }
    // Spec 021 / step 4.3c part 1: GULING_CRYPTO=sm refuses before anything is built or changed (crypto.sm-not-enabled).
    let suite: 'intl' | 'sm';
    try {
      suite = suiteFromEnv(process.env).id;
    } catch (error) {
      console.error(`启动失败：${(error as Error).message}（${(error as { code?: string }).code ?? 'crypto-suite-unknown'}）`);
      process.exit(1);
    }
    // Spec 019 design "启动顺序": every step stops the start on failure; application services start last.
    const runner = composeRunner(root, composeArgs);
    const paths = pathsOf(composeDir);
    try {
      // Image builds download pnpm from the registry; a flaky network fails one of the parallel builds now and then:
      // retry (cached layers make it cheap) before giving up.
      // One image at a time, with retries: the build fetches pnpm from the registry, which fails intermittently on some networks.
      // `--no-build`: reuse the existing images (offline, or when only configuration changed).
      for (const svc of noBuild ? [] : ['migrate', 'data-plane', 'model-gateway', 'connector-synthetic', 'sim-model', 'runtime-dsh', 'edge', 'plugin-runner-t1', 'package-source', ...personalHosts.map((h) => h.id)]) {
        let built = false;
        for (let i = 0; i < 8 && !built; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, 15_000));
          built = compose(['build', svc]) === 0;
        }
        if (!built) throw new Error(`镜像构建失败：${svc}`);
      }
      // Spec 038: Docker's memory must hold the runtime hosts and the plugin runners (warning only; R93).
      const capacity = capacityWarning();
      if (capacity !== undefined) console.warn(capacity);
      if (compose(['up', '-d', '--wait', 'postgres']) !== 0) throw new Error('postgres 未就绪');
      await openbaoUp(runner, paths);
      // Spec 020 AC9: up to 0019 first; an existing volume with plaintext goes through the backfill before 0020.
      if (compose(['run', '--rm', '--no-deps', '-e', 'GULING_MIGRATE_TO=0019', 'migrate']) !== 0) throw new Error('迁移失败（至 0019）');
      // Spec 021: the policy set follows the platform record of an existing volume (a switched volume keeps the sm set);
      // a new volume follows GULING_CRYPTO. The sm set only once the sm suite is enabled (part 2): a volume recording sm
      // refuses the start until then. The sm suite also needs its SM2 keys (secrets:init-sm) before any service.
      const { seaweedRenewed } = configureOpenBao(runner, paths, { env, policyDir: resolve(composeDir, policySetFor(recordedSuite(runner), suite)) });
      if (suite === 'sm') {
        const written = initSm(baoKv(new Bao(runner, rootToken(paths))));
        if (written.length > 0) console.log(`国密密钥已写入 OpenBao：${written.length} 个条目（secrets:init-sm）`);
        // The connectors verify SM2SM3 tokens with the data plane's SM2 public key (public; mounted as a compose secret).
        const pub = baoKv(new Bao(runner, rootToken(paths))).get('server/peer-keys')?.dataPlaneSm2PublicKeyPem;
        if (pub === undefined) throw new Error('数据平面 SM2 公钥缺失（secrets:init-sm 未完成）');
        writeFileSync(resolve(composeDir, '.generated/secrets/data_plane_sm2_public_key'), pub, { mode: 0o600 });
        // Local development stack only: the software KEK gate is accepted explicitly here (production: the operator's choice).
        process.env.GULING_ALLOW_SOFT_SM_KEK ??= '1';
        process.env.GULING_ACCEPT_SOFT_SM_KEK_RISK ??= '1';
        console.log('本地开发栈：国密模式以软件 KEK 运行（GULING_ALLOW_SOFT_SM_KEK=1、GULING_ACCEPT_SOFT_SM_KEK_RISK=1；风险 R30）');
      }
      upgradePlaintextVolume(runner, paths, compose);
      if (compose(['run', '--rm', '--no-deps', 'migrate']) !== 0) throw new Error('迁移失败');
      // Spec 021 AC1: the platform crypto record before the first tenant (a new volume); an existing one must agree.
      initCryptoSuite(runner, suite);
      // Spec 040 design 5.1: guling_pkgsrc (migration 0024) gets its password from a client-computed SCRAM verifier.
      setPkgsrcPassword(runner, env);
      // Spec 044: the data runner is statically pinned to the demo tenant (its certificate, AppRole policy and DATA_RUNNERS).
      // Prototype P0-2: the second demo tenant (pure tenant administrator) is bootstrapped here and gets its own runner t2.
      bootstrapDemo2(runner, paths, env, compose);
      const pinned: Record<string, string> = {};
      for (const r of DEV_DATA_RUNNERS) {
        const tenantId = demoTenantId(runner, env, r.tenantCodeKey);
        setEnvValue(envPath, r.envKey, tenantId);
        process.env[r.envKey] = tenantId;
        pinned[r.envKey] = tenantId;
      }
      ensureDataTls(composeDir, pinned);
      for (const r of DEV_DATA_RUNNERS) configureDataRunner(runner, paths, rootToken(paths), pinned[r.envKey]!, env, console.log, r);
      // Spec 027: connector-lake's AppRole (connsecrets) and the synthetic lake's role passwords in OpenBao.
      configureLake(runner, paths, rootToken(paths), env);
      let code = compose(['up', '-d', '--wait', '--remove-orphans', '--scale', 'archiver=0', ...rest]);
      if (code !== 0) throw new Error('服务启动失败');
      // Spec 041: the offline vulnerability database into the intake host's read-only volume (only when it changed).
      ensureMarketVulndb(root);
      // New certificates / JWT keys (spec 019 AC12): restart, then wait until healthy again.
      if (seaweedRenewed && (compose(['restart', 'seaweedfs']) !== 0 || compose(['up', '-d', '--wait', 'seaweedfs']) !== 0)) throw new Error('seaweedfs 重启失败');
      await ensureArchiveBucket(env);
      code = compose(['up', '-d', '--wait', 'archiver']);
      if (code !== 0) throw new Error('archiver 启动失败');
      const bao = new Bao(runner, rootToken(paths));
      const bundle = bao.must(['read', '-format=json', 'transit/keys/guling-audit-checkpoint']).stdout;
      const pems = Object.values((JSON.parse(bundle) as { data: { keys: Record<string, { public_key: string }> } }).data.keys).map((k) => `-----BEGIN PUBLIC KEY-----\n${Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.public_key, 'base64')]).toString('base64')}\n-----END PUBLIC KEY-----\n`);
      const legacy = bao.kvGet('platform', 'archiver/legacy-audit-keys').publicKeysPem ?? 'none';
      // Public: the bundle `pnpm audit:verify --deep` and the forensics tool check against (Transit versions + legacy).
      writeFileSync(resolve(composeDir, '.generated/audit-public-keys.pem'), pems.join('') + (legacy === 'none' ? '' : `${legacy.trim()}\n`), { mode: 0o600 });
      console.log(`审计签名公钥指纹（Transit guling-audit-checkpoint 各版本${legacy === 'none' ? '' : ' + 历史文件密钥'}；登记到合规登记）：${auditFingerprints(pems.join('') + (legacy === 'none' ? '' : legacy)).join(', ')}`);
      restrictGenerated(resolve(composeDir, '.generated'));
      // Spec 038 T010: the runners' runsc self-check (per-sandbox cgroup included); plugins stay disabled when it fails.
      for (const line of await waitRunnerSelfChecks(keyDirOf(composeDir))) console.log(line);
      // Prototype P0-2: the second demo tenant's allowlist (never fatal).
      await seedDemo(env).catch((error: unknown) => console.warn(`演示数据未全部就绪（不影响栈）：${(error as Error).message}`));
      if (existsSync(resolve(composeDir, '.generated/secrets/audit_signing_key'))) console.log('提示：.generated/secrets/audit_signing_key 是规格 018 的文件签名私钥，已不再使用；按运维文档"旧审计签名私钥的销毁"处理（本命令不自动删除）。');
    } catch (error) {
      console.error(`启动失败：${(error as Error).message}`);
      process.exit(error instanceof PendingBackfill ? 3 : 1);
    }
    // Bind-mounted edge config changes do not recreate the container: reload nginx explicitly.
    const edgeRunning = spawnSync('docker', composeArgs(['ps', '--status', 'running', '-q', 'edge']), { cwd: root, encoding: 'utf8' }).stdout?.trim();
    if (edgeRunning) compose(['exec', '-T', 'edge', 'nginx', '-s', 'reload']);
    process.exit(0);
    break;
  }
  // Every profile (spec 016): without it, down leaves a running keycloak behind and cannot remove the sso network
  // (verified on Compose v2.31). A later up without COMPOSE_PROFILES=sso, by contrast, leaves keycloak running
  // (--remove-orphans only removes services no longer in the file).
  case 'down':
    process.exit(compose(['--profile', '*', 'down', ...rest]));
    break;
  case 'reset': {
    const code = compose(['--profile', '*', 'down', '-v', '--remove-orphans', ...rest]);
    // Spec 038 T010: the per-container cgroup slices outlive the stack (in the Docker Desktop VM): remove this
    // project's empty ones only (rmdir; never another prefix).
    for (const line of cleanupSlices()) console.log(line);
    process.exit(code);
    break;
  }
  case 'logs':
    process.exit(compose(['logs', '-f', '--tail=100', ...rest]));
    break;
  case 'ps':
    process.exit(compose(['--profile', '*', 'ps', ...rest]));
    break;
  // Prototype P0-2: re-run the demo seed on a running stack (second tenant's allowlist).
  case 'demo': {
    try {
      await seedDemo(env);
      process.exit(0);
    } catch (error) {
      console.error(`演示数据失败：${(error as Error).message}`);
      process.exit(1);
    }
    break;
  }
  case 'smoke': {
    const results = await runChecks(env, {
      exec(service, args) {
        const r = spawnSync('docker', composeArgs(['exec', '-T', service, ...args]), { encoding: 'utf8' });
        return { code: r.status ?? 1, stdout: r.stdout ?? '' };
      },
    });
    for (const r of results) console.log(`${r.skipped === true ? '–' : r.ok ? '✔' : '✘'} ${r.name}  (${r.skipped === true ? `跳过：${r.detail}` : r.detail})`);
    // Skipped is neither a pass nor a failure: the exit code follows the failures only (spec 015).
    const failed = results.filter((r) => !r.ok && r.skipped !== true).length;
    // Prototype period: the demo tenant keeps no smoke spaces or members (spaces and members disabled, not deleted).
    try {
      const n = await cleanDemoTenant(env);
      console.log(`冒烟清理：停用空间 ${n.spaces} 个、成员 ${n.members} 个，卸载数据插件 ${n.installs} 个`);
    } catch (error) {
      console.log(`冒烟清理未完成：${(error as Error).message}`);
    }
    const skipped = results.filter((r) => r.skipped === true).length;
    const tail = skipped > 0 ? `（跳过 ${skipped} 项）` : '';
    console.log(failed === 0 ? `冒烟通过：${results.length - skipped} 项${tail}` : `冒烟失败：${failed}/${results.length} 项${tail}`);
    process.exit(failed === 0 ? 0 : 1);
    break;
  }
  // Spec 038 T012: fault injection (minutes; restarts containers). `--runs N` repeats it (E2: consistent conclusions).
  case 'fault': {
    const i = rest.indexOf('--runs');
    const runs = i === -1 ? 1 : Number(rest[i + 1] ?? '1');
    const { runFault } = await import('./fault.ts');
    process.exit(await runFault(env, Number.isInteger(runs) && runs > 0 ? runs : 1));
    break;
  }
  default:
    console.log('用法：pnpm stack:<up|down|reset|logs|ps|smoke|fault>');
}
