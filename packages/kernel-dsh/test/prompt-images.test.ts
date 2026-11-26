// Spec 052: image prompts — the dialect declares image input per model (and request-level bounds), the driver passes ACP
// image blocks only when the instance declared `promptCapabilities.image` in its handshake.
import { describe, expect, it } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import { KernelProfile, isKernelError, type StdioChannel } from '@guling/kernel-port';
import { DshAdapter, compilePatches, dialectFor } from '../src/index.ts';
import { IMAGE_REQUEST_BOUNDS } from '../src/dialects/v0_2_2.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function fakeDsh(image: boolean) {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const prompts: acp.PromptRequest[] = [];
  const agent = new acp.AgentSideConnection(
    () =>
      ({
        initialize: async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' }, agentCapabilities: { promptCapabilities: { image, audio: false, embeddedContext: false } } }),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: 's1' }),
        cancel: async () => undefined,
        prompt: async (p: acp.PromptRequest) => {
          prompts.push(p);
          return { stopReason: 'end_turn' };
        },
      }) as acp.Agent,
    acp.ndJsonStream(toClient.writable, toAgent.readable),
  );
  const channel: StdioChannel = { readable: toClient.readable, writable: toAgent.writable, exited: new Promise(() => undefined), kill: async () => undefined };
  return { channel, prompts, agent };
}

describe('规格 052 DSH 图片提示', () => {
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.2']) {
    it(`${version}: capability promptImages; image models get input [text, image] and the request bounds`, () => {
      const adapter = new DshAdapter({ version });
      expect(adapter.capabilities.promptImages).toBe(true);
      const withImages = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'claude', imageInput: true }, { id: 'text' }], defaultModel: 'claude' } });
      const provider = (JSON.parse(compilePatches(dialectFor(version)!, withImages)[0]!.content) as { id: string; config?: { providers: Record<string, Record<string, unknown>> } }[]).find((e) => e.id === 'llm-pi-ai')!.config!.providers.guling!;
      expect(provider.models).toEqual([{ id: 'claude', input: ['text', 'image'] }, { id: 'text' }]);
      expect(provider).toMatchObject(IMAGE_REQUEST_BOUNDS);
      // Without image models the provider layer is unchanged (no bounds).
      const plain = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'text' }], defaultModel: 'text' } });
      const p2 = (JSON.parse(compilePatches(dialectFor(version)!, plain)[0]!.content) as { id: string; config?: { providers: Record<string, Record<string, unknown>> } }[]).find((e) => e.id === 'llm-pi-ai')!.config!.providers.guling!;
      expect(p2).not.toHaveProperty('maxRequestImageBytes');
    });
  }

  it('sends text then image blocks when the instance declared image prompts; image-only prompts carry no empty text', async () => {
    const dsh = fakeDsh(true);
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'claude', imageInput: true }], defaultModel: 'claude' } });
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    expect(driver.acceptsImages?.()).toBe(true);
    await driver.openSession({ workingDirectory: '/ws/u1', toolMounts: [] });
    await driver.prompt('s1', '这是什么', [{ mimeType: 'image/png', data: PNG }]);
    await driver.prompt('s1', '', [{ mimeType: 'image/png', data: PNG }]);
    expect(dsh.prompts.map((p) => p.prompt)).toEqual([
      [{ type: 'text', text: '这是什么' }, { type: 'image', mimeType: 'image/png', data: PNG }],
      [{ type: 'image', mimeType: 'image/png', data: PNG }],
    ]);
  });

  it('refuses images when the instance did not declare image prompts (nothing is sent)', async () => {
    const dsh = fakeDsh(false);
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'text' }], defaultModel: 'text' } });
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    expect(driver.acceptsImages?.()).toBe(false);
    await driver.openSession({ workingDirectory: '/ws/u1', toolMounts: [] });
    const error = await driver.prompt('s1', 'x', [{ mimeType: 'image/png', data: PNG }]).catch((e: unknown) => e);
    expect(isKernelError(error, 'rpc-failed')).toBe(true);
    expect(dsh.prompts).toHaveLength(0);
  });
});
