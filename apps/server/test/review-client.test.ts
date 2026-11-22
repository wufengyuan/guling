// Spec 022 security review M2: the server's review endpoint address is required in production.
import { describe, expect, it } from 'vitest';
import { reviewUrlOf } from '../src/review-client.ts';

describe('REQ-DP-005 server 的复核地址（规格 022 安全审查 M2）', () => {
  it('REQ-DP-005 server 生产缺少复核地址拒绝启动', () => {
    expect(() => reviewUrlOf({ NODE_ENV: 'production' })).toThrow(/MODEL_GATEWAY_REVIEW_URL/);
    expect(reviewUrlOf({ NODE_ENV: 'production', GULING_DEPLOYMENT: 'compose-dev' })).toBeUndefined();
    expect(reviewUrlOf({ NODE_ENV: 'test' })).toBeUndefined();
    expect(reviewUrlOf({ NODE_ENV: 'production', MODEL_GATEWAY_REVIEW_URL: 'http://172.30.10.60:8094' })).toBe('http://172.30.10.60:8094');
    expect(() => reviewUrlOf({ MODEL_GATEWAY_REVIEW_URL: 'ftp://x' })).toThrow();
  });
});
