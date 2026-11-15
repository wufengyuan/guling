#!/usr/bin/env node
// pnpm stack:<command> — wraps docker compose for the local deployment (ADR-0009).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureArchiveBucket, ensureArchiverRole } from './archive-setup.ts';
import { auditFingerprints, ensureEnv, writeGenerated } from './env.ts';
import { REALM_FILE } from './keycloak-realm.ts';
import { runChecks } from './smoke.ts';

const root = resolve(import.meta.dirname, '../../..');
const composeDir = resolve(root, 'deploy/compose');
const envPath = resolve(composeDir, '.env');

function composeArgs(args: string[]): string[] {
  return ['compose', '-f', resolve(composeDir, 'docker-compose.yml'), '--env-file', envPath, ...args];
}

function compose(args: string[]): number {
  const result = spawnSync('docker', composeArgs(args), {
    stdio: 'inherit',
    cwd: root,
  });
  return result.status ?? 1;
}

const [command = 'help', ...rest] = process.argv.slice(2);
const env = ensureEnv(envPath);
// The DSH runtime version always follows the support matrix's production version (ADR-0004).
const matrix = JSON.parse(readFileSync(resolve(root, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string };
process.env.DSH_VERSION = matrix.production;
writeGenerated(composeDir, env);
// Spec 016: a changed demo realm recreates keycloak (label guling.realm-hash), whose fresh database imports it again.
process.env.KEYCLOAK_REALM_HASH = createHash('sha256').update(readFileSync(resolve(composeDir, '.generated/keycloak', REALM_FILE))).digest('hex').slice(0, 16);
// The sso profile (Keycloak) is enabled with COMPOSE_PROFILES=sso pnpm stack:up: compose reads COMPOSE_PROFILES from
// this process's environment, inherited by every compose call below.

switch (command) {
  case 'up': {
    // Spec 018: everything but the archiver first; then guling_archiver's password (once) and the object-lock bucket;
    // then the archiver. A partial `up <services>` (infrastructure-only mode) skips the archive steps.
    const partial = rest.some((a) => !a.startsWith('-'));
    let code = compose(['up', '-d', '--build', '--wait', '--remove-orphans', ...(partial ? [] : ['--scale', 'archiver=0']), ...rest]);
    if (code === 0 && !partial) {
      const secretsDir = resolve(composeDir, '.generated/secrets');
      try {
        await ensureArchiverRole(env, secretsDir);
        await ensureArchiveBucket(env);
      } catch (error) {
        console.error(`归档准备失败：${(error as Error).message}`);
        process.exit(1);
      }
      code = compose(['up', '-d', '--wait', 'archiver']);
      console.log(`审计签名公钥指纹（登记到合规登记，取证包校验以此为准）：${auditFingerprints(secretsDir).join(', ')}`);
    }
    // Bind-mounted edge config changes do not recreate the container: reload nginx explicitly — only when edge runs
    // (infrastructure-only mode starts a subset of services, spec 015).
    const edgeRunning = spawnSync('docker', composeArgs(['ps', '--status', 'running', '-q', 'edge']), { cwd: root, encoding: 'utf8' }).stdout?.trim();
    if (code === 0 && edgeRunning) compose(['exec', '-T', 'edge', 'nginx', '-s', 'reload']);
    process.exit(code);
    break;
  }
  // Every profile (spec 016): without it, down leaves a running keycloak behind and cannot remove the sso network
  // (verified on Compose v2.31). A later up without COMPOSE_PROFILES=sso, by contrast, leaves keycloak running
  // (--remove-orphans only removes services no longer in the file).
  case 'down':
    process.exit(compose(['--profile', '*', 'down', ...rest]));
    break;
  case 'reset':
    process.exit(compose(['--profile', '*', 'down', '-v', '--remove-orphans', ...rest]));
    break;
  case 'logs':
    process.exit(compose(['logs', '-f', '--tail=100', ...rest]));
    break;
  case 'ps':
    process.exit(compose(['--profile', '*', 'ps', ...rest]));
    break;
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
    const skipped = results.filter((r) => r.skipped === true).length;
    const tail = skipped > 0 ? `（跳过 ${skipped} 项）` : '';
    console.log(failed === 0 ? `冒烟通过：${results.length - skipped} 项${tail}` : `冒烟失败：${failed}/${results.length} 项${tail}`);
    process.exit(failed === 0 ? 0 : 1);
    break;
  }
  default:
    console.log('用法：pnpm stack:<up|down|reset|logs|ps|smoke>');
}
