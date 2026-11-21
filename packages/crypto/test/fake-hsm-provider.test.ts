// Spec 021 AC9: the cipher-machine test double passes the CryptoProvider port contract.
import { FakeHsmProvider } from './fake-hsm-provider.ts';
import { providerContract } from './provider-contract.ts';

providerContract('FakeHsmProvider', async () => {
  const p = new FakeHsmProvider();
  return {
    provider: p,
    prefix: 'hsm:fake:',
    rotate: async (kek) => p.rotate(kek),
    retire: async (kek, below) => p.retire(kek, below),
    rotateSm2: async (ref) => p.rotateSm2(ref),
  };
});
