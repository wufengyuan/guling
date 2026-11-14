#!/usr/bin/env node
// pnpm stack:<command> — wraps docker compose for the local deployment (ADR-0009).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureEnv, writeGenerated } from './env.ts';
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

switch (command) {
  case 'up': {
    const code = compose(['up', '-d', '--build', '--wait', '--remove-orphans', ...rest]);
    // Bind-mounted edge config changes do not recreate the container: reload nginx explicitly — only when edge runs
    // (infrastructure-only mode starts a subset of services, spec 015).
    const edgeRunning = spawnSync('docker', composeArgs(['ps', '--status', 'running', '-q', 'edge']), { cwd: root, encoding: 'utf8' }).stdout?.trim();
    if (code === 0 && edgeRunning) compose(['exec', '-T', 'edge', 'nginx', '-s', 'reload']);
    process.exit(code);
    break;
  }
  case 'down':
    process.exit(compose(['down', ...rest]));
    break;
  case 'reset':
    process.exit(compose(['down', '-v', '--remove-orphans', ...rest]));
    break;
  case 'logs':
    process.exit(compose(['logs', '-f', '--tail=100', ...rest]));
    break;
  case 'ps':
    process.exit(compose(['ps', ...rest]));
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
