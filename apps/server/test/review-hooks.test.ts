// Spec 049 security review L5: the review hooks of the composition root re-judge review trials after every review-changing
// market operation — also when the operation fails — and after the lapse job (lapsed package decisions), also on failure.
import { describe, expect, it } from 'vitest';
import { REVIEW_CHANGING_OPS, withLapseHook, withReviewHooks } from '../src/composition.ts';
import type { MarketApi } from '../src/market-api.ts';

describe('规格 049 安全审查 L5 审核钩子', () => {
  it('REQ-PLG-004 审核状态变化的市场操作在成功与失败时都触发对账，包决定过期任务同样触发', async () => {
    let changed = 0;
    const api = Object.fromEntries(REVIEW_CHANGING_OPS.map((op) => [op, async () => {
      if (op === 'revokePackageDecision') throw new Error('half done');
      return { op };
    }])) as unknown as MarketApi;
    const hooked = withReviewHooks(api, () => void changed++);
    for (const op of REVIEW_CHANGING_OPS) {
      const call = hooked[op]!({} as never);
      if (op === 'revokePackageDecision') await expect(call).rejects.toThrow('half done');
      else await expect(call).resolves.toEqual({ op });
    }
    expect(changed).toBe(REVIEW_CHANGING_OPS.length);
    expect(REVIEW_CHANGING_OPS).toEqual(expect.arrayContaining(['recheckPlatformMarketVersion', 'resolveRevocationRequest', 'revokePackageDecision']));

    let lapsed = 0;
    expect(await withLapseHook(async () => 3, () => void lapsed++)()).toBe(3);
    await expect(withLapseHook(async () => {
      throw new Error('db down');
    }, () => void lapsed++)()).rejects.toThrow('db down');
    expect(lapsed).toBe(2);
  });
});
