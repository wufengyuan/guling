// The README example must keep working: start it and call it like the bus does.
import { describe, expect, it } from 'vitest';
import { wardConnector } from '../examples/hello-connector.ts';
import { callToken, rpc, testSigner } from '../src/testing.ts';

describe('REQ-DP-008 README 示例连接器可用（规格 010 AC5）', () => {
  it('filters by scope: own returns only the member\'s patients, space returns all', async () => {
    const signer = testSigner();
    const running = await wardConnector(signer.exportPem().publicPem, signer.kid).listen();
    try {
      const base = { tenantId: 't', spaceId: 's', sessionId: 'x', purpose: 'clinical' as const, level: 'L2' as const };
      const own = await rpc(running.url, callToken(signer, 'ward', 'bed_list', { ...base, memberId: 'dr-a', scope: 'own' }), 'tools/call', { name: 'bed_list', arguments: { ward: '3 病区' } });
      expect(own.body.result.structuredContent.beds.map((b: { bed: string }) => b.bed)).toEqual(['3-01']);
      const space = await rpc(running.url, callToken(signer, 'ward', 'bed_list', { ...base, memberId: 'dr-a', scope: 'space' }), 'tools/call', { name: 'bed_list', arguments: { ward: '3 病区' } });
      expect(space.body.result.structuredContent.beds).toHaveLength(2);
    } finally {
      await running.close();
    }
  });
});
