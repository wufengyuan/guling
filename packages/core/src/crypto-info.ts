// GET /api/admin/crypto (spec 021 AC13): the deployment's crypto suite. Readable by platform admins, tenant admins and
// auditors of the tenant; `provider` and `softKek` only for platform admins (absent keys, not null, for the others).
import { authorize, can, type Principal } from './authz.ts';

export interface CryptoSuiteState {
  suite: 'intl' | 'sm';
  switchedAt: Date | null;
  finalizedAt: Date | null;
}
export interface CryptoInfoSource {
  state(): Promise<CryptoSuiteState>;
  readonly algorithms: { signature: 'Ed25519' | 'SM2'; hash: 'sha256' | 'sm3'; cipher: 'aes-256-gcm' | 'sm4-ctr-hmac-sm3' };
  readonly provider: string;
  readonly softKek: boolean;
}

export async function cryptoSuiteInfo(p: Principal, src: CryptoInfoSource) {
  authorize(p, 'crypto.read');
  const s = await src.state();
  return {
    suite: s.suite,
    switchedAt: s.switchedAt?.toISOString() ?? null,
    finalizedAt: s.finalizedAt?.toISOString() ?? null,
    algorithms: { ...src.algorithms },
    ...(can(p, 'platform.crypto.provider') ? { provider: src.provider, softKek: src.softKek } : {}),
  };
}
