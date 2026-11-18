import { describe, expect, it } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import { KernelProfile, isKernelError, type HarnessEvent, type StdioChannel } from '@guling/kernel-port';
import { DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'orch' }], defaultModel: 'orch' } });
const CRED = 'gls_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** An in-memory stand-in for DSH's ACP server. */
function fakeDsh(version: string, behaviour: { hang?: boolean } = {}) {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  let exit!: (v: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exit = r));
  const permissionAnswers: acp.RequestPermissionResponse[] = [];
  const agentSide = new acp.AgentSideConnection(
    (conn) =>
      ({
        initialize: async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: version === 'other-agent' ? 'some-other-agent' : 'deepseek-harness-acp', version: '0.0.1' } }),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: 's1' }),
        cancel: async () => undefined,
        prompt: async () => {
          await conn.sessionUpdate({ sessionId: 's1', update: { sessionUpdate: 'plan', entries: [], _meta: { headers: { 'x-guling-session': CRED } } } as never });
          await conn.sessionUpdate({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } });
          permissionAnswers.push(
            await conn.requestPermission({
              sessionId: 's1',
              toolCall: { toolCallId: 't1', title: `write ${CRED}` },
              options: [
                { optionId: 'a', name: 'Allow', kind: 'allow_once' },
                { optionId: 'r', name: 'Reject', kind: 'reject_once' },
              ],
            }),
          );
          if (behaviour.hang) await new Promise(() => undefined);
          return { stopReason: 'end_turn' };
        },
      }) as acp.Agent,
    acp.ndJsonStream(toClient.writable, toAgent.readable),
  );
  const channel: StdioChannel = { readable: toClient.readable, writable: toAgent.writable, exited, kill: async () => exit({ code: 0, signal: null }) };
  return { channel, permissionAnswers, exit, agentSide };
}

describe('DSH ACP 驱动', () => {
  it('REQ-KER-004 rejects every permission request and reports it', async () => {
    const dsh = fakeDsh('0.2.2-rc.1');
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    const events: HarnessEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.openSession({ workingDirectory: '/ws/u1', toolMounts: [] });
    expect(await driver.prompt('s1', 'x')).toEqual({ stopReason: 'end_turn' });
    expect(dsh.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'r' } }]);
    expect(events).toContainEqual({ type: 'permission.requested', sessionId: 's1', title: 'write [REDACTED]', decision: 'rejected', toolCallId: 't1' });
  });

  it('REQ-SES-006 keeps unknown notifications as kernel.unknown with credentials redacted', async () => {
    const dsh = fakeDsh('0.2.2-rc.1');
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    const events: HarnessEvent[] = [];
    driver.onEvent((e) => events.push(e));
    await driver.prompt('s1', 'x');
    const unknown = events.find((e) => e.type === 'kernel.unknown');
    expect(unknown).toMatchObject({ kind: 'session/update:plan' });
    expect(JSON.stringify((unknown as { raw: unknown }).raw)).not.toContain('s1');
    expect(JSON.stringify(events)).not.toContain(CRED);
    expect(events).toContainEqual({ type: 'message.delta', sessionId: 's1', text: 'hi' });
  });

  it('REQ-KER-001 refuses a kernel whose ACP agent identity does not match the dialect', async () => {
    const dsh = fakeDsh('other-agent');
    await expect(new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile)).rejects.toSatisfy((e) => isKernelError(e, 'unsupported-version'));
  });

  it('REQ-SES-006 fails pending calls with closed when the instance exits', async () => {
    const dsh = fakeDsh('0.2.2-rc.1', { hang: true });
    const driver = await new DshAdapter({ version: '0.2.2-rc.1' }).connect(dsh.channel, profile);
    const events: HarnessEvent[] = [];
    driver.onEvent((e) => events.push(e));
    const pending = driver.prompt('s1', 'x');
    await new Promise((r) => setTimeout(r, 50));
    dsh.exit({ code: 1, signal: null });
    await expect(pending).rejects.toSatisfy((e) => isKernelError(e, 'closed'));
    expect(events).toContainEqual({ type: 'instance.exited', sessionId: '*', code: 1, signal: null });
  });
});
