// The two relay upstreams of a personal instance (spec 039 design 5 "upstreams.ts"): methods, exact paths and the one
// credential header each upstream accepts. The prototype's package-registry upstream is not part of 9.1.
import { DP_LIMITS, MODEL_LIMITS, type ParseLimits } from './parse.ts';

export type UpstreamName = 'model' | 'dp';
export type CredentialHeader = 'authorization' | 'x-guling-session';

export interface UpstreamRule {
  name: UpstreamName;
  /** Socket file name inside the instance's `up/`. */
  socket: string;
  credential: CredentialHeader;
  limits: ParseLimits;
  /** Exact (method, path) pairs; compared with full equality, never a pattern. */
  allow(instanceId: string): readonly (readonly [string, string])[];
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

export const UPSTREAMS: readonly UpstreamRule[] = [MODEL_UPSTREAM, DP_UPSTREAM];
