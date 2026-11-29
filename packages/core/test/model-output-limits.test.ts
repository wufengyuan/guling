// 2026-11-29 (spec 054 note): per-model reply caps — name-family defaults, set values and the gateway's clamp.
import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL, clampOutputTokens, defaultMaxOutputTokens, effectiveMaxOutputTokens, outputTokensOk, profileReplyCap } from '../src/index.ts';

describe('2026-11-29 按模型的回复上限', () => {
  it('REQ-MOD-001 按模型名族的缺省：Claude Haiku 4.5 64000、其他 Claude 32000、deepseek-chat 8192、未知 8192', () => {
    expect(defaultMaxOutputTokens('claude-haiku-4-5')).toBe(64_000);
    expect(defaultMaxOutputTokens('claude-haiku-4-5-20251001')).toBe(64_000);
    expect(defaultMaxOutputTokens('anthropic/claude-haiku-4.5')).toBe(64_000);
    expect(defaultMaxOutputTokens('claude-opus-4-1')).toBe(32_000);
    expect(defaultMaxOutputTokens('claude-sonnet-4-5')).toBe(32_000);
    expect(defaultMaxOutputTokens('claude-3-5-sonnet-latest')).toBe(8192);
    expect(defaultMaxOutputTokens('claude-3-haiku-20240307')).toBe(4096);
    expect(defaultMaxOutputTokens('deepseek-chat')).toBe(8192);
    expect(defaultMaxOutputTokens('DeepSeek-Chat')).toBe(8192);
    expect(defaultMaxOutputTokens('deepseek-reasoner')).toBe(32_768);
    expect(defaultMaxOutputTokens('qwen2.5-72b-instruct')).toBe(8192);
    expect(defaultMaxOutputTokens('')).toBe(8192);
  });

  it('REQ-MOD-001 设置的值优先；不合规的值按缺省', () => {
    expect(effectiveMaxOutputTokens(4096, 'claude-haiku-4-5')).toBe(4096);
    expect(effectiveMaxOutputTokens(null, 'claude-haiku-4-5')).toBe(64_000);
    expect(effectiveMaxOutputTokens(undefined, 'deepseek-chat')).toBe(8192);
    expect(effectiveMaxOutputTokens(10, 'deepseek-chat')).toBe(8192);
    for (const bad of [255, 1_048_577, 1.5, Number.NaN, '4096', null]) expect(outputTokensOk(bad)).toBe(false);
    expect(outputTokensOk(256) && outputTokensOk(1_048_576)).toBe(true);
  });

  it('REQ-MOD-001 内核配置的上限：平台缺省模型 32768，目录行按设置或名族，无目录行按未知缺省', () => {
    expect(profileReplyCap(DEFAULT_MODEL, undefined)).toBe(32_768);
    expect(profileReplyCap('deepseek.deepseek-chat', { backendModel: 'deepseek-chat', maxOutputTokens: null })).toBe(8192);
    expect(profileReplyCap('haiku', { backendModel: 'claude-haiku-4-5' })).toBe(64_000);
    expect(profileReplyCap('x', { backendModel: 'claude-haiku-4-5', maxOutputTokens: 1000 })).toBe(1000);
    expect(profileReplyCap('nowhere', undefined)).toBe(8192);
  });

  it('REQ-EGR-001 网关收紧：超出上限或不合规的 max_tokens / max_completion_tokens 改为上限；缺省或 null 不动；不改原对象', () => {
    const body = { model: 'm', max_completion_tokens: 126_000, max_tokens: 100 };
    const out = clampOutputTokens(body, 8192);
    expect(out).toEqual({ model: 'm', max_completion_tokens: 8192, max_tokens: 100 });
    expect(body.max_completion_tokens).toBe(126_000);
    expect(clampOutputTokens({ max_tokens: 8192 }, 8192)).toEqual({ max_tokens: 8192 });
    for (const bad of ['99999', 1.5, 0, -1, true, {}, Number.POSITIVE_INFINITY]) expect(clampOutputTokens({ max_tokens: bad }, 8192)).toEqual({ max_tokens: 8192 });
    const untouched = { model: 'm', max_tokens: null };
    expect(clampOutputTokens(untouched, 8192)).toBe(untouched);
    expect(clampOutputTokens({ model: 'm' }, 8192)).toEqual({ model: 'm' });
    // A broken cap never disables the clamp.
    expect(clampOutputTokens({ max_tokens: 50_000 }, Number.NaN)).toEqual({ max_tokens: 8192 });
  });
});
