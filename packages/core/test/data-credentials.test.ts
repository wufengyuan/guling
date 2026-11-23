// Prototype P0-2 (spec 044 revision 2026-11-23): the console's write-only data source credential entry. The value goes
// to the credential store and nowhere else (audit, log, error); the audit (reference only) is written first in the same
// tenant transaction, so an audit failure writes nothing; the path is always the caller's tenant. Synthetic values only.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DataPluginService, DomainError, type Principal } from '../src/index.ts';

const T = randomUUID();
const member: Principal = { tenantId: T, memberId: randomUUID(), platformAdmin: false, tenantRoles: [], spaceRoles: new Map() };
const admin: Principal = { ...member, tenantRoles: ['tenant_admin'] };
const platformOnly: Principal = { ...member, platformAdmin: true };
const VALUE = 'synthetic-Credential-0123456789';

function setup(over: { auditFails?: boolean; writeFails?: boolean; noStore?: boolean; refs?: string[] } = {}) {
  const writes: { tenantId: string; ref: string; value: string }[] = [];
  const audits: unknown[] = [];
  const logs: unknown[] = [];
  const committed: unknown[] = [];
  const svc = new DataPluginService({
    repo: {} as never, installs: async () => [], runners: [], control: {} as never, supervisors: new Map(), credentialExists: async () => false, claimsKeys: async () => ({}),
    ...(over.noStore ? {} : {
      credentialWrite: async (tenantId: string, ref: string, value: string) => {
        if (over.writeFails) throw new Error('bao down');
        writes.push({ tenantId, ref, value });
      },
      credentialRefs: async () => over.refs ?? ['synth-pg-ro', 'BAD REF', 'synth-fhir-token'],
    }),
    deploymentDenied: [],
    audit: { record: (e: unknown) => {
      if (over.auditFails) throw new Error('audit down');
      audits.push(e);
    } } as never,
    // A transaction: the audit rows commit only when the callback succeeds.
    tx: { inTenant: async (_t: string, fn: () => Promise<unknown>) => {
      const before = audits.length;
      try {
        const r = await fn();
        committed.push(...audits.slice(before));
        return r;
      } catch (error) {
        audits.splice(before);
        throw error;
      }
    } } as never,
    clock: { now: () => new Date() } as never,
    log: (e: unknown) => void logs.push(e),
  } as never);
  return { svc, writes, audits, committed, logs };
}

describe('REQ-DP-009 控制台只写数据源凭据（原型期 P0-2）', () => {
  it('REQ-DP-009 租户管理员写入本租户路径；审计只记引用，值不出现在审计、日志与返回值中', async () => {
    const { svc, writes, committed, logs } = setup();
    await expect(svc.putCredential(admin, 'synth-pg-ro', VALUE)).resolves.toBeUndefined();
    expect(writes).toEqual([{ tenantId: T, ref: 'synth-pg-ro', value: VALUE }]);
    expect(committed).toEqual([{ type: 'data-credential.written', tenantId: T, actor: admin.memberId, target: 'synth-pg-ro', after: { credentialRef: 'synth-pg-ro' } }]);
    expect(JSON.stringify([committed, logs])).not.toContain(VALUE);
  });

  it('REQ-DP-009 非租户管理员（成员、只有平台身份）403，不写入', async () => {
    const { svc, writes } = setup();
    for (const p of [member, platformOnly]) await expect(svc.putCredential(p, 'synth-pg-ro', VALUE)).rejects.toMatchObject({ status: 403, publicCode: 'data-plugin-forbidden' });
    for (const p of [member, platformOnly]) await expect(svc.listCredentialRefs(p)).rejects.toMatchObject({ status: 403 });
    expect(writes).toEqual([]);
  });

  it('REQ-DP-009 引用与值的格式不合法 400 credential-invalid，错误不含值', async () => {
    const { svc, writes } = setup();
    for (const [ref, value] of [['../x', VALUE], ['ab', VALUE], ['Upper-Case', VALUE], ['ok-ref', 'short'], ['ok-ref', `has space ${VALUE}`], ['ok-ref', `${VALUE}\n`], ['ok-ref', 'x'.repeat(4097)], ['ok-ref', 12345678], ['ok-ref', `zero​width-${VALUE}`]] as const) {
      const e = await svc.putCredential(admin, ref, value).catch((x: unknown) => x);
      expect(e, String(ref)).toBeInstanceOf(DomainError);
      expect(e).toMatchObject({ status: 400, publicCode: 'credential-invalid' });
      expect(JSON.stringify(e) + String((e as Error).message)).not.toContain(VALUE);
    }
    expect(writes).toEqual([]);
  });

  it('REQ-DP-009 审计失败即不写入（503）；写入失败回滚审计（503 credential-store-unavailable，不含值）', async () => {
    const a = setup({ auditFails: true });
    await expect(a.svc.putCredential(admin, 'synth-pg-ro', VALUE)).rejects.toMatchObject({ status: 503, publicCode: 'audit-unavailable' });
    expect(a.writes).toEqual([]);
    const w = setup({ writeFails: true });
    const e = await w.svc.putCredential(admin, 'synth-pg-ro', VALUE).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 503, publicCode: 'credential-store-unavailable' });
    expect(String((e as Error).message)).not.toContain(VALUE);
    expect(w.committed).toEqual([]);
    const n = setup({ noStore: true });
    await expect(n.svc.putCredential(admin, 'synth-pg-ro', VALUE)).rejects.toMatchObject({ status: 503, publicCode: 'credential-store-unavailable' });
    await expect(n.svc.listCredentialRefs(admin)).rejects.toMatchObject({ status: 503, publicCode: 'credential-store-unavailable' });
  });

  it('REQ-DP-009 列出引用名：只有合法名、排序；超过上限 503 不截断', async () => {
    expect(await setup().svc.listCredentialRefs(admin)).toEqual(['synth-fhir-token', 'synth-pg-ro']);
    const many = Array.from({ length: 501 }, (_, i) => `ref-${String(i).padStart(4, '0')}`);
    await expect(setup({ refs: many }).svc.listCredentialRefs(admin)).rejects.toMatchObject({ status: 503, publicCode: 'result-too-large' });
  });
});
