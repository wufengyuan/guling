// Verifier-side algorithm selection (spec 021 AC5, NFR-SEC-003): the algorithm is chosen only by the identifier the data
// carries, and only from the set the verifier allows for its suite. A missing, unknown or disallowed identifier refuses;
// nothing is ever retried with another algorithm.
import { createHash, type BinaryLike } from 'node:crypto';
import { sm3 } from './sm-primitives.ts';
import type { CheckpointSigAlg } from './checkpoint-signer.ts';
import type { HandleScheme } from './handles.ts';
import type { CryptoSuite, HashFn, HashName } from './suite.ts';

const HASHES: Readonly<Record<HashName, HashFn>> = Object.freeze({
  sha256: { name: 'sha256', digest: (d: BinaryLike) => createHash('sha256').update(d).digest(), hex: (d: BinaryLike) => createHash('sha256').update(d).digest('hex') },
  sm3: { name: 'sm3', digest: (d: BinaryLike) => sm3(d), hex: (d: BinaryLike) => sm3(d).toString('hex') },
});

export const isHashName = (v: unknown): v is HashName => v === 'sha256' || v === 'sm3';

/** The hash a stored identifier names, or undefined (unknown → the caller refuses). */
export const hashByName = (name: unknown): HashFn | undefined => (isHashName(name) ? HASHES[name] : undefined);

export class AlgorithmRefused extends Error {
  override name = 'AlgorithmRefused';
  readonly code = 'crypto-integrity' as const;
}

export interface Verifiers {
  /** Audit-row and acknowledgement hashes accepted: intl {sha256}; sm {sha256 (stored before the switch), sm3}. */
  readonly auditAlgs: ReadonlySet<HashName>;
  /** Checkpoint body versions accepted: intl {1, 2}; sm {1, 2, 3} (monotonic and coverage rules apply on top). */
  readonly checkpointVersions: ReadonlySet<number>;
  /** Checkpoint signature key algorithms accepted: intl {Ed25519}; sm {Ed25519, SM2}. */
  readonly checkpointSigAlgs: ReadonlySet<CheckpointSigAlg>;
  /** Entity-handle schemes accepted: intl {1}; sm {1, 2} (scheme 1 tenants keep theirs after a switch). */
  readonly handleSchemes: ReadonlySet<HandleScheme>;
  /**
   * Relay stamp versions accepted (spec 021 table A A1): intl {1}; sm {2}. Stamps live 30 s and every host restarts with
   * the switch, so no version of the other suite is ever accepted.
   */
  readonly stampVersions: ReadonlySet<1 | 2>;
  /** The hash named by `alg` if allowed; throws AlgorithmRefused otherwise. */
  hash(alg: unknown): HashFn;
}

export function verifiersFor(suite: CryptoSuite): Verifiers {
  const auditAlgs = new Set<HashName>(suite.hash.name === 'sm3' ? ['sha256', 'sm3'] : ['sha256']);
  const checkpointVersions = new Set<number>(suite.checkpoint.version === 3 ? [1, 2, 3] : [1, 2]);
  const checkpointSigAlgs = new Set<CheckpointSigAlg>(suite.checkpoint.sigAlg === 'SM2' ? ['Ed25519', 'SM2'] : ['Ed25519']);
  const handleSchemes = new Set<HandleScheme>(suite.handleScheme === 2 ? [1, 2] : [1]);
  const stampVersions = new Set<1 | 2>([suite.stampVersion]);
  return {
    stampVersions,
    auditAlgs,
    checkpointVersions,
    checkpointSigAlgs,
    handleSchemes,
    hash(alg) {
      const h = hashByName(alg);
      if (h === undefined || !auditAlgs.has(h.name)) throw new AlgorithmRefused(`algorithm ${JSON.stringify(String(alg)).slice(0, 20)} is not allowed`);
      return h;
    },
  };
}
