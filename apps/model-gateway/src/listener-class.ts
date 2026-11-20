// Listener class check (spec 038 design 8, ADR-0043): the gateway listens on the kernel network (space instances) and on
// kernel-np (trial instances on the non-production runtime host). After the credential is validated, the instance's
// class must match the listener's; a mismatch is refused exactly like an invalid credential (401) and alerted. Nonprod
// instances are capped at 8 concurrent requests each (429 instance-busy), so a trial instance cannot crowd the backends.
import { GatewayError, type GatewayAuth } from '@guling/core';
import type { Database } from '@guling/db';

export type ListenerClass = 'production' | 'nonprod' | 'personal' | 'authoring';

/** `kernel_instances.trial` of a live instance; undefined when unknown (refused). */
export interface InstanceClassSource {
  trial(instanceId: string): Promise<boolean | undefined>;
}

/** Reads the trial flag through the gateway's definer function (`auth_model_instance` returns `trial`, migration 0022). */
export class PgInstanceClassSource implements InstanceClassSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async trial(instanceId: string): Promise<boolean | undefined> {
    const { rows } = await this.db.platformQuery<{ trial: boolean | null }>('select trial from auth_model_instance($1, 0)', [instanceId]);
    const t = rows[0]?.trial;
    return typeof t === 'boolean' ? t : undefined;
  }
}

export const NONPROD_INFLIGHT = 8;
/** An instance's class never changes (set at insert): known answers are kept, bounded. */
const CACHE_LIMIT = 4096;

export class ListenerGuard {
  readonly listener: ListenerClass;
  private readonly source: InstanceClassSource;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly maxInflight: number;
  private readonly known = new Map<string, boolean>();
  private readonly inflight = new Map<string, number>();

  constructor(listener: ListenerClass, source: InstanceClassSource, opts: { log?: (e: Record<string, unknown>) => void; nonprodInflight?: number } = {}) {
    this.listener = listener;
    this.source = source;
    this.log = opts.log ?? (() => undefined);
    this.maxInflight = opts.nonprodInflight ?? NONPROD_INFLIGHT;
  }

  private async trialOf(instanceId: string): Promise<boolean | undefined> {
    const hit = this.known.get(instanceId);
    if (hit !== undefined) return hit;
    const t = await this.source.trial(instanceId);
    if (t !== undefined) {
      if (this.known.size >= CACHE_LIMIT) this.known.clear();
      this.known.set(instanceId, t);
    }
    return t;
  }

  /** After `authorize`: refuses (401, alert) unless the instance class equals the listener class. */
  async check(auth: GatewayAuth): Promise<ListenerClass> {
    // Spec 039: a personal instance's credential is valid only on the personal listener, and nothing else is valid there.
    // Spec 043 AC2: an authoring instance's credential only on the authoring listener (kernel-pn1), and the reverse.
    const own = auth.instanceClass === 'personal' || auth.instanceClass === 'authoring';
    const trial = own ? undefined : await this.trialOf(auth.instanceId);
    const instanceClass: ListenerClass | undefined = own ? (auth.instanceClass as 'personal' | 'authoring') : trial === undefined ? undefined : trial ? 'nonprod' : 'production';
    if (instanceClass !== this.listener) {
      this.log({ level: 'alert', event: 'model.listener-mismatch', tenantId: auth.tenantId, instanceId: auth.instanceId, listener: this.listener, instanceClass: instanceClass ?? 'unknown' });
      throw new GatewayError(401, 'invalid_credential', '模型凭据无效');
    }
    return instanceClass;
  }

  /** Check plus, for nonprod instances, one of at most 8 concurrent slots; call the returned function when done. */
  async admit(auth: GatewayAuth): Promise<() => void> {
    // Spec 043 design 5: the non-production per-instance concurrency cap applies to authoring instances too.
    const cls = await this.check(auth);
    if (cls !== 'nonprod' && cls !== 'authoring') return () => undefined;
    const n = this.inflight.get(auth.instanceId) ?? 0;
    if (n >= this.maxInflight) {
      this.log({ level: 'warn', event: 'model.instance-busy', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(429, 'instance-busy', '实例并发请求过多，请稍后再试');
    }
    this.inflight.set(auth.instanceId, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.inflight.get(auth.instanceId) ?? 1) - 1;
      if (left <= 0) this.inflight.delete(auth.instanceId);
      else this.inflight.set(auth.instanceId, left);
    };
  }
}
