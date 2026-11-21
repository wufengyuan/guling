// Ports of the data gateway (spec 044 design 2.7): the session's data mount and its confirmed catalog (definer functions),
// the runner call, the per-session rate limit and the denial throttle (Valkey). Implemented in apps/data-plane.
import type { DataToolDescriptor, ObservedTool } from './confirmation.ts';
import type { RawDataResult } from './result.ts';

export type DataMountRefusal = 'data-plugin-unavailable' | 'data-version-retired';

/** One row of `auth_data_mount`: this credential's own session mount, its install and runtime, the space's roles. */
export interface DataMountContext {
  tenantId: string;
  sessionId: string;
  instanceId: string;
  spaceId: string;
  installId: string;
  entryId: string | null;
  versionSource: 'platform' | 'tenant';
  versionId: string;
  archiveSha256: string;
  server: string;
  kernelVersion: string;
  sandboxKey: string | null;
  runnerId: string | null;
  ceilingRoles: string[] | null;
  roles: string[] | null;
  generation: number;
  refusal: DataMountRefusal | null;
}

export interface DataMountSource {
  /** undefined = no such mount for this credential (absent and "not yours" are indistinguishable). */
  mount(credentialHash: string, mountId: string): Promise<DataMountContext | undefined>;
  /** Confirmed tools whose confirmation signature equals the current observation (definer function, tenant from the mount). */
  catalog(credentialHash: string, mountId: string, ctx: DataMountContext): Promise<{ generation: number; tools: DataToolDescriptor[] }>;
  /** Security review L5: records a credential echo the data plane observed on the mount's runtime row (definer). */
  reportLeak?(credentialHash: string, mountId: string): Promise<boolean>;
}

export class DataInvokerError extends Error {
  readonly code: 'credential-leak' | 'unavailable' | 'timeout' | 'too-large' | 'busy';
  readonly where: 'call' | 'tools' | 'error' | undefined;
  constructor(code: DataInvokerError['code'], where?: 'call' | 'tools' | 'error') {
    super(code);
    this.code = code;
    this.where = where;
  }
}

export interface DataCallTarget {
  tenantId: string;
  installId: string;
  sandboxKey: string;
  runnerId: string;
}

export interface DataInvoker {
  call(target: DataCallTarget, tool: string, args: Record<string, unknown>, meta: { claims?: string }): Promise<RawDataResult & { errorCode?: string }>;
  /** The running server's tool list (signatures), cached ≤ 60 s by the implementation. */
  toolsLive(target: DataCallTarget): Promise<(ObservedTool & { signatureSha256: string; tooLarge: boolean })[]>;
}

export interface RateLimiter {
  /** Counts one call; 'minute' / 'turn' when over a limit. Throws when the store is unavailable (callers refuse). */
  take(sessionId: string, turnKey: string): Promise<'ok' | 'minute' | 'turn'>;
}

export interface DenialThrottle {
  /** First denial of (session, reason, mount) in the current minute window → audit; later ones are only counted. */
  first(sessionId: string, reason: string, mount: string, ctx: { tenantId: string; memberId: string }): Promise<{ audit: boolean }>;
  /**
   * Sweeper: every closed window's counter, one summary per key (tenant and member kept with the counter). `ack` (when
   * present) deletes the drained counter; call it only after the summary audit was written (re-review 5).
   */
  drain(): Promise<{ tenantId: string; memberId: string; sessionId: string; reason: string; mount: string; suppressed: number; ack?: () => Promise<void> }[]>;
}
