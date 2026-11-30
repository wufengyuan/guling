import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, breakGlassCapOf, spaceKindOf, type Member, type Principal, type Space } from '@guling/core';
import { SESSION_COOKIE, requireCtx, type ServerDeps, type ServerOptions } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

export const memberDto = (m: Member) => ({ id: m.id, login: m.login, displayName: m.displayName, tenantRoles: m.tenantRoles, platformAdmin: m.platformAdmin, status: m.status, ssoEnabled: m.ssoEnabled, orgUnitId: m.orgUnitId ?? null, title: m.title ?? null });

const PURPOSES = ['clinical', 'qc_audit', 'research'];

/** Spec 017 AC1: members cannot read the space configuration; the workbench needs these keys. */
async function spaceItem(deps: ServerDeps, p: Principal, s: Space & { roles: string[] }) {
  const raw = (await deps.access.spaceConfig(p.tenantId, s.id)) ?? {};
  const grant = p.memberships?.has(s.id) === true ? undefined : p.spaceGrants?.get(s.id);
  return {
    id: s.id,
    name: s.name,
    roles: s.roles,
    defaultPurpose: typeof raw.defaultPurpose === 'string' && PURPOSES.includes(raw.defaultPurpose) ? raw.defaultPurpose : 'clinical',
    defaultScope: raw.defaultScope === undefined ? 'own' : String(raw.defaultScope),
    breakGlassMaxMinutes: breakGlassCapOf(raw),
    grantExpiresAt: grant === undefined ? null : grant.expiresAt.toISOString(),
    // Spec 057: the sidebar groups spaces by kind.
    kind: spaceKindOf(s),
    parentId: s.parentId ?? null,
  };
}

async function meOf(deps: ServerDeps, p: Principal & { member: Member }, currentSpaceId: string | null) {
  const spaces = await deps.tenancy.mySpaces(p);
  const current = currentSpaceId !== null && spaces.some((s) => s.id === currentSpaceId) ? currentSpaceId : null;
  // Spec 057: the top bar and the navigation style; a read failure only drops the field (the workbench lays out DSH-style).
  const tenant = await deps.tenantShell?.get(p).catch(() => undefined);
  // Spec 057 P0: the member's org unit and the tenant's team-space switch (a failure leaves the switch off: fail closed).
  const org = await Promise.resolve()
    .then(() => deps.tenancy.org.meExtras(p))
    .catch(() => ({ orgUnit: null, teamSpacesAllowed: false }));
  return { member: memberDto(p.member), tenantId: p.tenantId, currentSpaceId: current, ...org, ...(tenant === undefined ? {} : { tenant }), spaces: await Promise.all(spaces.map((s) => spaceItem(deps, p, s))) };
}

export function authHandlers(deps: ServerDeps, options: ServerOptions): Record<string, Handler> {
  return {
    async login(request: FastifyRequest, reply: FastifyReply) {
      if (!deps.loginLimiter.take(request.ip)) throw new DomainError('rate-limited', '登录尝试过于频繁，请稍后再试');
      const { tenantCode, login, password } = request.body as { tenantCode: string; login: string; password: string };
      // Audited inside (spec 016 AC5): one row per attempt, 503 when the audit cannot be written.
      const result = await deps.auth.passwordLogin(tenantCode, login, password);
      const { token, expiresAt } = result;
      reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: options.cookieSecure, path: '/', expires: expiresAt });
      request.log.info({ event: 'auth.login', tenantId: result.tenantId, memberId: result.memberId }, 'login');
      return meOf(deps, await deps.tenancy.principal(result.tenantId, result.memberId), null);
    },

    async logout(request: FastifyRequest, reply: FastifyReply) {
      const { session } = requireCtx(request);
      await deps.auth.logout(session);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.status(204).send();
    },

    async getMe(request: FastifyRequest) {
      const { session, principal } = requireCtx(request);
      return meOf(deps, principal as Principal & { member: Member }, session.currentSpaceId);
    },

    async selectSpace(request: FastifyRequest, reply: FastifyReply) {
      const { session, principal } = requireCtx(request);
      const { spaceId } = request.body as { spaceId: string };
      await deps.tenancy.assertCanEnterSpace(principal, spaceId);
      await deps.webSessions.setSpace(session, spaceId);
      return reply.status(204).send();
    },
  };
}
