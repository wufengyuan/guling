#!/usr/bin/env node
// Prototype period: a browsable demo on the local compose stack (run after `pnpm stack:up`; idempotent).
// In the demo tenant (DEMO_TENANT_CODE, default demo-hospital):
// - accounts `doctor` (member) and `reviewer` (tenant admin + platform admin of the development stack, the second
//   reviewer the platform market needs); their passwords are generated once into deploy/compose/.env as
//   DEMO_DOCTOR_PASSWORD / DEMO_REVIEWER_PASSWORD and never printed;
// - the space 演示内科 (doctor + admin; default scope `space`);
// - sample plugins imported into the platform market, approved by `reviewer` and opened for the tenant;
// - the synthetic data plugin installed at space scope in 演示内科, sources bound to the OpenBao references the stack
//   wrote, read tools confirmed (tools/stack/src/data-plugin-checks.ts);
// - one sample plugin installed for the doctor, and one doctor session that queries the data plugin.
// - Claude for the demo (prototype period): the catalog entry `claude` (Claude via the egress gateway: backend `claude-gate`
//   of deploy/compose/model-backends.json, CLAUDE_MODEL) in both demo tenants, with the key reference of the OpenBao entry
//   written beforehand by `pnpm secrets:model-key put --tenant <code> --name claude-gate` (the key is never handled here);
//   the tenants' egress switch on; 演示内科's default model (also the authoring model) routed to it. Authoring instances
//   use it only with GULING_DEV_DOMAIN_ONLY_EGRESS=1 in the local env file (compose-dev only). Skipped without the key.
//   Every active demo space (not `冒烟…`) of both tenants gets the same default, so any member's new session answers with Claude.
// - Plugin apps (spec 051) installed at tenant scope, so every member sees their tiles in the right panel's "开始" page:
//   the fixture 医疗数据治理流水线（演示） and, when present in the platform market, the community plugin 慢病健康管理专家团
//   (imported here first from --ext <dir>, default .tmp/dsh-plugins-ext/flying-ovaltine_chronic-care-workbench, a
//   downloaded DSH plugin directory that is only packed, never executed), and the user's npm plugins 医疗数据治理流水线
//   (dsh-medical-pipeline) and 基层慢病全周期管理闭环 (dsh-chronic-care-pipeline), packed from the npm registry
//   (DEMO_NPM_REGISTRY, cached under .tmp/dsh-plugins-ext/npm-archives). A member's next new session recomposes their
//   personal instance with the tenant installs; the tiles come from that instance.
// - Spec 057 P0: the hospital org structure, space hierarchy and the doctor's team space (demo-seed-hospital.ts).
// - Leftovers of `pnpm stack:smoke` in the demo tenant disabled at the end (smoke-cleanup.ts).
// Synthetic data only. Usage: node tools/stack/src/demo-showcase.ts [--no-session] [--no-claude] [--ext <dir>]
import { spawnSync } from 'node:child_process';
import { buildAll } from '../../plugin-fixtures/src/build.ts';
import { caller, ensureConfigured, ensureInstalled, SAMPLES, untilTurnEnd } from './data-plugin-checks.ts';
import { ensureEnv, randomSecret, setEnvValue } from './env.ts';
import { vulndbRecord } from './market-checks.ts';
import { Bao, opsToken } from './openbao.ts';
import { modelKeyPath, tenantIdOf } from './secrets-cli.ts';
import { ENV_PATH, stackPaths, stackRunner } from './compose.ts';
import { hashByName } from '@guling/crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { archiveBytes, packDir, packFromRegistry, parseSpec, type RegistryRecord } from '../../plugin-archive/src/index.ts';
import { cleanSmokeLeftovers, SMOKE_SPACE } from './smoke-cleanup.ts';
import { seedMemoryDemo } from './demo-seed-memory.ts';
import { seedQualityDemo } from './demo-seed-quality.ts';
import { seedHospitalDemo } from './demo-seed-hospital.ts';

const SPACE = '演示内科';
/** Sample plugins for the platform market (synthetic fixtures). */
const PLUGINS: { fixture: string; title: string; description: string }[] = [
  { fixture: 'wb-demo', title: '工作台示例插件', description: '合成：一个回显工具与一个 skill' },
  { fixture: 'skills-md', title: 'Markdown 技能示例', description: '合成：只含 Markdown skill' },
  { fixture: 'platform-demo', title: '平台演示插件', description: '合成：只含 skill 的平台插件' },
  { fixture: 'mcp-stdio', title: 'MCP stdio 示例', description: '合成：一个 stdio MCP 服务器（带注册表依赖）' },
  // Spec 051: a DSH plugin app (right-panel page + Python backend through ctx.webServer routes).
  { fixture: 'dsh-pipeline-demo', title: '医疗数据治理流水线（演示）', description: '合成：DSH 插件应用——右侧面板页面与插件自带的 Python 后端' },
];
const DOCTOR_PLUGIN = 'wb-demo';
/** Plugin apps installed at tenant scope (root package names in the platform market). */
const TENANT_APPS = ['@guling-fixture/dsh-pipeline-demo', 'dsh-chronic-care-team', 'dsh-medical-pipeline', 'dsh-chronic-care-pipeline', 'dsh-medical-anonymizer'];
/** The community DSH plugin app (downloaded directory; packed only) and its market entry. */
const EXT_APP = { dir: '.tmp/dsh-plugins-ext/flying-ovaltine_chronic-care-workbench', title: '慢病健康管理专家团（社区插件）', description: '社区 DSH 插件应用（原样入库）：慢病健康管理专家团的右侧面板' };
/** The user's DSH plugins on npm (run unchanged: Python backend, `ctx.connection` RPC; spec 051 revision 2026-11-26). */
const NPM_APPS = [
  { spec: 'dsh-medical-pipeline@0.1.3', title: '医疗数据治理流水线', description: 'DSH 插件（npm 原样入库）：医疗数据采集治理自动化流水线与数据工厂可视化，Python 后端' },
  { spec: 'dsh-chronic-care-pipeline@0.2.1', title: '基层慢病全周期管理闭环', description: 'DSH 插件（npm 原样入库）：基层慢病随访、复核、预警与转诊的闭环运行，Python 后端' },
  // Third-party (wld007). Its sensitive-data hits are the identifier rules themselves (regex constants, comments and
  // changelog examples in lib/*.js, vendor/xlsx.mjs, cordis.patch.yml, CHANGELOG.md); it bundles no sample data.
  // Without a configured model it runs the deterministic rules only (the sandbox has no network).
  { spec: 'dsh-medical-anonymizer@0.11.9', title: '医疗数据脱敏', description: 'DSH 插件（npm 原样入库）：批量医疗数据匿名化——确定性标识符规则、稳定假名替换、K 匿名效果评估与审计报告；未配置模型时只运行规则层', exemptReason: '插件源码中的识别规则与示例值（正则常量、注释、更新记录），非真实数据；只豁免该版本文件内容中的命中' },
];
const NPM_REGISTRY = process.env.DEMO_NPM_REGISTRY ?? 'https://registry.npmjs.org/';
const NPM_APP_CACHE = '.tmp/dsh-plugins-ext/npm-archives';
/** packFromRegistry with an on-disk cache (archive + registry record, keyed by the spec). */
async function packCached(spec: string): Promise<{ bytes: Buffer; sha256: string; records: RegistryRecord[]; registry: string }> {
  const file = join(NPM_APP_CACHE, `${spec.replace(/[^A-Za-z0-9.@-]/g, '_')}.json`);
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, 'utf8')) as { bytes: string; sha256: string; records: RegistryRecord[]; registry: string };
    const bytes = Buffer.from(c.bytes, 'base64');
    if (hashByName('sha256')?.hex(bytes) === c.sha256) return { ...c, bytes };
  }
  const r = await packFromRegistry(spec, { registry: NPM_REGISTRY });
  mkdirSync(NPM_APP_CACHE, { recursive: true });
  writeFileSync(file, JSON.stringify({ ...r, bytes: r.bytes.toString('base64') }));
  return r;
}
/** Claude via the egress gateway (catalog name, deployment backend, OpenBao key name, backend model id). */
const CLAUDE = { name: 'claude', backend: 'claude-gate', keyName: 'claude-gate', model: process.env.CLAUDE_MODEL ?? 'claude-sonnet-4-6' };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const psql = (sql: string) => spawnSync('docker', ['exec', '-i', 'guling-postgres-1', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], { input: sql, encoding: 'utf8' });
const log = (s: string) => console.log(`演示：${s}`);

async function loginCookie(base: string, tenantCode: string, login: string, password: string): Promise<string> {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login, password }) });
    const c = r.headers.getSetCookie().find((x) => x.startsWith('guling_session='));
    if (c !== undefined) return c.split(';')[0]!;
    await sleep(2000);
  }
  throw new Error(`登录 ${tenantCode}/${login} 失败`);
}

function demoPassword(key: string): string {
  const env = ensureEnv(ENV_PATH);
  if (env[key] === undefined) setEnvValue(ENV_PATH, key, `Demo-${randomSecret()}`);
  return ensureEnv(ENV_PATH)[key]!;
}

type Caller = ReturnType<typeof caller>;
/**
 * The `claude` catalog entry of a tenant (idempotent) with the key reference of its OpenBao entry, and the tenant's egress
 * switch on. Returns false (logged) when the key was never loaded. The key itself is never read here.
 */
async function ensureClaude(admin: Caller, tenantCode: string): Promise<boolean> {
  const r = stackRunner();
  const tenantId = tenantIdOf(r, tenantCode);
  const path = modelKeyPath(tenantId, CLAUDE.keyName);
  if (!new Bao(r, opsToken(r, stackPaths())).kvExists('kv', path)) {
    log(`${tenantCode}：OpenBao 中没有 Claude 密钥，跳过（先运行 pnpm secrets:model-key put --tenant ${tenantCode} --name ${CLAUDE.keyName}，密钥从标准输入读入）`);
    return false;
  }
  const backends = (await (await admin('GET', '/api/admin/model-backends')).json()) as { name: string; egress: boolean }[];
  if (!backends.some((b) => b.name === CLAUDE.backend && b.egress)) {
    log(`${tenantCode}：部署未登记出域后端 ${CLAUDE.backend}（deploy/compose/model-backends.json；改后重启 server 与 model-gateway），跳过`);
    return false;
  }
  const e = await admin('PUT', '/api/admin/tenant/egress', { allowed: true });
  if (e.status !== 200) throw new Error(`${tenantCode} 出域开关：${e.status} ${(await e.text()).slice(0, 160)}`);
  const m = await admin('PUT', `/api/admin/models/${CLAUDE.name}`, { backend: CLAUDE.backend, backendModel: CLAUDE.model, egress: true, keyRef: `openbao:kv/${path}`, confirmEgress: true });
  if (m.status !== 200) throw new Error(`${tenantCode} 模型目录 ${CLAUDE.name}：${m.status} ${(await m.text()).slice(0, 160)}`);
  log(`${tenantCode}：模型目录已有 ${CLAUDE.name}（Claude，经出域网关；${CLAUDE.backend} / ${CLAUDE.model}），租户出域已开启`);
  return true;
}

/** Routes the default (orchestrator, also authoring) model of every active non-smoke space of the tenant to Claude. */
async function routeSpacesToClaude(admin: Caller, tenantCode: string): Promise<void> {
  const spaces = ((await (await admin('GET', '/api/admin/spaces')).json()) as { id: string; name: string; status: string }[]).filter((s) => s.status === 'active' && !SMOKE_SPACE.test(s.name));
  for (const sp of spaces) {
    const now = (await (await admin('GET', `/api/admin/spaces/${sp.id}/config`)).json()) as { revision: number; config: { modelRoute?: Record<string, unknown> } & Record<string, unknown> };
    if (now.config.modelRoute?.orchestrator === CLAUDE.name) continue;
    const r = await admin('PUT', `/api/admin/spaces/${sp.id}/config`, { revision: now.revision, config: { ...now.config, modelRoute: { ...now.config.modelRoute, orchestrator: CLAUDE.name } } });
    log(r.status === 200 ? `${tenantCode}/${sp.name} 的缺省模型（也是创作模型）已设为 ${CLAUDE.name}` : `${tenantCode}/${sp.name} 的缺省模型未设置：${r.status} ${(await r.text()).slice(0, 160)}`);
  }
}

async function main(): Promise<void> {
  const env = ensureEnv(ENV_PATH);
  const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
  const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
  const adminCookie = await loginCookie(base, tenantCode, 'admin', env.DEMO_ADMIN_PASSWORD!);
  const admin = caller(base, adminCookie);
  const me = (await (await admin('GET', '/api/me')).json()) as { tenantId: string; member: { id: string } };

  // Accounts.
  const members = (await (await admin('GET', '/api/admin/members')).json()) as { id: string; login: string }[] | { members: { id: string; login: string }[] };
  const list = Array.isArray(members) ? members : members.members;
  const account = async (login: string, displayName: string, tenantRoles: string[], key: string): Promise<{ id: string; password: string }> => {
    const pw = demoPassword(key);
    const found = list.find((m) => m.login === login);
    if (found !== undefined) return { id: found.id, password: pw };
    const r = await admin('POST', '/api/admin/members', { login, displayName, password: pw, tenantRoles });
    if (r.status !== 201) throw new Error(`成员 ${login}：${r.status} ${(await r.text()).slice(0, 200)}`);
    log(`已创建账号 ${login}`);
    return { id: ((await r.json()) as { id: string }).id, password: pw };
  };
  const doctor = await account('doctor', '演示医生', [], 'DEMO_DOCTOR_PASSWORD');
  const reviewer = await account('reviewer', '演示审核管理员', ['tenant_admin'], 'DEMO_REVIEWER_PASSWORD');
  if (psql(`update members set platform_admin = true where id = '${reviewer.id}' and not platform_admin;`).status !== 0) throw new Error('无法把 reviewer 设为平台管理员');
  const rev = caller(base, await loginCookie(base, tenantCode, 'reviewer', reviewer.password));

  // Space.
  const spaces = (await (await admin('GET', '/api/admin/spaces')).json()) as { id: string; name: string }[] | { spaces: { id: string; name: string }[] };
  const slist = Array.isArray(spaces) ? spaces : spaces.spaces;
  let spaceId = slist.find((s) => s.name === SPACE)?.id;
  if (spaceId === undefined) {
    const r = await admin('POST', '/api/admin/spaces', { name: SPACE });
    if (r.status !== 201) throw new Error(`空间：${r.status} ${(await r.text()).slice(0, 200)}`);
    spaceId = ((await r.json()) as { id: string }).id;
    log(`已创建空间 ${SPACE}`);
  }
  await admin('PUT', `/api/admin/spaces/${spaceId}/members/${doctor.id}`, { roles: ['member', 'doctor'] });
  await admin('PUT', `/api/admin/spaces/${spaceId}/members/${me.member.id}`, { roles: ['member', 'space_owner'] });
  await admin('PUT', `/api/admin/spaces/${spaceId}/members/${reviewer.id}`, { roles: ['member'] });
  const cfg = (await (await admin('GET', `/api/admin/spaces/${spaceId}/config`)).json()) as { revision: number; config: Record<string, unknown> };
  if (cfg.config.defaultScope !== 'space') {
    const r = await admin('PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
    if (r.status !== 200) log(`空间默认范围未设置：${r.status}`);
  }

  // Spec 057 P0: org structure, space hierarchy and the doctor's team space (before the model routing below, so the new
  // spaces get the demo model too; never fatal).
  try {
    const doctorEarly = caller(base, await loginCookie(base, tenantCode, 'doctor', doctor.password));
    await seedHospitalDemo(admin, doctorEarly, { doctor: doctor.id, admin: me.member.id, reviewer: reviewer.id, demoSpace: spaceId }, log);
  } catch (error) {
    log(`医院版组织架构演示未就绪：${(error as Error).message}`);
  }

  // Claude (prototype period): catalog entry in both demo tenants; every demo space's default (and authoring) model.
  if (!process.argv.includes('--no-claude')) {
    if (await ensureClaude(admin, tenantCode)) await routeSpacesToClaude(admin, tenantCode);
    const code2 = env.DEMO2_TENANT_CODE ?? 'demo-clinic';
    if (env.DEMO2_ADMIN_PASSWORD !== undefined) {
      try {
        const admin2 = caller(base, await loginCookie(base, code2, 'admin', env.DEMO2_ADMIN_PASSWORD));
        if (await ensureClaude(admin2, code2)) await routeSpacesToClaude(admin2, code2);
      } catch (error) {
        log(`${code2} 的 Claude 未就绪：${(error as Error).message}`);
      }
    }
  }

  // Platform market: vulnerability database record, registry records of dependencies, import, review, opening.
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('没有离线漏洞库（MARKET_VULNDB_DIR / .tools/trivy-db）');
  const v = await admin('POST', '/api/platform/market/vulndb-imports', rec);
  if (![201, 409].includes(v.status)) throw new Error(`漏洞库记录：${v.status}`);
  const builds = buildAll();
  const records = PLUGINS.flatMap((p) => {
    const b = builds.find((x) => x.fixture === p.fixture)!;
    const scripted = b.packages.some((x) => x.hasInstallScript);
    return b.packages.filter((_, i) => i > 0 || scripted).map((x) => ({ name: x.name, version: x.version, integrity: x.integrity }));
  });
  if (records.length > 0) await admin('POST', '/api/platform/market/registry-records', { registry: 'https://registry.npmjs.org/', records });
  const openings = async () => JSON.stringify(await (await admin('GET', '/api/admin/market/platform-openings')).json());
  const published: Record<string, { entryId: string; versionId: string }> = {};
  for (const p of PLUGINS) {
    try {
      const b = builds.find((x) => x.fixture === p.fixture)!;
      // The published version of this package and version wins (a rebuilt fixture may differ in its hash), then the hash.
      const all = (await (await admin('GET', '/api/platform/market/versions')).json()) as { versionId: string; entryId: string; sha256: string; packageName: string; version: string; state: string }[];
      const listed = all.find((x) => x.packageName === b.root.name && x.version === b.root.version && x.state === 'published') ?? all.find((x) => x.sha256 === b.sha256);
      let ids: { versionId: string; entryId: string };
      if (listed !== undefined) ids = listed;
      else {
        const q = new URLSearchParams({ expectSha256: b.sha256, reviewerId: reviewer.id, entry: JSON.stringify({ packageName: b.root.name, title: p.title, description: p.description }) });
        const imp = await admin('POST', `/api/platform/market/imports?${q}`, b.bytes, 'application/octet-stream');
        if (![200, 201].includes(imp.status)) throw new Error(`导入 ${imp.status} ${(await imp.text()).slice(0, 200)}`);
        ids = (await imp.json()) as typeof ids;
      }
      let meta = { state: 'checking', rejectCode: null as string | null, reviewerId: null as string | null };
      for (let i = 0; i < 150 && meta.state === 'checking'; i++) {
        meta = ((await (await admin('GET', `/api/platform/market/versions/${ids.versionId}`)).json()) as { meta: typeof meta }).meta;
        if (meta.state === 'checking') await sleep(2000);
      }
      if (meta.state === 'pending-review') {
        if (meta.reviewerId !== reviewer.id) await admin('POST', `/api/platform/market/versions/${ids.versionId}/reviewer`, { reviewerId: reviewer.id });
        const d = await rev('POST', `/api/platform/market/versions/${ids.versionId}/decision`, { decision: 'approve', archiveSha256: (ids as { sha256?: string }).sha256 ?? b.sha256 });
        if (d.status !== 204) throw new Error(`批准 ${d.status} ${(await d.text()).slice(0, 200)}`);
      } else if (meta.state !== 'published') throw new Error(`入库结果 ${meta.state} ${meta.rejectCode ?? ''}`);
      if (!(await openings()).includes(ids.entryId)) await admin('POST', '/api/admin/market/platform-openings', { entryId: ids.entryId });
      published[p.fixture] = { entryId: ids.entryId, versionId: ids.versionId };
      log(`平台市场已发布并开放：${p.title}`);
    } catch (error) {
      log(`插件 ${p.title} 未就绪：${(error as Error).message}`);
    }
  }

  // A packed plugin archive: imported (unless the market has it), reviewed by `reviewer`, opened for the tenant.
  const publishArchive = async (bytes: Buffer, sha256: string, packageName: string, title: string, description: string, exemptSamples?: string): Promise<void> => {
    let ids = ((await (await admin('GET', '/api/platform/market/versions')).json()) as { versionId: string; entryId: string; sha256: string }[]).find((x) => x.sha256 === sha256);
    if (ids === undefined) {
      const q = new URLSearchParams({ expectSha256: sha256, reviewerId: reviewer.id, entry: JSON.stringify({ packageName, title, description }) });
      const imp = await admin('POST', `/api/platform/market/imports?${q}`, bytes, 'application/octet-stream');
      if (![200, 201].includes(imp.status)) throw new Error(`导入 ${imp.status} ${(await imp.text()).slice(0, 200)}`);
      ids = { ...((await imp.json()) as { versionId: string; entryId: string }), sha256 };
    }
    let meta = { state: 'checking', rejectCode: null as string | null, reviewerId: null as string | null };
    const waitChecked = async () => {
      for (let i = 0; i < 150 && meta.state === 'checking'; i++) {
        meta = ((await (await admin('GET', `/api/platform/market/versions/${ids!.versionId}`)).json()) as { meta: typeof meta }).meta;
        if (meta.state === 'checking') await sleep(2000);
      }
    };
    await waitChecked();
    // Rejected by an earlier intake (e.g. sample files before the NFR-SEC-010 revision, or an icon attribute before the
    // allowlist accepted it, or a config field named `name` before spec 050's 2026-11-28 revision): recheck once with the
    // current intake rules.
    if (meta.state === 'rejected' && (meta.rejectCode === 'icon-unsafe' || meta.rejectCode === 'kernel-package-row' || (meta.rejectCode === 'sensitive-root' && exemptSamples !== undefined))) {
      const rc = await admin('POST', `/api/platform/market/versions/${ids.versionId}/recheck`, {});
      if (![200, 204].includes(rc.status)) throw new Error(`重新入库 ${rc.status} ${(await rc.text()).slice(0, 200)}`);
      meta.state = 'checking';
      await waitChecked();
    }
    // The plugin's own published synthetic sample files hit the sensitive-data rules: the platform admin exempts exactly
    // those content hits of this root package (NFR-SEC-010 revision 2026-11-26, pending the user's confirmation), then rechecks.
    if (meta.state === 'needs-decision' && exemptSamples !== undefined) {
      const reqs = (await (await admin('GET', '/api/platform/market/package-requests')).json()) as { kind: string; name: string; version: string; integrity: string; detail: { findings?: { location: string }[] } }[];
      for (const q of reqs.filter((x) => x.kind === 'sensitive-exemption' && x.name === packageName && (x.detail.findings ?? []).every((f) => f.location === 'content'))) {
        const d = await admin('POST', '/api/platform/market/package-decisions', { kind: q.kind, name: q.name, version: q.version, integrity: q.integrity, detail: q.detail, reason: exemptSamples });
        if (![201, 409].includes(d.status)) throw new Error(`豁免 ${d.status} ${(await d.text()).slice(0, 200)}`);
      }
      const rc = await admin('POST', `/api/platform/market/versions/${ids.versionId}/recheck`, {});
      if (![200, 204].includes(rc.status)) throw new Error(`重新入库 ${rc.status} ${(await rc.text()).slice(0, 200)}`);
      meta.state = 'checking';
      await waitChecked();
    }
    if (meta.state === 'pending-review') {
      if (meta.reviewerId !== reviewer.id) await admin('POST', `/api/platform/market/versions/${ids.versionId}/reviewer`, { reviewerId: reviewer.id });
      const d = await rev('POST', `/api/platform/market/versions/${ids.versionId}/decision`, { decision: 'approve', archiveSha256: sha256 });
      if (d.status !== 204) throw new Error(`批准 ${d.status} ${(await d.text()).slice(0, 200)}`);
    } else if (meta.state !== 'published') throw new Error(`入库结果 ${meta.state} ${meta.rejectCode ?? ''}`);
    if (!(await openings()).includes(ids.entryId)) await admin('POST', '/api/admin/market/platform-openings', { entryId: ids.entryId });
    log(`平台市场已发布并开放：${title}`);
  };

  // The community plugin app (packed from the downloaded directory, reviewed and opened like the fixtures).
  const extArg = process.argv.indexOf('--ext');
  const extDir = resolve(extArg === -1 ? EXT_APP.dir : process.argv[extArg + 1]!);
  if (existsSync(extDir)) {
    try {
      const root = packDir(extDir);
      const { bytes, sha256 } = archiveBytes(root, []);
      await publishArchive(bytes, sha256, root.name, EXT_APP.title, EXT_APP.description);
    } catch (error) {
      log(`社区插件 ${EXT_APP.title} 未就绪：${(error as Error).message}`);
    }
  } else log(`没有社区插件目录 ${extDir}，跳过 ${EXT_APP.title}`);

  // DSH plugins published on npm (the user's own): packed from the registry (spec 041, the same as
  // `pnpm plugin-archive:pack`; the download is data only, never executed here) with its public registry record, cached
  // under NPM_APP_CACHE so a rerun needs no network.
  for (const app of NPM_APPS) {
    try {
      const { bytes, sha256, records: appRecords, registry } = await packCached(app.spec);
      await admin('POST', '/api/platform/market/registry-records', { registry, records: appRecords });
      await publishArchive(bytes, sha256, parseSpec(app.spec).name, app.title, app.description, app.exemptReason ?? '插件作者随包发布的示例数据文件（README 声明为程序生成的虚构数据）；只豁免该版本文件内容中的命中');
    } catch (error) {
      log(`npm 插件 ${app.title} 未就绪：${(error as Error).message}`);
    }
  }

  // Plugin apps at tenant scope: every member of every space gets them (their next new session recomposes the instance).
  const versions = (await (await admin('GET', '/api/platform/market/versions')).json()) as { versionId: string; entryId: string; packageName: string; entryTitle: string; state: string; createdAt: string }[];
  const tenantInstalls = ((await (await admin('GET', '/api/admin/market/installs?scope=tenant')).json()) as { installs: { packageName: string }[] }).installs;
  for (const pkg of TENANT_APPS) {
    const latest = versions.filter((x) => x.packageName === pkg && x.state === 'published').toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (latest === undefined) { log(`平台市场没有已发布的 ${pkg}，未装到租户`); continue; }
    if (tenantInstalls.some((i) => i.packageName === pkg)) continue;
    const r = await admin('POST', '/api/market/installs', { scope: 'tenant', source: 'platform', entryId: latest.entryId, versionId: latest.versionId });
    log(r.status === 201 ? `已装到全租户：${latest.entryTitle}` : `装到全租户失败 ${latest.entryTitle}：${r.status} ${(await r.text()).slice(0, 160)}`);
  }

  // Data plugin: the platform sample (import, review, opening; smoke may have done it), installed in 演示内科.
  const sample = builds.find((b) => b.root.name === SAMPLES.stdio.pkg)!;
  const samplePublished = ((await (await admin('GET', '/api/platform/market/versions')).json()) as { sha256: string; state: string }[]).some((x) => x.sha256 === sample.sha256 && x.state === 'published');
  // Only when the sample is not in the market yet (it then also gets a smoke space and install, used as the fallback).
  let smoke: { installId: string; spaceId: string } | undefined = samplePublished ? undefined : await ensureInstalled(base, env, admin);
  const dps = (await (await admin('GET', '/api/admin/data-plugins')).json()) as { installId: string; archiveSha256: string; scope: string; spaceId?: string }[];
  let installId = dps.find((x) => x.archiveSha256 === sample.sha256 && x.spaceId === spaceId)?.installId;
  if (installId === undefined) {
    const ver = ((await (await admin('GET', '/api/platform/market/versions')).json()) as { versionId: string; entryId: string; sha256: string }[]).find((x) => x.sha256 === sample.sha256)!;
    const ins = await admin('POST', '/api/market/installs', { scope: 'space', spaceId, source: 'platform', entryId: ver.entryId, versionId: ver.versionId });
    if (ins.status === 201) installId = ((await ins.json()) as { installId: string }).installId;
    else log(`数据插件装到 ${SPACE} 失败（${ins.status} ${(await ins.text()).slice(0, 160)}），改用冒烟空间`);
  }
  let fallback = false;
  if (installId === undefined) {
    smoke ??= await ensureInstalled(base, env, admin);
    fallback = true;
    installId = smoke.installId;
    await admin('PUT', `/api/admin/spaces/${smoke.spaceId}/members/${doctor.id}`, { roles: ['member'] });
    await ensureConfigured(admin, me.tenantId, installId);
  } else {
    // One credential reference per install: this install's own references, written through the console API (write-only;
    // the synthetic source accounts of the stack, from the local custody copy).
    const refs = { pg: 'demo-synth-pg-ro', fhir: 'demo-synth-fhir-token' };
    for (const [ref, value] of [[refs.pg, env.SYNTH_PG_RO_PASSWORD], [refs.fhir, env.SYNTH_FHIR_TOKEN]] as const) {
      const w = await admin('PUT', `/api/admin/data-credentials/${ref}`, { value });
      if (w.status !== 204) throw new Error(`凭据 ${ref}：${w.status} ${(await w.text()).slice(0, 160)}`);
    }
    await ensureConfigured(admin, me.tenantId, installId, { ...SAMPLES.stdio, refs });
  }
  log(`合成数据插件已安装、凭据已写入并绑定、工具已确认（${SPACE}）`);

  // The doctor's own plugin.
  const doctorCookie = await loginCookie(base, tenantCode, 'doctor', doctor.password);
  const doc = caller(base, doctorCookie);
  // Spec 056 package C: two synthetic memory candidates and a confirmed space memory (never fatal).
  await seedMemoryDemo(admin, doc, spaceId, log).catch((e: unknown) => log(`演示记忆未就绪：${(e as Error).message}`));
  // Spec 056 package D: a synthetic evaluation set with a run, a doctor's feedback and an artifact awaiting review (never fatal).
  await seedQualityDemo({ base, adminCookie, doctorCookie }, log).catch((e: unknown) => log(`评测与产物演示未就绪：${(e as Error).message}`));
  const mine = published[DOCTOR_PLUGIN];
  if (mine !== undefined) {
    const installs = JSON.stringify(await (await doc('GET', '/api/market/installs')).json());
    if (!installs.includes(mine.entryId)) {
      let r = await doc('POST', '/api/market/installs', { scope: 'member', source: 'platform', ...mine });
      if (r.status !== 201) r = await doc('POST', '/api/market/installs', { scope: 'member', spaceId, source: 'platform', ...mine });
      // 409 package-name-installed: already installed (an earlier run).
      if (r.status === 201) log('已为医生安装 工作台示例插件');
      else if (r.status !== 409) log(`医生安装插件失败：${r.status} ${(await r.text()).slice(0, 160)}`);
    }
  }

  // One doctor session with a data query (history is not empty).
  if (!process.argv.includes('--no-session')) {
    const created = await doc('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    if (created.status !== 201) log(`示例会话未创建：${created.status} ${(await created.text()).slice(0, 160)}`);
    else {
      const s = (await created.json()) as { id: string };
      const docCookie = await loginCookie(base, tenantCode, 'doctor', doctor.password);
      await doc('POST', `/api/sessions/${s.id}/messages`, { text: '查看 W1 病区的合成患者列表 [[call:mcp__synth__list_ward_patients {"ward":"W1"}]]' });
      const events = await untilTurnEnd(base, docCookie, s.id, 300_000);
      log(events.includes('event: turn.end') ? '医生的示例会话已得到回复' : '医生的示例会话未在 5 分钟内结束');
    }
  }
  if (fallback) log('数据插件用的是冒烟空间，未清理冒烟遗留');
  else {
    const n = await cleanSmokeLeftovers(admin);
    if (n.spaces + n.members > 0) log(`已停用冒烟遗留：空间 ${n.spaces} 个、成员 ${n.members} 个（卸载数据插件 ${n.installs} 个）`);
  }
  log('完成');
}

main().catch((error: unknown) => {
  console.error(`演示数据失败：${(error as Error).message}`);
  process.exit(1);
});
