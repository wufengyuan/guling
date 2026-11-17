// PX-E11 integrity cases (NOT product), split from e11.ts: package-source refusing a tarball whose bytes do not match
// the archive's integrity, and pnpm refusing a tarball that does not match the advertised integrity. Requires e11.
// Run from experiments/: node px-gates-b/e11i.ts -> .tmp/px-gates-b/e11i.json
import { readFileSync, globSync } from 'node:fs';
import { join } from 'node:path';
import { px } from '../px-gates/lib.ts';
import { readArchive, startPkgSource } from './market.ts';
import { DSH, OUT, REG, save, sbx } from './lib-b.ts';
const st = await px('/state');
const ps = await startPkgSource(new Map([[st.hostId, { tenant: st.tenant, publicKeyPem: st.publicKeyPem }]]));
const arch = JSON.parse(readFileSync(join(OUT, 'e11-archives.json'), 'utf8'));
const a = readArchive(readFileSync(arch.B.file));
ps.archives.set(a.hash, { hash: a.hash, owner: 't1', status: 'published', packages: a.packages, root: a.doc.root });
const bad = readFileSync(globSync(join(OUT, 'pkgs/collide/*.tgz'))[0]!);
const out: Record<string, any> = { date: new Date().toISOString() };
for (const [k, skip] of [['pkgSourceOwnCheck', false], ['pnpmCheck', true]] as const) {
  ps.tamper = { key: 'zod@4.1.12', bytes: bad, skipOwnCheck: skip };
  ps.instances.set(`pi-${k.toLowerCase()}`, { tenant: 't1', kind: 'prep', view: [a.hash] });
  const r = await sbx(`pi-${k.toLowerCase()}`, ['/usr/local/bin/node', DSH, 'plugin', '--profile', 'acp', 'add', '@guling-exp/synth-data@1.0.0', REG, '--ignore-scripts'], { pkgUrl: ps.url, timeoutMs: 400_000 });
  out[k] = { code: r.code, runMs: r.runMs, tail: (r.stdout + r.stderr).split('\n').filter((l) => /ERR_|integrity|Expected|Actual|500|retry/i.test(l)).slice(-8), zodRequests: ps.log.filter((l) => l.path.includes('zod-4.1.12.tgz')).map((l) => `${l.status} ${l.reason ?? ''}`) };
  ps.log.length = 0;
}
await ps.close();
save('e11i.json', out);
console.log(JSON.stringify(out, null, 1));
process.exit(0);
