// Spec 023 AC18 (security review M3): the leak run's recorder can never be enabled outside the compose-dev isolation profile.
import { describe, expect, it } from 'vitest';
import { testRecorderFile } from '../src/index.ts';

const ok = { GULING_TEST_RECORDER: 'isolation', GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_BUILD: '1', NODE_ENV: 'production', GULING_TEST_RECORDER_FILE: '/run/guling-record/dp.ndjson' };

describe('NFR-PRIV-001 测试录制器只在 compose-dev 的 isolation profile 中可用（规格 023 安全审查 M3）', () => {
  it('NFR-PRIV-001 测试录制器在生产形态不可启用：任何其他组合拒绝启动', () => {
    expect(testRecorderFile({})).toBeUndefined();
    expect(testRecorderFile({ GULING_TEST_RECORDER: '' })).toBeUndefined();
    expect(testRecorderFile(ok)).toBe('/run/guling-record/dp.ndjson');
    for (const bad of [
      { ...ok, GULING_DEPLOYMENT: undefined },
      { ...ok, GULING_DEPLOYMENT: 'production' },
      { ...ok, GULING_DEPLOYMENT: 'k8s' },
      { ...ok, GULING_DEV_BUILD: undefined },
      { ...ok, GULING_DEV_BUILD: '0' },
      { ...ok, GULING_DEV_BUILD: 'true' },
      { ...ok, GULING_TEST_RECORDER: '1' },
      { ...ok, GULING_TEST_RECORDER: 'true' },
      { ...ok, GULING_TEST_RECORDER_FILE: '/tmp/x.ndjson' },
      { ...ok, GULING_TEST_RECORDER_FILE: '/run/guling-record/../etc/x' },
      { ...ok, GULING_TEST_RECORDER_FILE: undefined },
    ]) expect(() => testRecorderFile(bad as Record<string, string | undefined>), JSON.stringify(bad)).toThrow(/only allowed/);
  });
});
