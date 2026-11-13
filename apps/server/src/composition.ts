// Wires PostgreSQL-backed services. Used by main.ts, bootstrap and isolation tests.
import { CredentialService, LocalIdentityProvider, RateLimiter, TenancyService, WebSessionService, type AuditSink } from '@guling/core';
import { Database, PgCredentialStore, PgLoginStore, PgTenancyRepo, PgWebSessionStore, type DbConfig } from '@guling/db';
import type { ServerDeps } from './context.ts';

/** Until step 2.8: security events go to the structured log (spec 002 AC4b). */
export function logAuditSink(log: (obj: Record<string, unknown>) => void): AuditSink {
  return { record: (e) => log({ audit: true, ...e }) };
}

export function composeServices(config: DbConfig, audit: AuditSink): { db: Database; deps: ServerDeps; credentials: CredentialService } {
  const db = new Database(config);
  const sessions = new WebSessionService(new PgWebSessionStore(db));
  const credentials = new CredentialService(new PgCredentialStore(db));
  const tenancy = new TenancyService({ repo: new PgTenancyRepo(db), sessions, credentials, audit });
  return { db, credentials, deps: { identity: new LocalIdentityProvider(new PgLoginStore(db)), loginLimiter: new RateLimiter(), sessions, tenancy } };
}
