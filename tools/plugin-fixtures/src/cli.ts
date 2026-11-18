#!/usr/bin/env node
// pnpm plugin-fixtures:build [--check | --write] (spec 040 design 10). `--check` (default): rebuild in memory, fail on any
// difference from the committed manifest, (re)write the per-profile artifacts. `--write`: also run the reference
// preparation for every supported kernel version in a throwaway runtime-image container and rewrite the manifest.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { supportMatrix } from '@guling/kernel-dsh';
import { buildAll, compare, MANIFEST_PATH, readManifest, REPO, writeArtifacts, type FixtureManifest } from './build.ts';

const write = process.argv.includes('--write');
const built = buildAll();
let manifest: FixtureManifest;
try {
  manifest = readManifest();
} catch {
  manifest = { format: 1, fixtures: {} };
}

if (write) {
  const tmp = join(REPO, '.tmp/plugin-fixtures/archives');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  for (const b of built) writeFileSync(join(tmp, `${b.sha256}.archive`), b.bytes);
  const next: FixtureManifest = { format: 1, fixtures: {} };
  for (const b of built) next.fixtures[b.fixture] = { ...b.entry, referenceRows: { ...(manifest.fixtures[b.fixture]?.sha256 === b.sha256 ? manifest.fixtures[b.fixture]!.referenceRows : {}) } };
  for (const { version } of supportMatrix().versions) {
    const image = process.env[`PLUGIN_FIXTURES_IMAGE_${version.replace(/[.-]/g, '_')}`] ?? `guling-dsh-runtime-personal:${version}-dev`;
    if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) {
      process.stderr.write(`plugin-fixtures: image ${image} not found; reference rows for ${version} kept as they were\n`);
      continue;
    }
    const pnpm = process.env.PLUGIN_FIXTURES_PNPM;
    const args = ['run', '--rm', '--network', 'none', '--user', '65534:65534', '--read-only', '--tmpfs', '/tmp:size=512m,exec', '-v', `${REPO}:/w:ro`, '-v', `${tmp}:/a:ro`,
      ...(pnpm ? ['-v', `${pnpm}:/pnpm/pnpm:ro`] : ['-e', 'PATH=/opt/sbxroot/usr/local/bin:/usr/local/bin:/usr/bin:/bin']),
      '--entrypoint', 'node', image, '/w/tools/plugin-fixtures/src/reference-prep.ts', '/a', version];
    const out = JSON.parse(execFileSync('docker', args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }).toString()) as Record<string, Record<string, unknown>>;
    for (const b of built) {
      const rows = out[`${b.root.name}@${b.root.version}`];
      if (rows !== undefined) next.fixtures[b.fixture]!.referenceRows[version] = rows as never;
    }
    process.stdout.write(`plugin-fixtures: reference rows for ${version} from ${image}\n`);
  }
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(next, null, 2)}\n`);
  manifest = next;
}

const problems = compare(built, manifest);
if (problems.length > 0) {
  for (const p of problems) process.stderr.write(`plugin-fixtures: ${p}\n`);
  process.exit(1);
}
writeArtifacts(built, manifest);
process.stdout.write(`plugin-fixtures: ${built.length} fixtures match the manifest; artifacts written\n`);
