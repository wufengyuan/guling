// Spec 044 (coordinator decision 4, design 5): the data gateway configuration of the data plane.
import { describe, expect, it } from 'vitest';
import { dataGatewayConfig, dgateConfig } from '../src/data-config.ts';

const read = (f: string) => (f.endsWith('password') ? 'synthetic-valkey-password\n' : `-----BEGIN CERTIFICATE-----\n${f}\n`);
const base = { DATA_RUNNERS: 'data-runner-t1:11111111-1111-4111-8111-111111111111@https://172.30.140.20:8443', DATA_RUNNER_CA_FILE: 'ca', DATA_RUNNER_CERT_FILE: 'cert', DATA_RUNNER_KEY_FILE: 'key', DATA_GATEWAY_VALKEY: 'valkey:6379', DATA_GATEWAY_VALKEY_PASSWORD_FILE: '/run/secrets/password' };

describe('数据网关配置', () => {
  it('REQ-DP-010 数据挂载的结果长度上限缺省 8000 且配置只能在 2000 到 16000 之间', () => {
    expect(dataGatewayConfig(base, read)!.maxChars).toBe(8000);
    expect(dataGatewayConfig({ ...base, DATA_GATEWAY_RESULT_MAX_CHARS: '16000' }, read)!.maxChars).toBe(16000);
    expect(dataGatewayConfig({ ...base, DATA_GATEWAY_RESULT_MAX_CHARS: '2000' }, read)!.maxChars).toBe(2000);
    for (const bad of ['16001', '1999', '20000', 'x']) expect(() => dataGatewayConfig({ ...base, DATA_GATEWAY_RESULT_MAX_CHARS: bad }, read), bad).toThrow(/between 2000 and 16000/);
    // Even without runners the bound is enforced.
    expect(() => dataGatewayConfig({ DATA_GATEWAY_RESULT_MAX_CHARS: '17000' }, read)).toThrow(/between 2000 and 16000/);
    expect(dataGatewayConfig({}, read)).toBeUndefined();
  });

  it('REQ-DP-010 DATA_RUNNERS 按租户静态固定，格式不符即拒绝启动', () => {
    expect(dataGatewayConfig(base, read)).toMatchObject({ runners: [{ runnerId: 'data-runner-t1', tenantId: '11111111-1111-4111-8111-111111111111', url: 'https://172.30.140.20:8443' }] });
    for (const bad of ['r1@https://x', 'r1:not-a-uuid@https://x', 'r1:11111111-1111-4111-8111-111111111111@http://x', `${base.DATA_RUNNERS},${base.DATA_RUNNERS}`]) expect(() => dataGatewayConfig({ ...base, DATA_RUNNERS: bad }, read), bad).toThrow(/DATA_RUNNERS/);
  });

  it('REQ-DP-010 限速与节流（dgate）有自己的配置，个人或创作监听存在时必填，与 DATA_RUNNERS 无关（安全审查 L8）', () => {
    const vk = { DATA_GATEWAY_VALKEY: 'valkey:6379', DATA_GATEWAY_VALKEY_PASSWORD_FILE: '/run/secrets/password' };
    expect(dgateConfig(vk, read, true)).toEqual({ rpm: 60, perTurn: 200, valkey: { host: 'valkey', port: 6379, user: 'dgate', password: 'synthetic-valkey-password' } });
    expect(() => dgateConfig({}, read, true)).toThrow(/DATA_GATEWAY_VALKEY/);
    expect(() => dgateConfig({ DATA_GATEWAY_VALKEY: 'valkey:6379' }, read, true)).toThrow(/DATA_GATEWAY_VALKEY_PASSWORD_FILE/);
    expect(dgateConfig({}, read, false)).toBeUndefined();
    expect(dgateConfig(vk, read, false)).toMatchObject({ rpm: 60 });
    expect(() => dgateConfig({ ...vk, DATA_GATEWAY_RPM: '0' }, read, true)).toThrow(/DATA_GATEWAY_RPM/);
    expect(() => dgateConfig({ ...vk, DATA_GATEWAY_VALKEY: 'nope' }, read, true)).toThrow(/DATA_GATEWAY_VALKEY/);
  });
});
