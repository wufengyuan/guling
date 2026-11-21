#!/usr/bin/env node
// pnpm kernel:base-rows <version> [--bin <dsh bin>] [--out <file>] — the base-rows generator (spec 040, kernel review M2).
// Runs the dialect's own verify command (`profilePreparation.verifyArgs`) with the dialect's patch layers for each
// composition policy on an empty profile, parses the output with the dialect's parser and writes the constant the
// dialect pins (`packages/kernel-dsh/src/dialects/base-rows-<dialect>.ts`). Contract tests assert equality afterwards.
// Spec 050: the same dumps also give each base row's package and shape (row-level keys, config digest) and the union of
// row-level keys; the kernel's install-tree package names come from the runtime lockfile (runtime/dsh-<version>/, never
// a DSH_HOME). The `BASE_ROWS_*` part is unchanged.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compilePatches, dialectFor, parseRowShapes } from '@guling/kernel-dsh';
import { localCreatorSkillsDir, localDshBin } from '@guling/kernel-dsh/testing';
import { KernelProfile, type CompositionPolicy } from '@guling/kernel-port';

const args = process.argv.slice(2);
const version = args.find((a) => !a.startsWith('--'));
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const dialect = version === undefined ? undefined : dialectFor(version);
if (version === undefined || dialect === undefined) {
  console.error('用法：pnpm kernel:base-rows <DSH 版本> [--bin <dsh bin>] [--out <文件>]');
  process.exit(2);
}
const bin = opt('--bin') ?? localDshBin();
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
// Spec 043: `authoring` only for a dialect with an authoring section (capability authoringComposition).
const POLICIES: CompositionPolicy[] = ['baseline', 'personal', 'personal-no-local-tools', ...(dialect.authoring !== undefined ? (['authoring'] as const) : [])];
const tuples: Record<string, string> = {};
const packages: Record<string, string> = {};
const shapes: Record<string, Record<string, { keys: string[]; configSha256: string; otherSha256: string }>> = {};
const rowKeys = new Set<string>();
const fail = (why: string): never => {
  console.error(`kernel:base-rows: ${why}`);
  process.exit(1);
};
for (const policy of POLICIES) {
  const root = mkdtempSync(join(tmpdir(), 'guling-baserows-'));
  const files = compilePatches(dialect, profile, { policy, memberDisabledRows: [] }, { creatorSkillsDir: localCreatorSkillsDir(bin) });
  mkdirSync(join(root, 'patches'), { recursive: true });
  mkdirSync(join(root, 'launch'));
  for (const f of files) writeFileSync(join(root, f.name), f.content);
  const dump = execFileSync(process.execPath, [bin, ...dialect.profilePreparation.verifyArgs(files.map((f) => join(root, f.name)))], {
    cwd: join(root, 'launch'),
    env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
  }).toString();
  rmSync(root, { recursive: true, force: true });
  const layerOwned = dialect.profilePreparation.layerOwnedConfigRows[policy as 'baseline'] ?? [];
  shapes[policy] = {};
  for (const r of parseRowShapes(dump)) {
    if (r.pkg === null) fail(`base row ${r.id} (${policy}) has no literal package name`);
    if (Object.hasOwn(packages, r.id) && packages[r.id] !== r.pkg) fail(`base row ${r.id} loads different packages across policies`);
    packages[r.id] = r.pkg!;
    for (const k of r.keys) rowKeys.add(k);
    shapes[policy]![r.id] = { keys: r.keys.filter((k) => k !== 'disabled'), configSha256: layerOwned.includes(r.id) ? 'layer-owned' : r.configSha256, otherSha256: r.otherSha256 };
  }
  tuples[policy] = dialect.profilePreparation.parseRowList(dump).map((r) => `  ${JSON.stringify([r.id, r.bundle, r.enabled, ...(r.condition !== undefined ? [r.condition] : [])])},`).join('\n');
}
const suffix = dialect.id.replace(/^dsh-/, 'V').replace(/-rc\./, '_RC').replace(/[.-]/g, '_').toUpperCase();
const name = `BASE_ROWS_${suffix}`;
// Install-tree package names: the `packages:` / `snapshots:` keys of the runtime lockfile (`name@version[(peers)]`).
const lockText = readFileSync(resolve(import.meta.dirname, `../../../runtime/dsh-${version}/pnpm-lock.yaml`), 'utf8');
const tree = new Set<string>();
let section = '';
for (const line of lockText.split('\n')) {
  if (/^\S/.test(line)) section = line.replace(/:.*$/, '');
  const m = /^ {2}'?((?:@[^@/'\s]+\/)?[^@/'\s]+)@[^\s']+'?:\s*(?:\{\})?$/.exec(line);
  if (m && (section === 'packages' || section === 'snapshots')) tree.add(m[1]!);
}
if (tree.size < 10) fail('runtime lockfile lists no packages');
const sortedKeys = (o: Record<string, unknown>) => Object.keys(o).toSorted();
const shapeLines = (policy: string) => sortedKeys(shapes[policy]!).map((id) => `    ${JSON.stringify(id)}: ${JSON.stringify(shapes[policy]![id])},`).join('\n');
const text = `// Generated by \`pnpm kernel:base-rows ${version}\` (tools/kernel-upgrade-check/src/base-rows.ts): the dialect's verify command on an
// empty profile with the provider and composition layers, per policy. Do not edit; regenerate when the dialect or DSH changes.
// Tuples: [row id, owning bundle, enabled, opaque disabled-expression?].
import type { KernelRow } from '@guling/kernel-port';
import type { BaseRowShape } from '../dump-config.ts';
import type { PolicyRecord } from './types.ts';

type Tuple = readonly [string, string, boolean, string?];
const rows = (t: readonly Tuple[]): KernelRow[] => t.map(([id, bundle, enabled, condition]) => ({ id, bundle, enabled, ...(condition !== undefined ? { condition } : {}) }));

const BASELINE: readonly Tuple[] = [
${tuples.baseline}
];
const PERSONAL: readonly Tuple[] = [
${tuples.personal}
];
const PERSONAL_NO_LOCAL_TOOLS: readonly Tuple[] = [
${tuples['personal-no-local-tools']}
];
${tuples.authoring === undefined ? '' : `const AUTHORING: readonly Tuple[] = [\n${tuples.authoring}\n];\n`}
export const ${name}: PolicyRecord<readonly KernelRow[]> = {
  baseline: rows(BASELINE),
  personal: rows(PERSONAL),
  'personal-no-local-tools': rows(PERSONAL_NO_LOCAL_TOOLS),${tuples.authoring === undefined ? '' : '\n  authoring: rows(AUTHORING),'}
};

// Spec 050 (generated from the same dumps): base row id → loaded package; base row shapes per policy (row-level keys
// without \`disabled\`, config digest — \`layer-owned\` where Guling's last layer replaces the config — and the digest of
// the other row-level values, never exempted); row-level keys of the
// base composition; the install tree's package names (runtime/dsh-${version}/pnpm-lock.yaml).
export const BASE_ROW_PACKAGES_${suffix}: Readonly<Record<string, string>> = {
${sortedKeys(packages).map((id) => `  ${JSON.stringify(id)}: ${JSON.stringify(packages[id])},`).join('\n')}
};

export const BASE_ROW_SHAPES_${suffix}: PolicyRecord<Readonly<Record<string, BaseRowShape>>> = {
${POLICIES.map((p) => `  ${JSON.stringify(p)}: {\n${shapeLines(p)}\n  },`).join('\n')}
};

export const ROW_KEYS_${suffix}: readonly string[] = ${JSON.stringify([...rowKeys].toSorted())};

export const KERNEL_TREE_PACKAGES_${suffix}: readonly string[] = [
${[...tree].toSorted().map((n) => `  ${JSON.stringify(n)},`).join('\n')}
];
`;
const out = opt('--out');
if (out !== undefined) writeFileSync(resolve(out), text);
else process.stdout.write(text);
