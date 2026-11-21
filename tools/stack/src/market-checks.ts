// Spec 041 (T013, AC24): the market on the running stack — the offline vulnerability database copied into the
// `market-vulndb` volume, and three smoke checks: an import whose intake passes on the intake host, the package source's
// database store refusing archives outside the view or not opened, and the intake host's isolation (own network only, no
// relay upstream, read-only root). Synthetic archives only.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipFixed, integrityOf, tar } from '@guling/core';
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';

const PROJECT = 'guling';
export const INTAKE_CONTAINER = `${PROJECT}-runtime-dsh-pi-1`;
const VOLUME = `${PROJECT}_market-vulndb`;
const ROOT = resolve(import.meta.dirname, '../../..');

/** The operator's offline Trivy database (a cache directory with db/trivy.db and db/metadata.json). */
export const vulndbSource = (root = ROOT) => process.env.MARKET_VULNDB_DIR ?? join(root, '.tools/trivy-db');

/** Digest of trivy.db and the database's UpdatedAt, for the platform admin's import record (streamed: the file is large). */
export async function vulndbRecord(root = ROOT): Promise<{ digest: string; updatedAt: string } | undefined> {
  const src = vulndbSource(root);
  if (!existsSync(join(src, 'db/trivy.db')) || !existsSync(join(src, 'db/metadata.json'))) return undefined;
  const h = createHash('sha256');
  for await (const chunk of createReadStream(join(src, 'db/trivy.db'))) h.update(chunk as Buffer);
  const meta = JSON.parse(readFileSync(join(src, 'db/metadata.json'), 'utf8')) as { UpdatedAt?: string };
  return { digest: h.digest('hex'), updatedAt: new Date(meta.UpdatedAt ?? 0).toISOString() };
}

/**
 * Copies the database into the volume when it differs (development form of `pnpm market:vulndb import`; design 7).
 * Without a source the intake rejects every version with `vulndb-unavailable` (logged, not fatal).
 */
export function ensureMarketVulndb(root = ROOT): void {
  const src = vulndbSource(root);
  if (!existsSync(join(src, 'db/trivy.db'))) {
    console.warn(`插件入库：未找到离线漏洞库（${src}/db/trivy.db；设置 MARKET_VULNDB_DIR），入库将以 vulndb-unavailable 拒绝`);
    return;
  }
  const r = spawnSync('docker', ['run', '--rm', '--network', 'none', '--user', '0:0', '-v', `${VOLUME}:/dst`, '-v', `${realpathSync(src)}:/src:ro`, '--entrypoint', 'sh', 'guling-plugin-runner:dev', '-c',
    'cmp -s /src/db/metadata.json /dst/db/metadata.json && exit 0; rm -rf /dst/db.new && mkdir -p /dst/db.new && cp /src/db/trivy.db /src/db/metadata.json /dst/db.new/ && chmod -R a+rX /dst/db.new && rm -rf /dst/db && mv /dst/db.new /dst/db'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('漏洞库写入卷失败');
}

const psql = (sql: string) => spawnSync('docker', ['exec', '-i', `${PROJECT}-postgres-1`, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], { input: sql, encoding: 'utf8' });

/** A minimal synthetic skill plugin archive (ADR-0047 format; fixture lock file layout). */
function smokeArchive(name: string): Buffer {
  const pj = { name, version: '1.0.0', license: 'UNLICENSED', exports: { './package.json': './package.json' }, files: ['cordis.patch.yml', 'skills'], dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
  const pkg = gzipFixed(tar([
    { path: 'package/package.json', data: Buffer.from(JSON.stringify(pj)) },
    { path: 'package/cordis.patch.yml', data: Buffer.from('- insert: []\n') },
    { path: 'package/skills/smoke/SKILL.md', data: Buffer.from('---\nname: smoke-skill\ndescription: 冒烟合成技能\n---\n正文\n') },
  ]));
  const file = `${name.split('/').pop()}-1.0.0.tgz`;
  const lockfile = `lockfileVersion: guling-fixture-1\nroot: '${name}@1.0.0'\npackages:\n  '${name}@1.0.0':\n    integrity: ${integrityOf(pkg)}\n`;
  return tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify({ format: 1, root: `${name}@1.0.0`, packages: [{ name, version: '1.0.0', integrity: integrityOf(pkg), file }], bundled: [], lockfile })) }, { path: `packages/${file}`, data: pkg }]);
}

let imported: { sha256: string; tenantId: string } | undefined;

export function marketIntakeProbeFor(adminCookie: (base: string, env: Record<string, string>) => Promise<string>): Check {
  return async (env) => {
    const name = 'REQ-PLG-006 插件入库：平台导入的最小合成归档在入库宿主（gVisor、无网络）上通过入库检查';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const admin = await adminCookie(base, env);
      const call = (method: string, path: string, body?: unknown, type = 'application/json') => fetch(`${base}${path}`, { method, headers: { cookie: admin, ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
      const stamp = randomBytes(4).toString('hex');
      // A second platform admin reviews (synthetic member; only the owner can set the flag).
      const password = `smoke-market-${stamp}-Aa1`;
      const reviewer = (await (await call('POST', '/api/admin/members', { login: `smoke-mk-${stamp}`, displayName: '冒烟审核人（合成）', password })).json()) as { id: string };
      if (psql(`update members set platform_admin = true where id = '${reviewer.id}';`).status !== 0) return { name, ok: false, detail: '无法设置合成审核人' };
      const record = await vulndbRecord();
      if (record === undefined) return { name, ok: false, skipped: true, detail: '本机没有离线漏洞库（MARKET_VULNDB_DIR）' };
      const v = await call('POST', '/api/platform/market/vulndb-imports', record);
      if (v.status !== 201) return { name, ok: false, detail: `vulndb ${v.status}` };
      const pkgName = `@guling-smoke/market-${stamp}`;
      const bytes = smokeArchive(pkgName);
      const sha = createHash('sha256').update(bytes).digest('hex');
      const q = new URLSearchParams({ expectSha256: sha, reviewerId: reviewer.id, entry: JSON.stringify({ packageName: pkgName, title: '冒烟插件', description: '合成' }) });
      const imp = await call('POST', `/api/platform/market/imports?${q}`, bytes, 'application/octet-stream');
      if (imp.status !== 201) return { name, ok: false, detail: `import ${imp.status} ${await imp.text()}` };
      const versionId = ((await imp.json()) as { versionId: string }).versionId;
      let state = 'checking';
      let code: string | null = null;
      for (let i = 0; i < 90 && state === 'checking'; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const m = ((await (await call('GET', `/api/platform/market/versions/${versionId}`)).json()) as { meta: { state: string; rejectCode: string | null } }).meta;
        state = m.state;
        code = m.rejectCode;
      }
      const me = (await (await call('GET', '/api/me')).json()) as { tenantId: string };
      imported = { sha256: sha, tenantId: me.tenantId };
      return { name, ok: state === 'pending-review', detail: `state=${state}${code ? ` reject=${code}` : ''}` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 200) };
    }
  };
}

/** The database store of the package source (definer functions): outside an authorised view nothing; not opened, not visible. */
export const packageSourceDbProbe: Check = async () => {
  const name = 'REQ-EGR-005 包源数据库存储：视图外与未开放的平台归档被拒';
  if (imported === undefined) return { name, ok: false, skipped: true, detail: '入库冒烟未导入归档' };
  const r = psql(`select (select count(*) from pkgsrc_archive_index('pi-smoke-none', 'runtime-dsh-p1', 1, '${imported.sha256}'))::text || ',' || market_archive_visible('${imported.tenantId}', decode('${imported.sha256}', 'hex'))::text;`);
  const out = r.stdout.trim();
  return { name, ok: r.status === 0 && out === '0,false', detail: out === '0,false' ? '视图外无结果；未发布、未开放的平台归档不可见' : `结果 ${out} ${r.stderr.slice(0, 120)}` };
};

/** The intake host: only on kernel-pi, no relay upstream variable, read-only root, nothing outside reachable. */
export const intakeHostIsolated: Check = async () => {
  const name = 'NFR-SEC-008 入库宿主：只在 kernel-pi 上、没有中继上游、根文件系统只读、个人宿主与上游不可达';
  const problems: string[] = [];
  const nets = (await docker(['inspect', INTAKE_CONTAINER, '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'])).stdout.trim().split(/\s+/).filter(Boolean);
  if (JSON.stringify(nets) !== JSON.stringify([`${PROJECT}_kernel-pi`])) problems.push(`网络 ${nets.join(',') || '（无）'}`);
  const ro = (await docker(['inspect', INTAKE_CONTAINER, '--format', '{{.HostConfig.ReadonlyRootfs}}'])).stdout.trim();
  if (ro !== 'true') problems.push(`只读根=${ro}`);
  const envs = (await docker(['inspect', INTAKE_CONTAINER, '--format', '{{range .Config.Env}}{{println .}}{{end}}'])).stdout;
  if (/^RELAY_UPSTREAM_/m.test(envs)) problems.push('设置了中继上游');
  if (!/^HOST_CLASS=intake$/m.test(envs)) problems.push('HOST_CLASS 不是 intake');
  const targets = [['172.30.22.20', 7070], ['172.30.22.40', 8093], ['172.30.22.50', 8095], ['172.30.10.20', 8080], ['1.1.1.1', 443]];
  const code = `const net=require('net');Promise.all(${JSON.stringify(targets)}.map(([h,p])=>new Promise(r=>{const s=net.connect({host:h,port:p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;
  const reach = await docker(['exec', INTAKE_CONTAINER, 'node', '-e', code]);
  if (reach.stdout.trim() !== JSON.stringify(targets.map(() => false))) problems.push(`可达 ${reach.stdout.trim()}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : '只在 kernel-pi、无中继上游、只读根，外部不可达' };
};
