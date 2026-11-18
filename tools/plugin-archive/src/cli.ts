// Spec 041 design 7: `pnpm plugin-archive:pack <name@version> --registry <url> [--out <dir>]` (outside the domain),
// `pnpm market:import <archive> --expect-sha <sha> --entry <json> --reviewer <member id> --server <url> --token-file <path>`
// with `registry-import <records.json>` and `pnpm market:vulndb import <tar> --dest <dir> [--server … --token-file …]`.
// The token file holds the platform admin's session cookie value (never echoed). Synthetic data in tests only.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packFromRegistry } from './pack.ts';
import { importVulndb } from './vulndb.ts';

const argv = process.argv.slice(2);
// `pnpm market:import <archive> …` is the import command (the first word is then the archive path).
if (argv[0] !== undefined && !['pack', 'import', 'registry-import', 'vulndb'].includes(argv[0])) argv.unshift('import');
const [cmd, ...rest] = argv;
const flags = new Map<string, string>();
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!;
  if (a.startsWith('--')) flags.set(a.slice(2), rest[++i] ?? '');
  else args.push(a);
}
const need = (k: string) => flags.get(k) ?? (console.error(`missing --${k}`), process.exit(2));
const api = async (method: string, path: string, body: Buffer | object, type = 'application/json') => {
  const server = need('server').replace(/\/+$/, '');
  const token = readFileSync(need('token-file'), 'utf8').trim();
  const res = await fetch(`${server}${path}`, { method, headers: { cookie: `guling_session=${token}`, 'content-type': type }, body: Buffer.isBuffer(body) ? body : JSON.stringify(body), redirect: 'error' });
  const text = await res.text();
  if (res.status >= 300) {
    console.error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
    process.exit(1);
  }
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
};

if (cmd === 'pack') {
  const r = await packFromRegistry(args[0] ?? '', { registry: need('registry') });
  const out = resolve(flags.get('out') ?? '.');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${r.sha256}.garchive`), r.bytes);
  writeFileSync(join(out, `${r.sha256}.registry.json`), `${JSON.stringify({ registry: r.registry, records: r.records }, null, 2)}\n`);
  console.log(JSON.stringify({ sha256: r.sha256, bytes: r.bytes.length, packages: r.records.length }));
} else if (cmd === 'import') {
  const bytes = readFileSync(args[0] ?? '');
  const entry = flags.get('entry') ?? '';
  const q = new URLSearchParams({ expectSha256: need('expect-sha'), entry: entry.trim().startsWith('{') ? entry : readFileSync(entry, 'utf8'), reviewerId: need('reviewer') });
  console.log(JSON.stringify(await api('POST', `/api/platform/market/imports?${q}`, bytes, 'application/octet-stream')));
} else if (cmd === 'registry-import') {
  const file = JSON.parse(readFileSync(args[0] ?? '', 'utf8')) as { registry: string; records: unknown[] };
  console.log(JSON.stringify(await api('POST', '/api/platform/market/registry-records', { registry: file.registry, records: file.records })));
} else if (cmd === 'vulndb' && args[0] === 'import') {
  const r = await importVulndb(args[1] ?? '', need('dest'));
  console.log(JSON.stringify({ digest: r.digest, updatedAt: r.updatedAt.toISOString(), bytes: r.bytes }));
  if (flags.has('server')) console.log(JSON.stringify(await api('POST', '/api/platform/market/vulndb-imports', { digest: r.digest, updatedAt: r.updatedAt.toISOString() })));
} else {
  console.error('usage: pack <name@version> --registry <url> [--out dir] | import <archive> --expect-sha <sha> --entry <json|file> --reviewer <id> --server <url> --token-file <path> | registry-import <records.json> --server <url> --token-file <path> | vulndb import <tar> --dest <dir> [--server <url> --token-file <path>]');
  process.exit(2);
}
