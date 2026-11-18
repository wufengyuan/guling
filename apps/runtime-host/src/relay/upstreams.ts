// The relay upstreams of a personal instance (spec 039 design 5 "upstreams.ts", spec 040 design 4.5): methods, exact
// paths (or, for `pkg` only, fixed whole-match registry patterns) and the one credential header each upstream accepts.
import { matchPkg, type PkgTarget } from '@guling/relay-stamp';
import { DP_LIMITS, MODEL_LIMITS, PKG_LIMITS, type ParseLimits } from './parse.ts';

export { matchPkg, type PkgTarget };

export type UpstreamName = 'model' | 'dp' | 'pkg';
/** `none`: the upstream takes no credential header at all (any credential header is a 400). */
export type CredentialHeader = 'authorization' | 'x-guling-session' | 'none';

export interface UpstreamRule {
  name: UpstreamName;
  /** Socket file name inside the instance's `up/`. */
  socket: string;
  credential: CredentialHeader;
  limits: ParseLimits;
  /** Exact (method, path) pairs; compared with full equality, never a pattern. */
  allow(instanceId: string): readonly (readonly [string, string])[];
  /** `pkg` only: fixed whole-match registry patterns instead of `allow` (spec 040 AC4). */
  match?(method: string, target: string): PkgTarget | undefined;
}

export const MODEL_UPSTREAM: UpstreamRule = {
  name: 'model',
  socket: 'model.sock',
  credential: 'authorization',
  limits: MODEL_LIMITS,
  allow: () => [['POST', '/v1/chat/completions'], ['GET', '/v1/models']],
};

export const DP_UPSTREAM: UpstreamRule = {
  name: 'dp',
  socket: 'dp.sock',
  credential: 'x-guling-session',
  limits: DP_LIMITS,
  allow: (id) => ['POST', 'GET', 'DELETE'].map((m) => [m, `/mcp/i/${id}`] as const),
};

/** Only mounted in profile preparation sandboxes; the stamp carries the preparation's view (`vw`, `gen`). */
export const PKG_UPSTREAM: UpstreamRule = {
  name: 'pkg',
  socket: 'pkg.sock',
  credential: 'none',
  limits: PKG_LIMITS,
  allow: () => [],
  match: matchPkg,
};

export const UPSTREAMS: readonly UpstreamRule[] = [MODEL_UPSTREAM, DP_UPSTREAM];
