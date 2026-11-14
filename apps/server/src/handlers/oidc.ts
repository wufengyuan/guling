// SSO routes (spec 016 AC1–AC4). Every failure, including schema validation and rate limiting, is the same redirect
// to the login page with a fixed error code: nothing the IdP returned is echoed, and no JSON error is sent.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { SESSION_COOKIE, oidcStateCookie, type ServerDeps, type ServerOptions } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

export const SSO_FAILED_LOCATION = '/login?error=sso-failed';
/** Fixed workbench address after a successful login (no `returnTo`). */
export const SSO_SUCCESS_LOCATION = '/';

type Params = { tenantCode: string };

const failed = (reply: FastifyReply) => reply.redirect(SSO_FAILED_LOCATION, 302);

/** The raw query string exactly as received (the adapter re-validates it; nothing is derived from headers). */
const rawQuery = (request: FastifyRequest) => {
  const url = request.raw.url ?? '';
  const i = url.indexOf('?');
  return i === -1 ? '' : url.slice(i + 1);
};

export function oidcHandlers(deps: ServerDeps, options: ServerOptions): Record<string, Handler> {
  const cookieName = oidcStateCookie(options.cookieSecure);
  const clearState = (reply: FastifyReply, tenantCode: string) => reply.clearCookie(cookieName, { path: `/api/auth/oidc/${tenantCode}/callback`, httpOnly: true, sameSite: 'lax', secure: options.cookieSecure });
  return {
    async getOidcStart(request: FastifyRequest, reply: FastifyReply) {
      if (!deps.ssoLimiter.take(request.ip)) return failed(reply);
      const { tenantCode } = request.params as Params;
      try {
        const { location, cookie, cookiePath, maxAge } = await deps.oidc.start(tenantCode);
        reply.setCookie(cookieName, cookie, { httpOnly: true, sameSite: 'lax', secure: options.cookieSecure, path: cookiePath, maxAge });
        return reply.redirect(location.href, 302);
      } catch {
        return failed(reply);
      }
    },

    async oidcCallback(request: FastifyRequest, reply: FastifyReply) {
      const { tenantCode } = request.params as Params;
      // Used once: cleared on every outcome (same path as when it was set).
      if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(tenantCode)) clearState(reply, tenantCode);
      if (!deps.ssoLimiter.take(request.ip)) return failed(reply);
      try {
        const { token, expiresAt } = await deps.oidc.finish(tenantCode, request.cookies[cookieName], rawQuery(request));
        reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: options.cookieSecure, path: '/', expires: expiresAt });
        return reply.redirect(SSO_SUCCESS_LOCATION, 302);
      } catch {
        return failed(reply);
      }
    },
  };
}

/** Route-level error handler of both SSO routes: schema failures and anything unexpected become the same redirect. */
export function oidcErrorHandler(_error: FastifyError, _request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return failed(reply);
}
