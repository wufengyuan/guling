// Spec 021 AC13: GET /api/admin/crypto — platform admins, tenant admins and auditors read it; others 403; provider and
// softKek only in the platform admin's response (absent keys for the others).
import { describe, expect, it } from 'vitest';
import { cryptoSuiteInfo, type CryptoInfoSource, type Principal } from '@guling/core';
import { buildApp } from '../src/app.ts';
import { stubDeps } from './stubs.ts';

const src: CryptoInfoSource = {
  state: async () => ({ suite: 'sm', switchedAt: new Date('2026-11-15T00:00:00Z'), finalizedAt: new Date('2026-11-15T01:00:00Z') }),
  algorithms: { signature: 'SM2', hash: 'sm3', cipher: 'sm4-ctr-hmac-sm3' },
  provider: 'soft',
  softKek: true,
};
const who = (platformAdmin: boolean, roles: string[]): Principal => ({ tenantId: 't', memberId: 'm', platformAdmin, tenantRoles: roles, spaceRoles: new Map() });

describe('NFR-CMP-001 GET /api/admin/crypto 授权（平台管理员、租户管理员、审计员可读，其他 403）；provider 与 softKek 只出现在平台管理员的响应中', () => {
  it('roles and keys', async () => {
    const admin = await cryptoSuiteInfo(who(true, []), src);
    expect(admin).toEqual({ suite: 'sm', switchedAt: '2026-11-15T00:00:00.000Z', finalizedAt: '2026-11-15T01:00:00.000Z', algorithms: src.algorithms, provider: 'soft', softKek: true });
    for (const roles of [['tenant_admin'], ['auditor']]) {
      const r = await cryptoSuiteInfo(who(false, roles), src);
      expect(Object.keys(r).toSorted()).toEqual(['algorithms', 'finalizedAt', 'suite', 'switchedAt']);
    }
    await expect(cryptoSuiteInfo(who(false, ['member']), src)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('the route requires a session', async () => {
    const app = await buildApp({ ...stubDeps(), crypto: src }, { cookieSecure: false, logLevel: 'silent' });
    expect((await app.inject({ method: 'GET', url: '/api/admin/crypto' })).statusCode).toBe(401);
    await app.close();
  });
});
