// Spec 045 T005 (AC14, design 2.6 second table): every write the console can trigger goes through an existing interface
// that writes its own audit row; this summary calls them and checks the row lands in the expected category (or, for
// types outside the four categories, is found by type prefix). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { categoryOf } from '@guling/core';
import { dataStack, type DataStack } from './data-stack.ts';
import { archiveOf, sha256, skillPlugin } from './market-stack.ts';

let s: DataStack;
let since: string;
beforeAll(async () => {
  s = await dataStack('acau');
  since = new Date(Date.now() - 1000).toISOString();
}, 300_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const ok = async (r: Promise<{ statusCode: number; body: string }>, status: number) => {
  const x = await r;
  expect(x.statusCode, x.body).toBe(status);
  return x;
};
/** The audit row of `type` exists since the suite started, found through the console's own search (as the platform admin). */
async function expectAudit(type: string, category: string | null) {
  const q = category === null ? `type=${encodeURIComponent(type)}` : `type=${encodeURIComponent(type)}&category=${category}`;
  const r = await s.req('GET', `/api/admin/audit?limit=100&from=${encodeURIComponent(since)}&${q}`, s.cookies.p1!);
  expect(r.statusCode, r.body).toBe(200);
  expect((r.json() as { type: string }[]).some((x) => x.type === type), `${type} in ${category ?? 'type prefix'}`).toBe(true);
  expect(categoryOf(type) ?? null).toBe(category);
}

describe('AC14 控制台写操作的审计与类别', () => {
  it('REQ-CH-009 控制台的每种写操作都写入审计并落在对应类别', async () => {
    // Space switches (spec 007 putSpaceConfig): `space.config`, outside the four categories.
    const cfg = (await s.req('GET', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.ta1!)).json() as { revision: number; config: Record<string, unknown> };
    await ok(s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.owner!, { revision: cfg.revision, config: { ...cfg.config, allowMemberPluginInstalls: false } }), 200);
    await expectAudit('space.config', null);

    // Tenant market: entry, upload, reviewer change, decision, withdraw (plain and security), promotion.
    const name = `@acau/t-${uniq()}`;
    const eid = JSON.parse((await ok(s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成插件', description: '' }), 201)).body).entryId as string;
    await expectAudit('market.entry-created', 'market');
    const up = await ok(s.upload(`/api/admin/market/entries/${eid}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name))), 201);
    const v = JSON.parse(up.body) as { versionId: string; sha256: string };
    await expectAudit('market.version-submitted', 'market');
    await ok(s.req('POST', `/api/admin/market/versions/${v.versionId}/reviewer`, s.cookies.ta1!, { reviewerId: s.members.p2 }), 204);
    await ok(s.req('POST', `/api/admin/market/versions/${v.versionId}/reviewer`, s.cookies.ta1!, { reviewerId: s.members.ta2 }), 204);
    await expectAudit('market.reviewer-changed', 'market');
    await s.intakeAll();
    await ok(s.req('POST', `/api/admin/market/versions/${v.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: v.sha256 }), 204);
    await expectAudit('market.version-decided', 'market');
    await ok(s.req('POST', `/api/admin/market/versions/${v.versionId}/promote`, s.cookies.ta1!, { consent: true, attribution: 'neutral' }), 201);
    await expectAudit('market.promotion-consented', 'market');

    // Installs (DSH plugins): create, update preview is not audited, disable / enable, remove — category plugin.
    const name2 = `@acau/i-${uniq()}`;
    const e2 = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name2, title: '合成插件', description: '' })).json().entryId as string;
    const v2 = (await s.upload(`/api/admin/market/entries/${e2}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name2)))).json() as { versionId: string; sha256: string };
    await s.intakeAll();
    await ok(s.req('POST', `/api/admin/market/versions/${v2.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: v2.sha256 }), 204);
    const v3 = (await s.upload(`/api/admin/market/entries/${e2}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name2, '1.1.0')))).json() as { versionId: string; sha256: string };
    await s.intakeAll();
    await ok(s.req('POST', `/api/admin/market/versions/${v3.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: v3.sha256 }), 204);
    const inst = (await ok(s.req('POST', '/api/market/installs', s.cookies.owner!, { scope: 'space', spaceId: s.spaceId, source: 'tenant', entryId: e2, versionId: v2.versionId }), 201));
    const installId = JSON.parse(inst.body).installId as string;
    await expectAudit('market.install-created', 'plugin');
    await ok(s.req('PATCH', `/api/market/installs/${installId}`, s.cookies.owner!, { versionId: v3.versionId }), 200);
    await expectAudit('market.install-updated', 'plugin');
    const dis = await ok(s.req('POST', '/api/market/disables', s.cookies.owner!, { scope: 'space', spaceId: s.spaceId, packageName: name2 }), 201);
    await expectAudit('market.install-disabled', 'plugin');
    await ok(s.req('DELETE', `/api/market/disables/${JSON.parse(dis.body).id}`, s.cookies.owner!), 204);
    await expectAudit('market.install-enabled', 'plugin');
    await ok(s.req('DELETE', `/api/market/installs/${installId}`, s.cookies.owner!), 200);
    await expectAudit('market.install-removed', 'plugin');
    await ok(s.req('POST', `/api/admin/market/versions/${v3.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成撤回', security: false }), 204);
    await expectAudit('market.version-withdrawn', 'market');
    await ok(s.req('POST', `/api/admin/market/versions/${v2.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true }), 204);
    await expectAudit('market.revocation-escalated', 'market');

    // Platform openings (single, open-all, close).
    const pname = `@acau/p-${uniq()}`;
    const bytes = archiveOf(skillPlugin(pname));
    const imp = JSON.parse((await ok(s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: pname, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, bytes), 201)).body) as { versionId: string; entryId: string; sha256: string };
    await s.intakeAll();
    await ok(s.req('POST', `/api/platform/market/versions/${imp.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: imp.sha256 }), 204);
    const op = JSON.parse((await ok(s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: imp.entryId }), 201)).body) as { openingId: string };
    await expectAudit('market.platform-opened', 'market');
    await ok(s.req('DELETE', `/api/admin/market/platform-openings/${op.openingId}`, s.cookies.ta1!), 204);
    await expectAudit('market.platform-closed', 'market');
    const all = JSON.parse((await ok(s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { all: true, confirm: true }), 201)).body) as { openingId: string };
    await expectAudit('market.platform-open-all', 'market');
    await ok(s.req('DELETE', `/api/admin/market/platform-openings/${all.openingId}`, s.cookies.ta1!), 204);

    // Package decisions: create (build approval for a synthetic public triple), revoke; the vulnerability confirmation path
    // is covered by spec 041's isolation tests (`market.package-decision-confirmed`, category market).
    const triple = { name: `@acau/dep-${uniq()}`, version: '1.0.0', integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}` };
    await ok(s.req('POST', '/api/platform/market/registry-records', s.cookies.p1!, { registry: 'https://registry.npmjs.org', records: [triple] }), 200);
    const dec = JSON.parse((await ok(s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { kind: 'build-approval', ...triple, detail: { scripts: ['install'] }, reason: '合成批准理由' }), 201)).body) as { id: string };
    await expectAudit('market.package-decision', 'market');
    await ok(s.req('DELETE', `/api/platform/market/package-decisions/${dec.id}`, s.cookies.p1!), 204);
    await expectAudit('market.package-decision-revoked', 'market');
    expect(categoryOf('market.package-decision-confirmed')).toBe('market');

    // Data plugins: allowlist (target tenant chain), sources, bindings, confirmation, roles, restart.
    const p = await s.publishData({ serverName: 'synth' });
    const dataInstall = await s.installData(p);
    await s.ready(dataInstall);
    await expectAudit('data-allowlist.changed', 'data-plugin');
    await expectAudit('data-source.registered', 'data-plugin');
    await expectAudit('data-binding.changed', 'data-plugin');
    await expectAudit('data-tool.confirmed', 'data-plugin');
    await ok(s.req('PUT', `/api/admin/spaces/${s.spaceId}/data-plugins/${dataInstall}/roles`, s.cookies.ta1!, { ceilingRoles: ['doctor'] }), 200);
    await expectAudit('data-plugin.space-roles', 'data-plugin');
    // Spec 056 P1: a data tool's role whitelist (tenant admins), audited `data-tool.roles`.
    await ok(s.req('PUT', `/api/admin/data-plugins/${dataInstall}/tools/synth/count_by_ward/roles`, s.cookies.ta1!, { roles: ['doctor'] }), 200);
    await expectAudit('data-tool.roles', 'data-plugin');
    await ok(s.req('POST', `/api/admin/data-plugins/${dataInstall}/restart`, s.cookies.ta1!), 202);
    await expectAudit('data-plugin.restarted', 'data-plugin');

    // Personal instance settings: `tenant.personal-settings-changed`, category instance.
    const st = (await s.req('GET', '/api/admin/tenant/personal-instances', s.cookies.ta1!)).json() as Record<string, unknown>;
    await ok(s.req('PUT', '/api/admin/tenant/personal-instances', s.cookies.ta1!, { tenantMax: st.tenantMax ?? null, memberMax: st.memberMax, idleMinutes: st.idleMinutes, diskQuotaMiB: st.diskQuotaMiB ?? null }), 200);
    await expectAudit('tenant.personal-settings-changed', 'instance');
    // Instance stop / restart / workspace reset need a running personal instance (spec 039 / 040 isolation tests); their
    // types are in the instance category.
    for (const t of ['instance.stopped', 'instance.restarted', 'workspace.reset']) expect(categoryOf(t)).toBe('instance');
    // Review trials (spec 043 isolation tests) and connector plugin events (spec 038) are in the plugin category.
    for (const t of ['authoring.trial-added', 'plugin.approved', 'plugin.suspended']) expect(categoryOf(t)).toBe('plugin');
  });
});
