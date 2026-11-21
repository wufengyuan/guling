// Spec 048 test fixture: a synthetic temporary grant request (and optionally its approval) in a space, through the
// public API. Synthetic data only.
import { randomUUID } from 'node:crypto';
import type { MarketStack } from './market-stack.ts';

const REASON = '合成理由：跨科会诊，仅供测试';

/**
 * Opens `spaceId` to grant requests (with one grantable role, `doctor`), creates a fresh requester in the admin's tenant
 * and files a request. With `approveAs` (a cookie of an owner of the space) the request is approved. Returns the ids.
 */
export async function seedGrant(
  s: Pick<MarketStack, 'req' | 'app'>,
  o: { adminCookie: string; tenantCode: string; spaceId: string; approveAs?: string },
): Promise<{ grantId: string; requesterId: string; requesterCookie: string }> {
  const v = (await s.req('GET', `/api/admin/spaces/${o.spaceId}/config`, o.adminCookie)).json() as { revision: number; config: Record<string, unknown> };
  const cfg = await s.req('PUT', `/api/admin/spaces/${o.spaceId}/config`, o.adminCookie, { revision: v.revision, config: { ...v.config, toolAllowlist: { ...(v.config.toolAllowlist as object), doctor: ['rec_rows'] }, grantRequestsAllowed: true } });
  if (cfg.statusCode !== 200) throw new Error(`grant fixture config: ${cfg.statusCode} ${cfg.body}`);
  const login = `gr-${randomUUID().slice(0, 8)}`;
  const m = await s.req('POST', '/api/admin/members', o.adminCookie, { login, displayName: '申请人（合成）', password: 'market-password-1' });
  if (m.statusCode !== 201) throw new Error(`grant fixture member: ${m.statusCode} ${m.body}`);
  const res = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: o.tenantCode, login, password: 'market-password-1' } });
  const requesterCookie = `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
  const g = await s.req('POST', '/api/space-grants', requesterCookie, { spaceId: o.spaceId, reason: REASON, durationMinutes: 60 });
  if (g.statusCode !== 201) throw new Error(`grant fixture request: ${g.statusCode} ${g.body}`);
  const grantId = g.json().id as string;
  if (o.approveAs !== undefined) {
    const d = await s.req('POST', `/api/space-grants/${grantId}/decision`, o.approveAs, { action: 'approve', roles: ['doctor'] });
    if (d.statusCode !== 200) throw new Error(`grant fixture approval: ${d.statusCode} ${d.body}`);
  }
  return { grantId, requesterId: m.json().id as string, requesterCookie };
}

/** The tenant code of a tenant (owner connection, test setup only). */
export async function tenantCodeOf(s: Pick<MarketStack, 'owner'>, tenantId: string): Promise<string> {
  return (await s.owner.withOwner((tx) => tx.query<{ code: string }>('select code from tenants where id = $1', [tenantId]))).rows[0]!.code;
}
