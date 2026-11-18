// Spec 041 T008 (AC17): the database archive store refuses a missing view context, a malformed hash and a tenant other
// than the authorised one; slices package files across chunks; the composite store lets the database decide every
// archive it knows. The `pkgsrc_*` functions are replaced by an in-memory source here (their rules: db isolation tests).
import { describe, expect, it } from 'vitest';
import { CompositeArchiveStore, PgArchiveStore, StoreContextError, type ArchiveSource, type ArchiveStore, type ViewContext } from '../src/store.ts';

const T = '11111111-1111-4111-8111-111111111111';
const CTX: ViewContext = { tenantId: T, instanceId: 'pi-abc123', hostId: 'runtime-dsh-p1', generation: 2 };
const SHA = 'a'.repeat(64);
const MiB = 1024 * 1024;
const archive = Buffer.alloc(3 * MiB);
for (let i = 0; i < archive.length; i++) archive[i] = i % 251;
const pkgs = [{ name: 'x', version: '1.0.0', integrity: 'sha512-x', file: 'x-1.0.0.tgz', offset: MiB - 10, length: MiB + 20, dependencies: { dependencies: { y: '^1.0.0' } }, engines: { node: '>=20' } }];
function source(o: { tenant?: string; visible?: boolean; known?: boolean } = {}): ArchiveSource & { chunks: number } {
  const s = {
    chunks: 0,
    index: async () => (o.known === false ? undefined : { tenantId: o.tenant ?? T, visible: o.visible ?? true, packages: o.visible === false ? null : pkgs, archiveBytes: archive.length }),
    chunk: async (_i: string, _h: string, _g: number, _s: string, seq: number) => {
      s.chunks++;
      return { tenantId: o.tenant ?? T, data: archive.subarray(seq * MiB, (seq + 1) * MiB) };
    },
  };
  return s;
}

describe('REQ-EGR-005 数据库存储（规格 041 AC17）', () => {
  it('REQ-EGR-005 数据库存储缺少视图上下文或杂凑格式不符即拒绝', async () => {
    const store = new PgArchiveStore(source());
    for (const bad of [{ ...CTX, tenantId: '' }, { ...CTX, instanceId: '' }, { ...CTX, hostId: '' }, { ...CTX, generation: 0 }, undefined as unknown as ViewContext]) await expect(store.visibleTo(bad, SHA)).rejects.toThrow(StoreContextError);
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}g`, '../x']) await expect(store.get(CTX, bad)).rejects.toThrow(StoreContextError);
    // The database's tenant (derived from the preparation record) must be the context's.
    await expect(new PgArchiveStore(source({ tenant: '22222222-2222-4222-8222-222222222222' })).visibleTo(CTX, SHA)).rejects.toThrow(/tenant/);
  });

  it('REQ-EGR-005 包文件按偏移从跨块的分块中取出，元数据取入库记录的包清单，只缓存分块字节', async () => {
    const src = source();
    const store = new PgArchiveStore(src);
    expect(await store.get(CTX, SHA)).toEqual([{ name: 'x', version: '1.0.0', integrity: 'sha512-x', file: 'x-1.0.0.tgz', manifest: { dependencies: { y: '^1.0.0' }, engines: { node: '>=20' } } }]);
    const bytes = await store.packageFile(CTX, SHA, 'x', '1.0.0');
    expect(bytes!.equals(archive.subarray(MiB - 10, 2 * MiB + 10))).toBe(true);
    expect(src.chunks).toBe(3);
    await store.packageFile(CTX, SHA, 'x', '1.0.0');
    expect(src.chunks).toBe(3);
    expect(await store.packageFile(CTX, SHA, 'x', '9.9.9')).toBeUndefined();
    // Not visible: neither metadata nor bytes.
    const hidden = new PgArchiveStore(source({ visible: false }));
    expect(await hidden.visibleTo(CTX, SHA)).toBe(false);
    expect(await hidden.get(CTX, SHA)).toBeUndefined();
    expect(await hidden.packageFile(CTX, SHA, 'x', '1.0.0')).toBeUndefined();
  });

  it('REQ-KER-011 组合存储：数据库知道的归档只由数据库判定，其余才查夹具', async () => {
    const fixtures: ArchiveStore = { get: async () => [], visibleTo: async () => true, packageFile: async () => Buffer.from('fixture') };
    expect(await new CompositeArchiveStore(new PgArchiveStore(source({ visible: false })), fixtures).visibleTo(CTX, SHA)).toBe(false);
    expect(await new CompositeArchiveStore(new PgArchiveStore(source({ known: false })), fixtures).visibleTo(CTX, SHA)).toBe(true);
    expect(await new CompositeArchiveStore(new PgArchiveStore(source({ known: false })), fixtures).packageFile(CTX, SHA, 'x', '1.0.0')).toEqual(Buffer.from('fixture'));
  });
});
