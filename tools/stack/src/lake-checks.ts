// Spec 027 AC15 / T010: smoke checks of the lake connector — through the bus on real DSH (research: complete grid;
// clinical: row handles, names redacted; no synthetic name or record number in the event stream), the networks, the
// container hardening and the secret distribution. Synthetic data only.
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';
import { stackPaths, stackRunner } from './compose.ts';
import { Bao, rootToken } from './openbao.ts';

type Cookie = (base: string, env: Record<string, string>) => Promise<string>;
type Events = (base: string, cookie: string, sessionId: string, until: (text: string) => boolean, timeoutMs: number) => Promise<string>;
const turns = (t: string) => t.split('turn.end').length - 1;
const LEAK = /测试[甲乙丙丁戊己庚辛壬癸]\d{2}|SY[NE]\d{8}/;

export function lakeBusCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-DP-007 lakeBusCheck：research 得到完整格表，clinical 得到句柄、姓名被裁剪，事件流中无合成姓名与病历号';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const json = { 'content-type': 'application/json', cookie };
      const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
      const spaceRes = await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟数据湖-${Date.now()}` }) });
      if (spaceRes.status !== 201) return { name, ok: false, detail: `space ${spaceRes.status}` };
      const space = (await spaceRes.json()) as { id: string };
      await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
      const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
      const put = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, toolAllowlist: { member: ['lake_admission_stats', 'lake_encounter_list'] }, defaultScope: 'space' } }) });
      if (put.status !== 200) return { name, ok: false, detail: `config ${put.status}` };
      const run = async (purpose: 'research' | 'clinical', call: string, until: (t: string) => boolean) => {
        const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose }), signal: AbortSignal.timeout(60000) });
        if (created.status !== 201) throw new Error(`create ${purpose} ${created.status}`);
        const s = (await created.json()) as { id: string };
        await fetch(`${base}/api/sessions/${s.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: call }) });
        // Tool results travel JSON-encoded inside the event data (quotes escaped): match on the unescaped text.
        const unescape = (t: string) => t.replaceAll('\\"', '"');
        const text = unescape(await readEvents(base, cookie, s.id, (t) => until(unescape(t)) && turns(t) >= 1, 90000));
        await fetch(`${base}/api/sessions/${s.id}`, { method: 'DELETE', headers: { cookie } });
        return text;
      };
      const research = await run('research', '[[call:mcp__guling__lake_admission_stats {"from":"2026-01","to":"2026-06"}]]', (t) => t.includes('"cells"'));
      if (!research.includes('"cells"') || !research.includes('"total"')) return { name, ok: false, detail: `research: ${research.slice(-300)}` };
      const clinical = await run('clinical', '[[call:mcp__guling__lake_encounter_list {"ward":"C3","from":"2026-01","to":"2026-06"}]]', (t) => t.includes('"decision":"redact"'));
      if (!/h_[a-z2-7]{20}/.test(clinical) || !clinical.includes('[已裁剪：L3]')) return { name, ok: false, detail: `clinical: ${clinical.slice(-300)}` };
      if (LEAK.test(research) || LEAK.test(clinical)) return { name, ok: false, detail: 'a synthetic name or record number reached the event stream' };
      return { name, ok: true, detail: 'research 完整格表；clinical 句柄与裁剪；无合成姓名与病历号' };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 300) };
    }
  };
}

const probe = (targets: string[]) => `const net=require('net');Promise.all(${JSON.stringify(targets)}.map(t=>new Promise(r=>{const [h,p]=t.split(':');const s=net.connect({host:h,port:+p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;

/** lake-synthetic only on lake; the kernel side and the synthetic connector cannot reach the lake or the OpenBao listener; connector-lake reaches neither the internet, the platform database, server nor OpenBao's app listener. */
export const lakeNetworkCheck: Check = async () => {
  const name = 'REQ-DP-007 lakeNetworkCheck：数据湖与 OpenBao 专用监听只对 connector-lake 可达；connector-lake 到不了外网、平台数据库、server 与 app 网络上的 OpenBao';
  const problems: string[] = [];
  const members = (await docker(['network', 'inspect', 'guling_lake', '--format', '{{.Internal}}|{{range .Containers}}{{.Name}} {{end}}'])).stdout.trim();
  const [internal = '', names = ''] = members.split('|');
  const services = names.split(' ').filter(Boolean).map((c) => c.replace(/^guling-/, '').replace(/-\d+$/, '')).toSorted();
  if (internal !== 'true') problems.push('lake 不是 internal');
  if (JSON.stringify(services) !== JSON.stringify(['connector-lake', 'dev-ports', 'lake-synthetic'])) problems.push(`lake 成员 ${services.join(',')}`);
  for (const c of ['guling-connector-synthetic-1', 'guling-data-plane-1', 'guling-runtime-dsh-1']) {
    const r = await docker(['exec', c, 'node', '-e', probe(['172.30.70.10:5432', '172.30.71.73:8200'])]);
    if (r.stdout.trim() !== '[false,false]') problems.push(`${c} 可达数据湖或专用监听：${r.stdout.trim() || r.stderr.slice(0, 80)}`);
  }
  const lake = await docker(['exec', 'guling-connector-lake-1', 'node', '-e', probe(['1.1.1.1:443', '172.30.10.70:5432', '172.30.10.20:8080', '172.30.10.73:8200', '172.30.70.10:5432', '172.30.71.73:8200'])]);
  if (lake.stdout.trim() !== '[false,false,false,false,true,true]') problems.push(`connector-lake 可达性 ${lake.stdout.trim() || lake.stderr.slice(0, 80)}`);
  // Security review L5: a graded role logs in only from connector-lake (.20) — from the lake host itself (.10) and through
  // dev-ports (.80) pg_hba rejects it before any password is checked.
  const fromLake = await docker(['exec', 'guling-lake-synthetic-1', 'psql', '-h', '172.30.70.10', '-U', 'lake_demo1_r1', '-d', 'lake', '-w', '-c', 'select 1']);
  if (!/pg_hba\.conf/i.test(fromLake.stdout + fromLake.stderr)) problems.push(`lake_demo1_r1 从 172.30.70.10 登录未被 pg_hba 拒绝：${(fromLake.stdout + fromLake.stderr).slice(0, 80)}`);
  const hba = (await docker(['exec', 'guling-lake-synthetic-1', 'cat', '/etc/postgresql/pg_hba.conf'])).stdout;
  const roleLines = hba.split('\n').filter((l) => /^host\s+lake\s+lake_demo/.test(l));
  if (roleLines.length !== 1 || !roleLines[0]!.includes('172.30.70.20/32')) problems.push('pg_hba 中分级角色的来源不只 172.30.70.20/32');
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'lake / connsecrets 成员与可达性符合设计' };
};

/** Non-root, read-only root filesystem, no password file or password variable in the container. */
export const lakeHardeningCheck: Check = async () => {
  const name = 'REQ-DP-007 lakeHardeningCheck：connector-lake 非 root、只读根文件系统、无口令文件与口令环境变量';
  const problems: string[] = [];
  const inspect = (await docker(['inspect', 'guling-connector-lake-1', '--format', '{{.Config.User}}|{{.HostConfig.ReadonlyRootfs}}'])).stdout.trim();
  const [user = '', ro = ''] = inspect.split('|');
  if (user === '' || user === 'root' || user === '0') problems.push(`user ${user || '(empty)'}`);
  if (ro !== 'true') problems.push('根文件系统可写');
  const env = (await docker(['exec', 'guling-connector-lake-1', 'node', '-e', 'console.log(Object.keys(process.env).filter(k=>/PASS|SECRET_VALUE|PGPASS/i.test(k)).join(","))'])).stdout.trim();
  if (env !== '') problems.push(`口令环境变量 ${env}`);
  const files = (await docker(['exec', 'guling-connector-lake-1', 'node', '-e', "console.log(require('fs').readdirSync('/run/secrets').filter(f=>/lake_(owner|demo)/.test(f)).join(','))"])).stdout.trim();
  if (files !== '') problems.push(`口令文件 ${files}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : '非 root、只读、无口令文件与变量' };
};

/** The lake passwords live in OpenBao under connector-lake's own prefix and are read through the connsecrets listener. */
export const lakeSecretsCheck: Check = async () => {
  const name = 'REQ-OPS-004 lakeSecretsCheck：数据湖口令只在 OpenBao（connector-lake 前缀），连接器经专用监听取得并启用数据源';
  // The listing needs a token (the local stack's root token, as the other OpenBao checks): unauthenticated it is a 403.
  let sources: string[] = [];
  let listError = '';
  try {
    sources = (JSON.parse(new Bao(stackRunner(), rootToken(stackPaths())).must(['kv', 'list', '-mount=platform', '-format=json', 'connector-lake/sources']).stdout) as string[]).toSorted();
  } catch (error) {
    listError = String(error).slice(0, 80);
  }
  const logs = (await docker(['logs', '--since', '24h', 'guling-connector-lake-1'])).stdout;
  const enabled = logs.includes('"event":"lake.source-enabled"');
  const ok = JSON.stringify(sources) === JSON.stringify(['synthetic-demo1', 'synthetic-demo2']) && enabled;
  return { name, ok, detail: ok ? 'OpenBao 中两个合成数据源；连接器已启用数据源' : `sources=${sources.join(',') || listError} enabled=${enabled}` };
};
