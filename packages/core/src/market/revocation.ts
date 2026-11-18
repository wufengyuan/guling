// Security revoke (spec 041 AC18, design 3 `revocation.ts`): after the revoke itself has committed (state, revocation
// list and version audit in one transaction, in the market service), locate every personal instance whose mounted
// generation or ongoing preparation holds the hash — by hash, from the preparation records, never from the current
// openings or installs — interrupt its sessions (`plugin.revoked`) and stop it. The per-tenant audit
// `market.revocation-applied` is retried on every sweep until written (alerting each time): stopping and the package
// source's refusal never wait for it.
// Every uncleared hash of both lists is swept (no time window) until no instance holds it.
import type { AuditSink, Transactor } from '../audit.ts';
import type { Clock } from '../clock.ts';
import type { RevocationSink } from './market-service.ts';

/** System calls (definer functions; the docs-gate keeps their names to the market repositories and this module's adapter). */
export interface RevocationRepository {
  instancesWithArchive(sha256: string, tenantId: string | null): Promise<{ tenantId: string; instanceId: string }[]>;
  pending(): Promise<{ sha256: string; tenantId: string | null; revokedAt: Date }[]>;
  clear(sha256: string, tenantId: string | null): Promise<void>;
  /** Tenant-market rows holding the hash (platform revoke: "revoked elsewhere" notices with the receiver's own version id). */
  rowsElsewhere(sha256: string): Promise<{ tenantId: string; versionId: string }[]>;
}

/** Port for other holders of archive code (9.6: the data plugin runner registers here). */
export interface RevocationListener {
  onRevoked(sha256: string): Promise<void>;
}

export interface InstanceStopper {
  /** Appends `plugin.revoked` to the instance's active sessions, then stops the instance (its sessions are interrupted). Returns the sessions touched. */
  stop(tenantId: string, instanceId: string, sha256: string): Promise<number>;
}

export class RevocationService implements RevocationSink {
  private readonly repo: RevocationRepository;
  private readonly stopper: InstanceStopper;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly deadlineMs: number;
  private readonly listeners: RevocationListener[] = [];

  constructor(deps: { repo: RevocationRepository; stopper: InstanceStopper; audit: AuditSink; tx: Transactor; clock: Clock; log?: (e: Record<string, unknown>) => void; deadlineS?: number }) {
    this.repo = deps.repo;
    this.stopper = deps.stopper;
    this.audit = deps.audit;
    this.tx = deps.tx;
    this.clock = deps.clock;
    this.log = deps.log ?? (() => undefined);
    this.deadlineMs = (deps.deadlineS ?? 300) * 1000;
  }

  register(l: RevocationListener): void {
    this.listeners.push(l);
  }

  /** Right after a committed security revoke (platform: `tenantId` null, every tenant). */
  async revoked(sha256: string, tenantId: string | null): Promise<void> {
    for (const l of this.listeners) await l.onRevoked(sha256).catch((error: unknown) => this.log({ level: 'alert', event: 'market.revocation-listener-failed', error: String(error) }));
    await this.apply(sha256, tenantId);
    if (tenantId === null) await this.notifyElsewhere(sha256);
  }

  private async apply(sha256: string, tenantId: string | null): Promise<number> {
    const found = await this.repo.instancesWithArchive(sha256, tenantId);
    const perTenant = new Map<string, { stopped: number; sessions: number; failed: number }>();
    for (const i of found) {
      const t = perTenant.get(i.tenantId) ?? { stopped: 0, sessions: 0, failed: 0 };
      try {
        t.sessions += await this.stopper.stop(i.tenantId, i.instanceId, sha256);
        t.stopped += 1;
      } catch (error) {
        t.failed += 1;
        this.log({ level: 'warn', event: 'market.revocation-stop-failed', tenantId: i.tenantId, instanceId: i.instanceId, error: String(error).slice(0, 200) });
      }
      perTenant.set(i.tenantId, t);
    }
    for (const [t, r] of perTenant) {
      if (r.stopped === 0) continue;
      await this.writeApplied({ tenantId: t, sha256, stopped: r.stopped, sessions: r.sessions, attempts: 0 });
    }
    return found.length;
  }

  /** Security review L7: a failed per-tenant audit is retried on every sweep (alerting each time) until it is written. */
  private readonly pendingAudits: { tenantId: string; sha256: string; stopped: number; sessions: number; attempts: number }[] = [];
  private async writeApplied(a: { tenantId: string; sha256: string; stopped: number; sessions: number; attempts: number }): Promise<void> {
    try {
      await this.tx.inTenant(a.tenantId, () => Promise.resolve(this.audit.record({ type: 'market.revocation-applied', tenantId: a.tenantId, actor: 'system', target: a.sha256, after: { sha256: a.sha256, stoppedInstances: a.stopped, interruptedSessions: a.sessions } })));
    } catch (error) {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'market.revocation-applied', tenantId: a.tenantId, attempts: a.attempts + 1, error: String(error).slice(0, 200) });
      this.pendingAudits.push({ ...a, attempts: a.attempts + 1 });
    }
  }

  private async notifyElsewhere(sha256: string): Promise<void> {
    for (const r of await this.repo.rowsElsewhere(sha256)) {
      await this.tx.inTenant(r.tenantId, () => Promise.resolve(this.audit.record({ type: 'market.revoked-elsewhere', tenantId: r.tenantId, actor: 'system', target: r.versionId, after: { versionId: r.versionId } })))
        .catch((error: unknown) => this.log({ level: 'alert', event: 'audit.write-failed', type: 'market.revoked-elsewhere', tenantId: r.tenantId, error: String(error).slice(0, 200) }));
    }
  }

  /** Every MARKET_REVOKE_SWEEP_S: each uncleared hash of both lists; overdue (past the deadline) instances alert. */
  async sweep(): Promise<void> {
    for (const a of this.pendingAudits.splice(0)) await this.writeApplied(a);
    for (const p of await this.repo.pending()) {
      const left = await this.repo.instancesWithArchive(p.sha256, p.tenantId);
      if (left.length === 0) {
        await this.repo.clear(p.sha256, p.tenantId);
        continue;
      }
      if (this.clock.now().getTime() - p.revokedAt.getTime() > this.deadlineMs) this.log({ level: 'alert', event: 'market.revocation-overdue', sha256: p.sha256, instances: left.length });
      await this.apply(p.sha256, p.tenantId);
    }
  }
}
