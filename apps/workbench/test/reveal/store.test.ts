// Spec 023 AC10 / AC11 (NFR-PRIV-001): the reveal store keeps minted values in memory only, expires them after 120
// seconds, clears on demand, never touches Web Storage / IndexedDB / history / URL, and replaces shown values before send.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revealApi } from '../../src/evidence/revealed.ts';
import { RevealStore } from '../../src/reveal/RevealStore.ts';
import { mockApi } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const S = '55555555-5555-4555-8555-555555555555';
const H1 = `h_${'a'.repeat(20)}`;
const H2 = `h_${'b'.repeat(20)}`;

describe('NFR-PRIV-001 已显示的值只在内存（规格 023 AC10）', () => {
  it('NFR-PRIV-001 已显示的值在到期、页面隐藏、登出与 401 时清除，从不调用存储接口', async () => {
    const touched: string[] = [];
    for (const [obj, name] of [[localStorage, 'localStorage'], [sessionStorage, 'sessionStorage']] as const) {
      vi.spyOn(obj, 'setItem').mockImplementation(() => void touched.push(name));
    }
    const push = vi.spyOn(history, 'pushState').mockImplementation(() => void touched.push('pushState'));
    const replace = vi.spyOn(history, 'replaceState').mockImplementation(() => void touched.push('replaceState'));
    const idb = vi.fn();
    vi.stubGlobal('indexedDB', { open: idb });
    mockApi({ [`POST /api/sessions/${S}/handle-reveals`]: { body: { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }, { handle: H2, status: 'withheld', reason: 'not-disclosed' }], hideAfterSeconds: 120 } } });
    let t = 1_000_000;
    const store = new RevealStore(() => t);
    store.put(await revealApi.session(S, [H1, H2], t));
    expect(store.revealed().map((v) => v.value)).toEqual(['SYN00000001']);
    expect(store.get(H2)).toEqual({ withheld: 'not-disclosed', retryAt: t + 60_000 });
    expect(store.mayRequest(H2)).toBe(false);
    t += 119_000;
    expect(store.revealed()).toHaveLength(1);
    t += 1_000;
    expect(store.revealed()).toHaveLength(0);
    expect(store.mayRequest(H2)).toBe(true);
    store.put(await revealApi.session(S, [H1], t));
    store.clear(); // what page-hidden, logout, 401 and unmount call
    expect(store.revealed()).toHaveLength(0);
    expect(touched).toEqual([]);
    expect(idb).not.toHaveBeenCalled();
    push.mockRestore();
    replace.mockRestore();
  });

  it('REQ-DP-004 发送前把已显示的值替换回句柄（长度 ≥ 4，长的先替换）', async () => {
    mockApi({ [`POST /api/sessions/${S}/handle-reveals`]: { body: { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN0001' }, { handle: H2, status: 'revealed', entityType: 'patient', value: 'SYN00012' }], hideAfterSeconds: 120 } } });
    const store = new RevealStore();
    store.put(await revealApi.session(S, [H1, H2]));
    expect(store.replaceInText('请查 SYN00012 和 SYN0001')).toEqual({ text: `请查 ${H2} 和 ${H1}`, replaced: true });
    expect(store.replaceInText('无关文本')).toEqual({ text: '无关文本', replaced: false });
  });
});
