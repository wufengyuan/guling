import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type Member, type Principal } from '@guling/core';
import { SESSION_COOKIE, requireCtx, type ServerDeps, type ServerOptions } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

export const memberDto = (m: Member) => ({ id: m.id, login: m.login, displayName: m.displayName, tenantRoles: m.tenantRoles, platformAdmin: m.platformAdmin, status: m.status });

async function meOf(deps: ServerDeps, p: Principal & { member: Member }, currentSpaceId: string | null) {
  const spaces = await deps.tenancy.mySpaces(p);
  const current = currentSpaceId !== null && spaces.some((s) => s.id === currentSpaceId) ? currentSpaceId : null;
  return { member: memberDto(p.member), tenantId: p.tenantId, currentSpaceId: current, spaces: spaces.map((s) => ({ id: s.id, name: s.name, roles: s.roles })) };
}

export function authHandlers(deps: ServerDeps, options: ServerOptions): Record<string, Handler> {
  return {
    async login(request: FastifyRequest, reply: FastifyReply) {
      if (!deps.loginLimiter.take(request.ip)) throw new DomainError('rate-limited', '登录尝试过于频繁，请稍后再试');
      const { tenantCode, login, password } = request.body as { tenantCode: string; login: string; password: string };
      const result = await deps.identity.authenticate(tenantCode, login, password);
      if (!result.ok && result.reason === 'busy') throw new DomainError('rate-limited', '系统繁忙，请稍后再试');
      if (!result.ok) throw new DomainError('unauthenticated', '租户、账号或密码不正确');
      const { token, expiresAt } = await deps.webSessions.issue(result.tenantId, result.memberId);
      reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: options.cookieSecure, path: '/', expires: expiresAt });
      request.log.info({ event: 'auth.login', tenantId: result.tenantId, memberId: result.memberId }, 'login');
      return meOf(deps, await deps.tenancy.principal(result.tenantId, result.memberId), null);
    },

    async logout(request: FastifyRequest, reply: FastifyReply) {
      const { session } = requireCtx(request);
      await deps.webSessions.revoke(session);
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
