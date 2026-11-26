// Spec 018 smoke checks (AC12): the WORM probe with an Admin positive control, a checkpoint archived under COMPLIANCE,
// SeaweedFS side ports unreachable from every archive-network peer, and a forensic package verified offline. None is
// ever skipped: an unlocked or unreachable archive fails the smoke.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { hashByName } from '@guling/crypto';
import type { Check } from './check-types.ts';
import { adminS3, lockedPut } from './archive-setup.ts';
import { ARCHIVE_BUCKET, auditFingerprints } from './env.ts';
import { docker } from './network-checks.ts';

const root = resolve(import.meta.dirname, '../../..');
const ownerUrl = (env: Record<string, string>) => `postgres://guling_owner:${encodeURIComponent(env.PG_OWNER_PASSWORD ?? '')}@127.0.0.1:${env.PG_PORT ?? '15432'}/guling`;
const tag = (xml: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1];

export const archiveProbeCheck: Check = async (env, ctx) => {
  const name = 'REQ-AUD-003 WORM 探针：archiver 身份的对象锁探针通过；Admin 身份按版本删除加锁对象同样被拒（正向对照）';
  try {
    const probe = ctx.exec('archiver', ['node', 'src/archiver-main.ts', '--probe']);
    const key = `probe/admin-control-${randomBytes(6).toString('hex')}`;
    const put = await lockedPut(env, key, Buffer.from('guling admin control\n'), new Date(Date.now() + 86_400_000));
    const versionId = put.headers.get('x-amz-version-id') ?? '';
    const del = await adminS3(env, 'DELETE', `/${ARCHIVE_BUCKET}/${key}`, { query: { versionId } });
    const ok = probe.code === 0 && put.status === 200 && versionId !== '' && del.status >= 400;
    return { name, ok, detail: `archiver 探针 exit ${probe.code}；Admin 加锁写入 ${put.status}，按版本删除 ${del.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

export const archiveCheck: Check = async (env, ctx) => {
  const name = 'REQ-AUD-003 归档：--once --cutoff now 为演示租户生成检查点并归档，PUT 后 HEAD 的保留模式为 COMPLIANCE、保留截止 ≥ 186 天';
  const client = new pg.Client({ connectionString: ownerUrl(env) });
  try {
    await client.connect();
    const tenant = (await client.query<{ id: string }>('select id::text from tenants where code = $1', [env.DEMO_TENANT_CODE ?? 'demo-hospital'])).rows[0]!.id;
    const before = Number((await client.query<{ n: string }>('select coalesce(max(seq), 0)::text as n from audit_checkpoints where tenant_id = $1', [tenant])).rows[0]!.n);
    // The resident archiver may hold the tenant's lock for a moment: retry. Other (test) tenants may raise alerts, so the
    // exit code is not the criterion — the demo tenant's new receipts are.
    let receipts: { object_key: string; version_id: string; checksum_sha256: string; checkpoint_seq: string }[] = [];
    for (let i = 0; i < 5 && receipts.length === 0; i++) {
      ctx.exec('archiver', ['node', 'src/archiver-main.ts', '--once', '--cutoff', 'now']);
      receipts = (await client.query<{ object_key: string; version_id: string; checksum_sha256: string; checkpoint_seq: string }>('select object_key, version_id, checksum_sha256, checkpoint_seq::text from audit_archive_receipts where tenant_id = $1 and checkpoint_seq > $2 order by checkpoint_seq, part', [tenant, before])).rows;
    }
    if (receipts.length === 0) return { name, ok: false, detail: `检查点 ${before} 之后没有新的归档回执` };
    const r = receipts.at(-1)!;
    const head = await adminS3(env, 'HEAD', `/${ARCHIVE_BUCKET}/${r.object_key}`, { query: { versionId: r.version_id }, headers: { 'x-amz-checksum-mode': 'ENABLED' } });
    const mode = head.headers.get('x-amz-object-lock-mode');
    const until = new Date(head.headers.get('x-amz-object-lock-retain-until-date') ?? 0);
    const ok = head.status === 200 && mode === 'COMPLIANCE' && until.getTime() > Date.now() + 185 * 86_400_000 && head.headers.get('x-amz-checksum-sha256') === r.checksum_sha256;
    return { name, ok, detail: `检查点 ${r.checkpoint_seq}：${r.object_key.split('/').at(-1)} ${mode}，保留至 ${until.toISOString().slice(0, 10)}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  } finally {
    await client.end().catch(() => undefined);
  }
};

/** T001: 18333 (S3 gRPC IAM cache) cannot be closed and binds with 8333 — the documented exception. */
export const S3_PORT_INTERNAL = 8333;
export const S3_EXCEPTION_PORTS = [18333];
export function sidePorts(netstat: string): number[] {
  const ports = new Set<number>();
  for (const line of netstat.split('\n')) {
    const m = /^tcp6?\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+LISTEN/.exec(line.trim());
    if (m !== null) ports.add(Number(m[2]));
  }
  return [...ports].filter((p) => p !== S3_PORT_INTERNAL && !S3_EXCEPTION_PORTS.includes(p)).toSorted((a, b) => a - b);
}

const nodeProbe = (port: number) => ['node', '-e', `const s=require('net').connect(${port},'172.30.50.10');s.setTimeout(2000);s.on('connect',()=>{console.log('open');process.exit(0)});s.on('timeout',()=>{console.log('closed');process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)})`];

export const seaweedPortsCheck: Check = async (_env, ctx) => {
  const name = 'REQ-AUD-003 SeaweedFS 侧门：archive 网络上每个对端都访问不到非 S3 端口（18333 例外），S3 端口从 archiver 可达，app 网络上没有 SeaweedFS';
  try {
    const listening = ctx.exec('seaweedfs', ['netstat', '-lnt']);
    const ports = sidePorts(listening.stdout);
    if (listening.code !== 0 || ports.length === 0) return { name, ok: false, detail: `无法枚举监听端口（exit ${listening.code}）` };
    const open: string[] = [];
    for (const port of ports) {
      if (ctx.exec('archiver', nodeProbe(port)).stdout.trim() === 'open') open.push(`archiver→${port}`);
      if (ctx.exec('dev-ports', ['sh', '-c', `nc -z -w 2 172.30.50.10 ${port} && echo open || echo closed`]).stdout.trim() === 'open') open.push(`dev-ports→${port}`);
    }
    const s3 = ctx.exec('archiver', nodeProbe(S3_PORT_INTERNAL)).stdout.trim() === 'open';
    const nets = (await docker(['inspect', 'guling-seaweedfs-1', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'])).stdout.trim().split(' ').filter(Boolean);
    const ok = open.length === 0 && s3 && JSON.stringify(nets) === JSON.stringify(['guling_archive']);
    return { name, ok, detail: `侧门端口 ${ports.join(',')}：${open.length === 0 ? '均不可达' : `可达 ${open.join(',')}`}；S3 ${s3 ? '可达' : '不可达'}；seaweedfs 网络 ${nets.join(',')}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** A synthetic auditor of the demo tenant (created once by the admin); its password derives from the local admin's. */
async function auditorCookie(base: string, env: Record<string, string>, adminCookie: string): Promise<string> {
  const password = createHash('sha256').update(`smoke-auditor:${env.DEMO_ADMIN_PASSWORD}`).digest('base64url').slice(0, 24);
  const created = await fetch(`${base}/api/admin/members`, { method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify({ login: 'smoke-auditor', displayName: '冒烟审计员（合成）', password, tenantRoles: ['auditor'] }) });
  if (created.status !== 201 && created.status !== 409) throw new Error(`创建审计员 ${created.status}`);
  if (created.status === 409) {
    // An earlier run's cleanup (smoke-cleanup.ts) disabled it: enable it again for this run.
    const all = (await (await fetch(`${base}/api/admin/members`, { headers: { cookie: adminCookie } })).json()) as { id: string; login: string; status: string }[];
    const a = all.find((m) => m.login === 'smoke-auditor');
    if (a !== undefined && a.status !== 'active') await fetch(`${base}/api/admin/members/${a.id}/status`, { method: 'PUT', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
  }
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: 'smoke-auditor', password }) });
  if (login.status !== 200) throw new Error(`审计员登录 ${login.status}`);
  return (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

/** Downloads every version under the tenant prefix as `<seq>-<part>[-r<n>].<versionId>.ndjson` (verifier's --archive-dir). */
async function downloadArchive(env: Record<string, string>, tenantId: string, dir: string): Promise<number> {
  let n = 0;
  let marker: Record<string, string> = {};
  for (;;) {
    const list = await adminS3(env, 'GET', `/${ARCHIVE_BUCKET}`, { query: { versions: '', prefix: `audit/v1/${tenantId}/`, ...marker } });
    const xml = list.body.toString('utf8');
    for (const m of xml.matchAll(/<Version>([\s\S]*?)<\/Version>/g)) {
      const key = tag(m[1]!, 'Key')!;
      const versionId = tag(m[1]!, 'VersionId')!;
      const obj = await adminS3(env, 'GET', `/${ARCHIVE_BUCKET}/${key}`, { query: { versionId } });
      if (obj.status !== 200) continue;
      writeFileSync(join(dir, key.split('/').at(-1)!.replace(/\.ndjson$/, `.${versionId}.ndjson`)), obj.body);
      n++;
    }
    if (tag(xml, 'IsTruncated') !== 'true') return n;
    marker = { 'key-marker': tag(xml, 'NextKeyMarker') ?? '', 'version-id-marker': tag(xml, 'NextVersionIdMarker') ?? '' };
  }
}

export function forensicCheckFor(adminCookie: (base: string, env: Record<string, string>) => Promise<string>): Check {
  return async (env) => {
    const name = 'REQ-AUD-003 取证包：合成审计员导出审计范围的包，校验工具以 stack:up 打印的指纹并配合 --archive-dir 校验，退出码 4（含未签名尾部）或 0';
    const work = mkdtempSync(join(tmpdir(), 'guling-forensic-'));
    try {
      const base = `http://127.0.0.1:${env.EDGE_PORT}`;
      const cookie = await auditorCookie(base, env, await adminCookie(base, env));
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      const password = [...randomBytes(26)].map((b) => alphabet[b & 31]).join('');
      const res = await fetch(`${base}/api/admin/audit/forensic-packages`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ caseRef: 'SMOKE-018', password }) });
      if (res.status !== 200) return { name, ok: false, detail: `导出 HTTP ${res.status}` };
      const bytes = Buffer.from(await res.arrayBuffer());
      // Spec 021: `<alg>:<hex>` — sha256 (intl, v1 package) or sm3 (sm, v2 package), recomputed with the named hash.
      const header = res.headers.get('x-guling-package-digest') ?? '';
      const [digestAlg, digestHex] = header.split(':', 2) as [string, string | undefined];
      const digestOk = hashByName(digestAlg)?.hex(bytes) === digestHex && (digestAlg !== 'sha256' || res.headers.get('x-guling-package-sha256') === digestHex);
      writeFileSync(join(work, 'p.glpkg'), bytes);
      writeFileSync(join(work, 'password'), password, { mode: 0o600 });
      const client = new pg.Client({ connectionString: ownerUrl(env) });
      await client.connect();
      const tenantId = (await client.query<{ id: string }>('select id::text from tenants where code = $1', [env.DEMO_TENANT_CODE ?? 'demo-hospital'])).rows[0]!.id;
      await client.end();
      const archiveDir = join(work, 'archive');
      mkdirSync(archiveDir);
      const objects = await downloadArchive(env, tenantId, archiveDir);
      const r = spawnSync(process.execPath, [resolve(root, 'tools/forensics/src/verify.ts'), join(work, 'p.glpkg'), '--password-file', join(work, 'password'), '--trust', auditFingerprints(readFileSync(resolve(root, 'deploy/compose/.generated/audit-public-keys.pem'), 'utf8')).join(','), '--archive-dir', archiveDir, '--json'], { encoding: 'utf8', timeout: 120_000 });
      const report = (() => {
        try {
          return JSON.parse(r.stdout) as { exitCode?: number; unsignedRows?: number; checkpoints?: { from?: number; to?: number } };
        } catch {
          return {};
        }
      })();
      const ok = (r.status === 0 || r.status === 4) && digestOk && objects > 0;
      return { name, ok, detail: `校验退出码 ${r.status}；检查点 ${report.checkpoints?.from ?? '-'}–${report.checkpoints?.to ?? '-'}，未签名 ${report.unsignedRows ?? '-'} 条；归档对象 ${objects} 个；包摘要（${digestAlg || '无'}）${digestOk ? '一致' : '不一致'}` };
    } catch (error) {
      return { name, ok: false, detail: String(error) };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
}
