// Spec 040 T016: the plugin fixtures of the development stack. Before `up`: `pnpm plugin-fixtures:build --check` (the
// archives must equal the committed manifest; artifacts are (re)written per profile) and the assignments file the server
// and the data plane read (empty: tests write their own assignments; FixturePluginSet re-reads on change). After the
// migrations: the package source's database role password, from a client-computed SCRAM verifier.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scramVerifier } from '@guling/db';
import { ownerSql, type Runner } from './openbao.ts';

export function assignmentsPathOf(composeDir: string): string {
  return join(composeDir, '.generated', 'plugin-fixtures', 'assignments.json');
}

export function ensurePluginFixtures(root: string, composeDir: string): void {
  const r = spawnSync(process.execPath, [join(root, 'tools/plugin-fixtures/src/cli.ts'), '--check'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('插件夹具与清单不一致（pnpm plugin-fixtures:build --check）');
    process.exit(1);
  }
  const path = assignmentsPathOf(composeDir);
  mkdirSync(join(composeDir, '.generated', 'plugin-fixtures'), { recursive: true });
  if (!existsSync(path)) writeFileSync(path, '[]\n', { mode: 0o644 });
  chmodSync(path, 0o644);
}

export function setPkgsrcPassword(r: Runner, env: Record<string, string>): void {
  const password = env.PG_PKGSRC_PASSWORD;
  if (password === undefined) throw new Error('PG_PKGSRC_PASSWORD missing');
  // The statement carries the verifier, never the password (same form as guling_bao, spec 019).
  ownerSql(r, `alter role guling_pkgsrc login password '${scramVerifier(password)}';\n`);
}
