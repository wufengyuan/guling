// Software KEK gate (spec 021 AC9): the sm suite's software provider keeps KEKs as service-readable KV entries (R30), so
// it needs an explicit GULING_ALLOW_SOFT_SM_KEK=1 and logs an alert at every start; in production (NODE_ENV other than
// development / test, unset included) it is refused unless GULING_ACCEPT_SOFT_SM_KEK_RISK=1 as well.
export class SoftKekRefused extends Error {
  override name = 'SoftKekRefused';
}

export function softKekGate(env: Record<string, string | undefined>, log: (e: Record<string, unknown>) => void): void {
  if (env.GULING_ALLOW_SOFT_SM_KEK !== '1') throw new SoftKekRefused('国密模式的软件 KEK 须显式设置 GULING_ALLOW_SOFT_SM_KEK=1（或接入密码机）');
  const production = env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';
  if (production && env.GULING_ACCEPT_SOFT_SM_KEK_RISK !== '1') throw new SoftKekRefused('生产环境使用软件 KEK 还须设置 GULING_ACCEPT_SOFT_SM_KEK_RISK=1（风险 R30）');
  log({ level: 'alert', event: 'crypto.soft-kek', detail: '软件 KEK：密钥为服务可读的 KV 条目，不是经认证的密码模块（风险 R30）', production });
}
