// Spec 023 AC17: a `RevealedValue` is built only by the reveal client from the endpoint's response.
import { describe, expect, it } from 'vitest';
import { isRevealedValue, type RevealedValue } from '../../src/evidence/revealed.ts';
import { RevealStore } from '../../src/reveal/RevealStore.ts';

const H = `h_${'a'.repeat(20)}`;

describe('REQ-DP-004 RevealedValue 品牌类型（规格 023 AC17）', () => {
  it('REQ-DP-004 事件文本不能构造 RevealedValue', () => {
    const fromEvent = { handle: H, entityType: 'patient', value: 'SYN00000001', hideAt: Date.now() + 120_000 };
    // @ts-expect-error a plain object from event text is not a RevealedValue
    const forged: RevealedValue = fromEvent;
    expect(isRevealedValue(forged)).toBe(false);
    const store = new RevealStore();
    store.put([{ handle: H, revealed: forged }]);
    expect(store.revealed()).toEqual([]);
    expect(store.get(H)).toBeUndefined();
  });
});
