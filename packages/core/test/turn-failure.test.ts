import { readFileSync } from 'node:fs';
import { KernelError } from '@guling/kernel-port';
import { describe, expect, it } from 'vitest';
import { GATEWAY_TURN_MESSAGES, TURN_FAILED, identifierRefusalMessage, turnFailureMessage } from '../src/turn-failure.ts';

// The shape DSH 0.2.2 gives a failed turn: ACP internal error wrapping the provider SDK's "<status> <gateway message>".
const rpc = (inner: string) => new KernelError('rpc-failed', `session/prompt: Internal error: turn failed: ${inner}`);

describe('turnFailureMessage', () => {
  it('shows the egress identifier refusal with its rule labels only', () => {
    expect(turnFailureMessage(rpc(`403 ${identifierRefusalMessage(['cn-id'])}`))).toBe('出域网关拒绝：内容含疑似真实标识（身份证号）');
    expect(turnFailureMessage(rpc(`403 ${identifierRefusalMessage(['cn-mobile', 'cn-id', 'cn-mobile'])}`))).toBe('出域网关拒绝：内容含疑似真实标识（手机号、身份证号）');
    expect(turnFailureMessage(rpc(`403 ${identifierRefusalMessage(['synth-mrn'])}`))).toBe('出域网关拒绝：内容含疑似真实标识（租户自定义标识）');
  });

  it('never echoes text it does not recognise (labels are rebuilt from the known set)', () => {
    const secret = '110101199003071233';
    expect(turnFailureMessage(rpc(`403 出域网关拒绝：内容含疑似真实标识（${secret}、身份证号）`))).toBe('出域网关拒绝：内容含疑似真实标识（身份证号）');
    expect(turnFailureMessage(rpc(`403 出域网关拒绝：内容含疑似真实标识（${secret}）`))).toBe('出域网关拒绝：内容含疑似真实标识');
    expect(turnFailureMessage(rpc(`500 患者 ${secret} 的结果`))).toBe(TURN_FAILED);
    expect(turnFailureMessage(new KernelError('rpc-failed'))).toBe(TURN_FAILED);
    // A fixed phrase not in the gateway-message position (e.g. quoted in a tool error) is not taken as the reason.
    expect(turnFailureMessage(rpc('tool said 审计暂不可用，已拒绝'))).toBe(TURN_FAILED);
    expect(turnFailureMessage(rpc('tool said 出域网关拒绝：内容含疑似真实标识（身份证号）'))).toBe(TURN_FAILED);
  });

  it('reads the DSH 0.2.2 shape: the provider error object after "<status>:"', () => {
    const obj = (status: number, message: string) => rpc(`${status}: ${JSON.stringify({ type: 'permission_error', code: 'egress_denied', message, rules: ['cn-id'] })}`);
    expect(turnFailureMessage(obj(403, identifierRefusalMessage(['cn-id'])))).toBe('出域网关拒绝：内容含疑似真实标识（身份证号）');
    expect(turnFailureMessage(obj(502, '模型提供商限流，请稍后再试'))).toBe('模型提供商限流，请稍后再试');
    expect(turnFailureMessage(obj(500, '患者 110101199003071233 内部错误'))).toBe(TURN_FAILED);
    expect(turnFailureMessage(rpc('403: {not json'))).toBe(TURN_FAILED);
    // Only an exact fixed text counts (not one embedded in a longer message).
    expect(turnFailureMessage(obj(403, '前缀 审计暂不可用，已拒绝'))).toBe(TURN_FAILED);
  });

  it('shows fixed gateway refusals such as provider rate limiting', () => {
    expect(turnFailureMessage(rpc('502 模型提供商限流，请稍后再试'))).toBe('模型提供商限流，请稍后再试');
    expect(turnFailureMessage(rpc('403 该实例只能使用域内模型，已拒绝'))).toBe('该实例只能使用域内模型，已拒绝');
    expect(turnFailureMessage(rpc('503 审计暂不可用，已拒绝'))).toBe('审计暂不可用，已拒绝');
    expect(turnFailureMessage(rpc('502 模型后端返回的结果无法读取'))).toBe('模型后端返回的结果无法读取');
  });

  it('names a closed or timed-out kernel; anything that is not a kernel error stays generic', () => {
    expect(turnFailureMessage(new KernelError('closed', 'session/prompt'))).toBe('本轮处理失败：内核实例已关闭');
    expect(turnFailureMessage(new KernelError('timeout'))).toBe('本轮处理失败：内核调用超时');
    expect(turnFailureMessage(new Error('403 模型提供商限流，请稍后再试'))).toBe(TURN_FAILED);
    expect(turnFailureMessage('x')).toBe(TURN_FAILED);
  });

  it('every listed text is a message the model gateway actually sends', () => {
    const sources = ['../src/model-gateway.ts', '../../../apps/model-gateway/src/http.ts', '../../../apps/model-gateway/src/listener-class.ts', '../../../apps/model-gateway/src/personal.ts']
      .map((f) => readFileSync(new URL(f, import.meta.url), 'utf8'))
      .join('\n');
    for (const m of GATEWAY_TURN_MESSAGES) expect(sources, m).toContain(`'${m}'`);
  });
});
