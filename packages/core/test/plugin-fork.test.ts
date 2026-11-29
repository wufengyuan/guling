// Spec 053: "修改此插件" — an installed version (the caller's own personal instance's current generation, tenant-visible)
// becomes a draft in a new authoring session: audited first, files checked against the stored list, version bumped, a name
// of its own when the caller is not the entry's author. Synthetic data only.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bumpVersion, bundlePatchPaths, derivedName, renamePatchRows, DomainError, forkContextMessage, packRefuses, PluginForkService, type AuditEvent, type CatalogVersion, type PluginForkPorts, type Principal } from '../src/index.ts';

const P = { tenantId: 't1', memberId: 'm1' } as Principal;
const SHA = 'c'.repeat(64);
const sha = (b: string) => createHash('sha256').update(b).digest('hex');
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'dsh-medical-pipeline', version: '0.1.3', dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } } }),
  // Shaped like the published 0.1.3 bundle patch (synthetic copy).
  'cordis.patch.yml': '- insert:\n    - id: medical-pipeline\n      name: dsh-medical-pipeline\n      config:\n        # Delay before each stage.\n        stageDelayMs: 600\n',
  'client.js': "console.log('panel')",
  'backend/pipeline.py': 'print(1)',
  'samples/records.csv': 'a,b\n1,2\n',
};
const cv = (o: Partial<CatalogVersion> = {}): CatalogVersion => ({
  source: 'platform', entryId: 'e-1', packageName: 'dsh-medical-pipeline', title: '医疗数据治理流水线', description: '', categories: [], labels: [], authorLabel: null, state: 'published',
  sha256: SHA, installSuspended: false, kernelVersions: ['k1'], executable: true, hasSkills: false, skills: [], contentKinds: [], packages: [], versionId: 'v-1', version: '0.1.3',
  referenceRows: {}, readme: null, icon: null, reviewerId: null, decidedAt: null, publishedAt: null, blocked: false, hints: ['dsh-client'], kind: 'dsh', ...o,
});

function rig(o: { catalog?: CatalogVersion; author?: string | null; auditFails?: boolean; tamper?: boolean; cls?: string; sessionMember?: string; installed?: boolean; seedFailsOnce?: boolean } = {}) {
  const audits: AuditEvent[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const delivered: string[] = [];
  const seeds: { target: string; files: { path: string; base64: string }[] }[] = [];
  let created = 0;
  let seedCalls = 0;
  const ports: PluginForkPorts = {
    session: async (p, id) => {
      if (id !== 's-personal') throw new DomainError('not-found', '会话不存在');
      return { id, tenantId: 't1', memberId: o.sessionMember ?? p.memberId, spaceId: 'sp-1', instanceId: 'pi-1', status: 'active', kind: 'standard' };
    },
    instanceClass: () => o.cls ?? 'personal',
    currentArchives: async () => (o.installed === false ? [] : [{ sha256: SHA, name: 'dsh-medical-pipeline' }]),
    catalog: async () => [o.catalog ?? cv()],
    files: async () => Object.entries(FILES).map(([path, c]) => ({ package: 'dsh-medical-pipeline', version: '0.1.3', path, size: c.length, sha256: sha(c) })),
    archive: async () => Buffer.from('archive'),
    readFile: async (_a, _pkg, path) => Buffer.from(o.tamper === true && path === 'client.js' ? 'evil' : FILES[path]!),
    entryAuthor: async () => (o.author === undefined ? undefined : { authorMemberId: o.author }),
    createAuthoring: async () => {
      created++;
      return { sessionId: 's-auth', instanceId: 'ai-1', workingDirectory: '/data/ws/t1/sp-1/m1/authoring' };
    },
    seed: async (_t, _i, target, files) => {
      seedCalls++;
      if (o.seedFailsOnce === true && seedCalls === 1) throw new Error('target-exists');
      seeds.push({ target, files });
    },
    appendEvent: async (_t, _s, type, payload) => void events.push({ type, payload }),
    deliver: async (_t, _s, text) => void delivered.push(text),
    sensitive: (t) => t.includes('13800138000'),
  };
  const svc = new PluginForkService({ ports, audit: { record: async (e) => (o.auditFails === true ? Promise.reject(new Error('down')) : void audits.push(e)) } });
  return { svc, audits, events, delivered, seeds, created: () => created };
}
const settle = (svc: PluginForkService) => Promise.all(svc.tasks);

describe('规格 053 修改此插件', () => {
  it('derived (platform entry): audited first, files checked, package renamed and bumped, CSV left out, context message sent', async () => {
    const r = rig();
    const out = await r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' });
    await settle(r.svc);
    expect(out.mode).toBe('derived');
    expect(out.name).toBe(derivedName('dsh-medical-pipeline', 'm1'));
    expect(out.name).toMatch(/^dsh-medical-pipeline-mod-[0-9a-f]{6}$/);
    expect(out.version).toBe('0.1.4');
    expect(out.basedOn).toMatchObject({ source: 'platform', entryId: 'e-1', versionId: 'v-1', title: '医疗数据治理流水线', version: '0.1.3' });
    expect(r.audits.map((a) => a.type)).toEqual(['authoring.plugin-forked']);
    expect(r.audits[0]!.after).toMatchObject({ mode: 'derived', versionId: 'v-1', archiveSha256: SHA, skipped: 1 });
    expect(r.seeds).toHaveLength(1);
    expect(r.seeds[0]!.target).toBe(`${out.name}-0.1.4`);
    expect(r.seeds[0]!.files.map((f) => f.path).toSorted()).toEqual(['backend/pipeline.py', 'client.js', 'cordis.patch.yml', 'package.json']);
    const pkg = JSON.parse(Buffer.from(r.seeds[0]!.files.find((f) => f.path === 'package.json')!.base64, 'base64').toString()) as { name: string; version: string; dsh: unknown };
    expect(pkg).toMatchObject({ name: out.name, version: '0.1.4', dsh: { client: { platform: 'web' } } });
    // The draft's bundle patch loads the draft's own (renamed) package, never the original (kernel-package-row otherwise).
    const patch = Buffer.from(r.seeds[0]!.files.find((f) => f.path === 'cordis.patch.yml')!.base64, 'base64').toString();
    expect(patch).toBe(FILES['cordis.patch.yml']!.replace('name: dsh-medical-pipeline', `name: ${out.name}`));
    expect(r.delivered[0]).toContain(`已改为加载 ${out.name}`);
    expect(r.events.map((e) => e.payload.state)).toEqual(['seeding', 'ready']);
    expect(r.delivered).toHaveLength(1);
    expect(r.delivered[0]).toContain('医疗数据治理流水线');
    expect(r.delivered[0]).toContain('dsh-medical-pipeline@0.1.3');
    expect(r.delivered[0]).toContain(`/data/ws/t1/sp-1/m1/authoring/${out.name}-0.1.4`);
    expect(r.delivered[0]).toContain('samples/records.csv');
  });

  it('new version when the caller authored the tenant entry: same name, bumped version', async () => {
    const r = rig({ catalog: cv({ source: 'tenant' }), author: 'm1' });
    const out = await r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' });
    await settle(r.svc);
    expect(out).toMatchObject({ mode: 'new-version', name: 'dsh-medical-pipeline', version: '0.1.4' });
    // Same name: the patch is copied unchanged.
    expect(Buffer.from(r.seeds[0]!.files.find((f) => f.path === 'cordis.patch.yml')!.base64, 'base64').toString()).toBe(FILES['cordis.patch.yml']);
    expect(r.delivered[0]).not.toContain('已改为加载');
    // Another member's (or an uploaded, author-less) tenant entry: derived.
    const other = rig({ catalog: cv({ source: 'tenant' }), author: null });
    expect((await other.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' })).mode).toBe('derived');
  });

  it('only an installed, visible version of the caller\'s own personal instance (tenant-scoped); nothing created otherwise', async () => {
    const cases = [
      rig({ installed: false }),
      rig({ catalog: cv({ state: 'revoked' }) }),
      rig({ catalog: cv({ blocked: true }) }),
      rig({ cls: 'authoring' }),
      rig({ sessionMember: 'm2' }),
    ];
    for (const r of cases) {
      await expect(r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' })).rejects.toMatchObject({ publicCode: 'plugin-not-installed' });
      expect(r.created()).toBe(0);
      expect(r.audits).toHaveLength(0);
    }
    const r = rig();
    await expect(r.svc.fork(P, { sessionId: 'someone-elses', packageName: 'dsh-medical-pipeline' })).rejects.toMatchObject({ publicCode: 'plugin-not-installed' });
    await expect(r.svc.fork({ ...P, tenantId: 't2' } as Principal, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' })).rejects.toMatchObject({ publicCode: 'plugin-not-installed' });
  });

  it('audit failure refuses before any session is created', async () => {
    const r = rig({ auditFails: true });
    await expect(r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(r.created()).toBe(0);
  });

  it('a file that differs from the stored list is never written (failed event, no message)', async () => {
    const r = rig({ tamper: true });
    await r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' });
    await settle(r.svc);
    expect(r.seeds).toHaveLength(0);
    expect(r.delivered).toHaveLength(0);
    expect(r.events.at(-1)!.payload).toMatchObject({ state: 'failed', reason: '插件文件校验失败' });
  });

  it('an existing directory gets a fresh name', async () => {
    const r = rig({ seedFailsOnce: true });
    const out = await r.svc.fork(P, { sessionId: 's-personal', packageName: 'dsh-medical-pipeline' });
    await settle(r.svc);
    expect(r.seeds[0]!.target).toMatch(new RegExp(`^${out.name}-0\\.1\\.4-[0-9a-f]{4}$`));
    expect(r.events.at(-1)!.payload).toMatchObject({ state: 'ready', path: r.seeds[0]!.target });
  });

  it('renamePatchRows: only whole `name:` values equal to the old package (quoted, subpath, comment) are renamed', () => {
    const text = [
      '- insert:',
      '    - id: a',
      '      name: p',
      "    - id: b",
      "      name: 'p/client'  # the client half",
      '    - name: "p"',
      '      config:',
      '        name: p-other',
      '        title: p',
      '    - id: c',
      '      name: other/p',
      '      name2: p',
      '',
    ].join('\n');
    const r = renamePatchRows(text, 'p', 'p-mod-abc123');
    expect(r.renamed).toBe(3);
    expect(r.text.split('\n')).toEqual([
      '- insert:',
      '    - id: a',
      '      name: p-mod-abc123',
      "    - id: b",
      "      name: 'p-mod-abc123/client'  # the client half",
      '    - name: "p-mod-abc123"',
      '      config:',
      '        name: p-other',
      '        title: p',
      '    - id: c',
      '      name: other/p',
      '      name2: p',
      '',
    ]);
    expect(renamePatchRows('name: @s/p\r\n', '@s/p', '@s/p-mod-1').text).toBe('name: @s/p-mod-1\r\n');
    expect(renamePatchRows('name: p.x\n', 'p', 'q').renamed).toBe(0);
    expect(bundlePatchPaths({ dsh: { bundle: { patch: './cordis.patch.yml' } } })).toEqual(['cordis.patch.yml']);
    expect(bundlePatchPaths({ dsh: { bundle: { patch: ['a.yml', '../x.yml', '/abs.yml', 'index.js', 'sub/b.yaml'] } } })).toEqual(['a.yml', 'sub/b.yaml']);
    expect(bundlePatchPaths({})).toEqual([]);
  });

  it('helpers', () => {
    expect(bumpVersion('1.2.3')).toBe('1.2.4');
    expect(bumpVersion('1.2.3-beta.1')).toBe('1.2.4');
    expect(bumpVersion('x')).toBe('1.0.0');
    expect(derivedName('@s/p', 'm1')).toMatch(/^@s\/p-mod-[0-9a-f]{6}$/);
    expect(derivedName(derivedName('p', 'm1'), 'm1')).toBe(derivedName('p', 'm1'));
    expect(packRefuses('samples/a.CSV')).toBe(true);
    expect(packRefuses('.env.local')).toBe(true);
    expect(packRefuses('client.js')).toBe(false);
    expect(forkContextMessage({ basedOn: { source: 'tenant', entryId: 'e', versionId: 'v', title: 'X', packageName: 'x', version: '1.0.0' }, mode: 'new-version', path: 'x-1.0.1', absolute: '/a/x-1.0.1', name: 'x', version: '1.0.1', skipped: [] })).toContain('新版本');
  });
});
