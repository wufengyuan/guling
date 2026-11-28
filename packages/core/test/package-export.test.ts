// "导出插件包" (REQ-PLG-005): the root package of a stored archive is the exact npm tarball intake recorded — sliced at the
// report's offset, refused on any hash / integrity / range mismatch — and the draft export is the author's own, audited
// first (audit failure: no export). Synthetic data only.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { gzipFixed, tar } from '../src/dsh-plugins/archive.ts';
import { AuthoringService, packFileName, rootPackageOf, type AuditEvent, type DraftStore, type Principal } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const P: Principal = { tenantId: T, memberId: M, platformAdmin: false, tenantRoles: [], spaceRoles: new Map() };
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const integrityOf = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;

function fixture() {
  const root = gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from('{"name":"@synthetic/bmi-calc","version":"0.1.0"}') }, { path: 'package/index.js', data: Buffer.from('export default {};\n') }]));
  const dep = gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from('{"name":"synthetic-dep","version":"1.0.0"}') }]));
  const archive = tar([{ path: 'archive.json', data: Buffer.from('{}') }, { path: 'packages/a.tgz', data: root }, { path: 'packages/b.tgz', data: dep }]);
  const at = (b: Buffer) => archive.indexOf(b);
  const packages = [
    { name: '@synthetic/bmi-calc', version: '0.1.0', integrity: integrityOf(root), file: 'a.tgz', offset: at(root), length: root.length },
    { name: 'synthetic-dep', version: '1.0.0', integrity: integrityOf(dep), file: 'b.tgz', offset: at(dep), length: dep.length },
  ];
  return { root, archive, packages, sha: sha256(archive) };
}

describe('导出插件包（根包原样切出）', () => {
  it('REQ-PLG-005 按入库记录的偏移切出根包，字节与完整性值不变，文件名同 npm pack', () => {
    const f = fixture();
    const out = rootPackageOf(f.archive, f.sha, f.packages, '@synthetic/bmi-calc', '0.1.0');
    expect(out.bytes.equals(f.root)).toBe(true);
    expect(out.integrity).toBe(integrityOf(f.root));
    expect(out.fileName).toBe('synthetic-bmi-calc-0.1.0.tgz');
    expect(packFileName('plain', '1.2.3-rc.1')).toBe('plain-1.2.3-rc.1.tgz');
  });

  it('REQ-PLG-005 归档杂凑、根包缺失、越界或完整性不符时拒绝（package-unavailable）', () => {
    const f = fixture();
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const refuse = (fn: () => unknown) => expect(fn).toThrowError(expect.objectContaining({ publicCode: 'package-unavailable' }));
    refuse(() => rootPackageOf(f.archive, 'f'.repeat(64), f.packages, '@synthetic/bmi-calc', '0.1.0'));
    refuse(() => rootPackageOf(f.archive, f.sha, f.packages, '@synthetic/other', '0.1.0'));
    refuse(() => rootPackageOf(f.archive, f.sha, [{ ...f.packages[0]!, offset: f.archive.length - 4 }], '@synthetic/bmi-calc', '0.1.0'));
    refuse(() => rootPackageOf(f.archive, f.sha, [{ ...f.packages[0]!, offset: f.packages[0]!.offset + 1 }], '@synthetic/bmi-calc', '0.1.0'));
    refuse(() => rootPackageOf(f.archive, f.sha, null, '@synthetic/bmi-calc', '0.1.0'));
    refuse(() => packFileName('bad"name', '1.0.0'));
  });

  // oxlint-disable-next-line unicorn/consistent-function-scoping
  function service(o: { auditFails?: boolean; state?: 'ready' | 'submitted' | 'rejected'; owner?: string; noBytes?: boolean } = {}) {
    const f = fixture();
    const audits: AuditEvent[] = [];
    const row = { id: 'd-1', purpose: 'trial' as const, sourcePath: 'bmi-calc', rootName: '@synthetic/bmi-calc', rootVersion: '0.1.0', sha256: f.sha, bytes: f.archive.length, state: o.state ?? 'ready', codes: [], details: [], findings: [], skills: null, hints: null, observedRows: null, versionId: null, createdAt: new Date(), packages: f.packages };
    const drafts = {
      get: async (_t: string, m: string, id: string) => (id === 'd-1' && m === (o.owner ?? M) ? row : undefined),
      bytes: async () => (o.noBytes === true ? undefined : f.archive),
    } as unknown as DraftStore;
    const svc = new AuthoringService({
      ports: {} as never, drafts, market: {} as never, hmac: {} as never, clock: { now: () => new Date() },
      audit: { record: (e) => { if (o.auditFails === true) throw new Error('audit down'); audits.push(e); } },
      config: { packsPerHour: 20, scanConcurrency: 1, openSubmissionsMax: 5, limits: { files: 10, bytes: 1024 } },
    });
    return { svc, audits, f };
  }

  it('REQ-PLG-005 作者导出本人草稿：先写审计 authoring.package-exported 再返回原样根包', async () => {
    const s = service();
    const out = await s.svc.exportPackage(P, 'd-1');
    expect(out.bytes.equals(s.f.root)).toBe(true);
    expect(s.audits.map((a) => [a.type, a.actor, (a.after as { integrity: string }).integrity])).toEqual([['authoring.package-exported', M, integrityOf(s.f.root)]]);
  });

  it('REQ-PLG-005 他人草稿 404；被拒或无字节的草稿 409；审计失败 503 且不导出', async () => {
    await expect(service({ owner: OTHER }).svc.exportPackage(P, 'd-1')).rejects.toMatchObject({ publicCode: 'draft-not-found' });
    await expect(service({ state: 'rejected' }).svc.exportPackage(P, 'd-1')).rejects.toMatchObject({ publicCode: 'package-unavailable' });
    await expect(service({ noBytes: true }).svc.exportPackage(P, 'd-1')).rejects.toMatchObject({ publicCode: 'package-unavailable' });
    const s = service({ auditFails: true });
    await expect(s.svc.exportPackage(P, 'd-1')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
  });
});
