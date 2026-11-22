// Spec 049 AC8 on the running stack (NFR-SEC-008, NFR-SEC-010): a pending platform version tried in its assigned
// reviewer's own authoring instance on the non-production personal host runtime-dsh-pn1 (real gVisor, real intake host,
// real package source). The reviewer R is a platform admin with no tenant role, an ordinary member of one space in the
// demo tenant, put on the tenant's platform review trial list by the tenant admin. The synthetic platform archive
// `@guling-e2e/platform-review-echo` (one Host tool, one skill, no install script) is repacked with per-run versions, so
// every run imports new archives. Another member O of the same space never obtains the archive, neither in their
// authoring instance (author view through 18082) nor in their personal instance. Synthetic tenants, members and plugins.
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildArchive, packDir } from '../../tools/plugin-fixtures/src/build.ts';
import { vulndbRecord } from '../../tools/stack/src/market-checks.ts';
import { adminLogin, api, base, member, owner, waitFor } from '../market/harness.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';

const ROOT = join(import.meta.dirname, '../..');
const FIXTURE = 'platform-review-echo';
const tag = randomUUID().slice(0, 6);
let admin = '';
let spaceId = '';
let r: { id: string; cookie: string; login: string };
let o: { id: string; cookie: string; login: string };
const seq: Record<string, number> = {};
type Version = { versionId: string; sha256: string; name: string; version: string };
let v1: Version;
let v2: Version;

/** The fixture repacked with a per-run version (a new platform archive hash every run); scratch under `.tmp/`. */
function runArchive(): { bytes: Buffer; sha256: string; name: string; version: string } {
  const version = `1.0.${Date.now() % 1_000_000_000}${Math.floor(Math.random() * 10)}`;
  const dir = join(ROOT, '.tmp', 'e2e-scratch', `${FIXTURE}-${version}`);
  mkdirSync(dir, { recursive: true });
  try {
    cpSync(join(ROOT, 'e2e/fixtures/dsh-plugins', FIXTURE), dir, { recursive: true });
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pj, version }, null, 2));
    const b = buildArchive(FIXTURE, packDir(dir), []);
    return { bytes: b.bytes, sha256: b.sha256, name: b.root.name, version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Platform import by the demo admin (a platform admin) with reviewer R; the version stays pending review. */
async function importPending(): Promise<Version> {
  const a = runArchive();
  const q = new URLSearchParams({ expectSha256: a.sha256, reviewerId: r.id, entry: JSON.stringify({ packageName: a.name, title: `平台审核试用（合成）${tag}`, description: '合成：平台审核试用' }) });
  const imp = await api(admin, 'POST', `/api/platform/market/imports?${q}`, a.bytes, 'application/octet-stream');
  if (imp.status !== 201 && imp.status !== 200) throw new Error(`import: ${imp.status} ${JSON.stringify(imp.json)}`);
  const versionId = imp.json.versionId as string;
  const meta = await waitFor('platform intake', async () => {
    const m = (await api(admin, 'GET', `/api/platform/market/versions/${versionId}`)).json.meta as { state: string; rejectCode: string | null } | undefined;
    return m === undefined || m.state === 'checking' ? undefined : m;
  }, 300_000);
  if (meta.state !== 'pending-review') throw new Error(`platform intake: ${meta.state} ${meta.rejectCode}`);
  return { versionId, sha256: a.sha256, name: a.name, version: a.version };
}

/** The tenant's platform review trial list, set by the demo admin (tenant admin). */
async function setList(list: string[]): Promise<void> {
  const cur = (await api(admin, 'GET', '/api/admin/tenant/personal-instances')).json as Record<string, unknown>;
  const { platformReviewTrialMembers: _old, ...rest } = cur;
  const p = await api(admin, 'PUT', '/api/admin/tenant/personal-instances', { ...rest, platformReviewTrialMembers: list });
  if (p.status !== 200) throw new Error(`personal settings: ${p.status} ${JSON.stringify(p.json)}`);
}

const trial = (cookie: string, versionId: string) => api(cookie, 'POST', '/api/authoring/review-trials', { spaceId, versionId, source: 'platform' });

/** One turn; kernel permission cards of the session are answered `allow-once` meanwhile. Returns the raw SSE text. */
async function turn(cookie: string, sessionId: string, text: string): Promise<string> {
  const posted = await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  if (posted.status >= 300) throw new Error(`message: ${posted.status}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 240_000);
  const approving = { on: true };
  const approver = (async () => {
    while (approving.on) {
      const list = (await api(cookie, 'GET', '/api/approvals')).json as unknown as { id: string; sessionId: string; kind: string; status: string }[];
      for (const x of Array.isArray(list) ? list : []) if (x.sessionId === sessionId && x.kind === 'kernel-permission' && x.status === 'pending') await api(cookie, 'POST', `/api/approvals/${x.id}/decision`, { action: 'allow-once' });
      await new Promise((res) => setTimeout(res, 500));
    }
  })();
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events?after=${seq[sessionId] ?? 0}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let out = '';
    while (!/event: turn\.(end|failed)/.test(out)) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    const ids = [...out.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    if (ids.length > 0) seq[sessionId] = Math.max(...ids);
    ctrl.abort();
    return out;
  } finally {
    clearTimeout(timer);
    approving.on = false;
    await approver;
  }
}
const bash = (command: string) => `[[call:bash ${JSON.stringify({ command, description: '平台审核试用隔离测试（合成）', sandbox_permissions: 'danger-full-access', justification: '合成隔离测试' })}]]`;
const marker = (out: string, t: string) => {
  const m = new RegExp(`${t}:([A-Za-z0-9+/=]+):${t}`).exec(out.replaceAll('\\n', '\n'));
  return m === null ? undefined : Buffer.from(m[1]!, 'base64').toString('utf8');
};

/** Probes `name` through the instance's author view: pnpm view (exit status) and a raw request on 18082 (status). */
const probe = (name: string) => bash(`pnpm view ${name} version --fetch-retries=0 > /dev/null 2>&1; echo PV:$(echo $? | base64):PV; node -e "fetch('http://127.0.0.1:18082/'+encodeURIComponent('${name}').replace('%40','@')).then(r=>console.log('RAW:'+Buffer.from(String(r.status)).toString('base64')+':RAW')).catch(e=>console.log('RAW:'+Buffer.from('error').toString('base64')+':RAW'))"`);

/** The member's authoring instance in the test space (id, status). */
async function authoringInstance(memberId: string): Promise<{ id: string; status: string } | undefined> {
  return (await owner.withOwner((tx) => tx.query<{ id: string; status: string }>(
    "select id, status from kernel_instances where member_id = $1 and space_id = $2 and instance_class = 'authoring' order by started_at desc limit 1", [memberId, spaceId]))).rows[0];
}
/** The latest finished preparation of `instanceId` started at or after `since` (ms). */
const latestPrep = async (instanceId: string, since: number) => (await owner.withOwner((tx) => tx.query<{ id: string; generation: number; outcome: string; plugins: { sha256?: string }[] }>(
  "select id, generation, outcome, plugins from profile_preparations where instance_id = $1 and outcome <> 'preparing' and started_at >= to_timestamp($2 / 1000.0) order by started_at desc limit 1", [instanceId, since - 1000]))).rows[0];
const holds = (p: { plugins: { sha256?: string }[] }, sha: string) => (p.plugins ?? []).some((x) => x.sha256 === sha);

/** A new authoring session of `cookie` in the space once the instance accepts it (a restart refuses with 503 meanwhile). */
async function newSession(cookie: string): Promise<{ sessionId: string; instanceId: string }> {
  const s = await waitFor('authoring session', async () => {
    const x = await api(cookie, 'POST', '/api/authoring/sessions', { spaceId });
    return x.status === 201 ? x : undefined;
  }, 300_000);
  return { sessionId: s.json.sessionId as string, instanceId: s.json.instanceId as string };
}

/** R's authoring instance reaches a ready state on a generation (started after `since`) that holds / lacks `sha`. */
async function generation(since: number, sha: string, held: boolean): Promise<{ instanceId: string; generation: number }> {
  return waitFor(`generation ${held ? 'with' : 'without'} ${sha.slice(0, 8)}`, async () => {
    const inst = await authoringInstance(r.id);
    if (inst === undefined) return undefined;
    const p = await latestPrep(inst.id, since);
    if (p === undefined) return undefined;
    if (p.outcome !== 'ok') throw new Error(`preparation ${p.id}: ${p.outcome}`);
    return holds(p, sha) === held && inst.status === 'ready' ? { instanceId: inst.id, generation: p.generation } : undefined;
  }, 420_000);
}

beforeAll(async () => {
  admin = await adminLogin();
  const sp = await api(admin, 'POST', '/api/admin/spaces', { name: `平台审核试用（合成）${tag}` });
  spaceId = sp.json.id as string;
  const kernel = (JSON.parse(readFileSync(join(ROOT, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;
  await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/kernel`, { kernelVersion: kernel });
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database (MARKET_VULNDB_DIR)');
  await api(admin, 'POST', '/api/platform/market/vulndb-imports', rec);
  // R: a platform admin without any tenant role (recorded in the run record before the grant); O: an ordinary member.
  r = await member(admin, { platformAdmin: true });
  o = await member(admin);
  for (const m of [r, o]) await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${m.id}`, { roles: ['member'] });
  await setList([]);
  v1 = await importPending();
  v2 = await importPending();
}, 900_000);

afterAll(async () => {
  try {
    await setList([]);
    for (const v of [v1, v2]) if (v !== undefined) await api(r.cookie, 'POST', `/api/platform/market/versions/${v.versionId}/decision`, { decision: 'return', archiveSha256: v.sha256, comment: '合成：测试结束退回' });
  } finally {
    await dropMemberInstances(owner, [r?.id, o?.id].filter(Boolean) as string[], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
    await owner.close();
  }
}, 300_000);

describe('规格 049 AC8 完整栈隔离', () => {
  it('REQ-PLG-004 不在所属租户同意名单中时平台审核试用被拒，移出名单后实例立即停止（第一部分：名单为空即拒绝）', async () => {
    const t = await trial(r.cookie, v1.versionId);
    expect(t.status, JSON.stringify(t.json)).toBe(409);
    expect(t.json.code).toBe('review-trial-not-allowed');
    expect((await owner.withOwner((tx) => tx.query("select 1 from authoring_trials where member_id = $1 and origin = 'review'", [r.id]))).rows).toEqual([]);
  });

  it('REQ-PLG-004 平台审核人在创作实例中调用待审平台版本的工具', async () => {
    await setList([r.id]);
    const since = Date.now();
    const t = await trial(r.cookie, v1.versionId);
    expect(t.status, JSON.stringify(t.json)).toBe(202);
    expect(t.json).toMatchObject({ origin: 'review', reviewSource: 'platform' });
    const first = await newSession(r.cookie);
    await generation(since, v1.sha256, true);
    const s = (await authoringInstance(r.id))!.id === first.instanceId ? first : await newSession(r.cookie);
    let out = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        out = await turn(r.cookie, s.sessionId, `ECHO-${tag} [[call:*review_echo {"text":"r1-${tag}"}]]`);
        break;
      } catch (error) {
        if (!/message: (503|409)/.test(String(error))) throw error;
        Object.assign(s, await newSession(r.cookie));
      }
    }
    expect(out).toContain(`REVIEW-ECHO:r1-${tag}`);
    // The reviewer returns the version: the instance restarts at once on a generation without it; the tool is gone.
    const returned = Date.now();
    const d = await api(r.cookie, 'POST', `/api/platform/market/versions/${v1.versionId}/decision`, { decision: 'return', archiveSha256: v1.sha256, comment: '合成：退回' });
    expect(d.status, JSON.stringify(d.json)).toBe(204);
    await generation(returned, v1.sha256, false);
    const after = await newSession(r.cookie);
    const gone = await turn(r.cookie, after.sessionId, `GONE-${tag} [[call:*review_echo {"text":"r2-${tag}"}]]`);
    expect(gone).not.toContain(`REVIEW-ECHO:r2-${tag}`);
  }, 1_500_000);

  it('NFR-SEC-008 平台待审归档不能经同租户其他成员的创作实例或个人实例取得', async () => {
    const since = Date.now();
    const t = await trial(r.cookie, v2.versionId);
    expect(t.status, JSON.stringify(t.json)).toBe(202);
    await newSession(r.cookie).catch(() => undefined);
    const held = await generation(since, v2.sha256, true);
    // Positive control: the archive is in R's own preparation; R's author view (pnpm view through 18082) never holds it.
    const rs = await newSession(r.cookie);
    const own = await turn(r.cookie, rs.sessionId, `OWNVIEW-${tag} ${probe(v2.name)}`);
    expect(marker(own, 'PV')?.trim(), own.slice(-1500)).not.toBe('0');
    expect(marker(own, 'RAW')).toBe('404');
    // O's authoring instance: the author view through 18082 does not hold it, the package source refuses the raw request.
    const os = await newSession(o.cookie);
    const other = await turn(o.cookie, os.sessionId, `OTHERVIEW-${tag} ${probe(v2.name)}`);
    expect(marker(other, 'PV')?.trim(), other.slice(-1500)).not.toBe('0');
    expect(marker(other, 'RAW')).toBe('404');
    // O's personal instance: its preparation view never holds the archive either (database authorization of the view).
    const ps = await waitFor('O personal session', async () => {
      const x = await api(o.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      return x.status === 201 ? x : undefined;
    }, 300_000);
    const personal = (await owner.withOwner((tx) => tx.query<{ id: string; host_id: string }>(
      "select id, host_id from kernel_instances where member_id = $1 and space_id = $2 and instance_class = 'personal' order by started_at desc limit 1", [o.id, spaceId]))).rows[0];
    expect(personal, JSON.stringify(ps.json)).toBeDefined();
    const authoringO = (await authoringInstance(o.id))!;
    for (const [inst, host] of [[personal!.id, personal!.host_id], [authoringO.id, 'runtime-dsh-pn1']] as const) {
      const gens = (await owner.withOwner((tx) => tx.query<{ generation: number }>('select distinct generation from profile_preparations where instance_id = $1', [inst]))).rows.map((x) => x.generation);
      for (const g of [...gens, held.generation]) {
        const rows = (await owner.withOwner((tx) => tx.query<{ visible: boolean }>('select visible from pkgsrc_archive_index($1, $2, $3, $4)', [inst, host, g, v2.sha256]))).rows;
        expect(rows.filter((x) => x.visible), `${inst} generation ${g}`).toEqual([]);
      }
      // No preparation of O's instances ever held the archive.
      const preps = (await owner.withOwner((tx) => tx.query('select 1 from profile_preparations where instance_id = $1 and plugins @> $2::jsonb', [inst, JSON.stringify([{ sha256: v2.sha256 }])]))).rows;
      expect(preps).toEqual([]);
    }
  }, 1_500_000);

  it('REQ-PLG-004 不在所属租户同意名单中时平台审核试用被拒，移出名单后实例立即停止', async () => {
    const inst = (await authoringInstance(r.id))!;
    expect(inst.status).toBe('ready');
    const p = await latestPrep(inst.id, 0);
    expect(holds(p!, v2.sha256)).toBe(true);
    await setList([]);
    await waitFor('R authoring instance stopped', async () => {
      const i = await authoringInstance(r.id);
      return i !== undefined && i.id === inst.id && !['starting', 'ready', 'draining'].includes(i.status) ? i : undefined;
    }, 120_000);
    // The protective audit is written after the stop (and retried when it fails): wait for it.
    await waitFor('authoring.closed audit', async () => {
      const n = (await owner.withOwner((tx) => tx.query<{ n: string }>(
        "select count(*)::text n from audit_events where type = 'authoring.closed' and target = $1 and payload like '%platform-review-consent-removed%'", [inst.id]))).rows[0]!.n;
      return Number(n) >= 1 ? true : undefined;
    }, 120_000);
    const again = await trial(r.cookie, v2.versionId);
    expect(again.status, JSON.stringify(again.json)).toBe(409);
    expect(again.json.code).toBe('review-trial-not-allowed');
  }, 600_000);
});
