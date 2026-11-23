// Prototype P0-2 (b): every console data dialog shows what went wrong in Chinese together with the next step. Codes come
// from data-gateway.yaml; the server's own Chinese message is the fallback (it already carries the next step for the
// runner and credential-store cases). Never shows a credential value (the server never returns one).
import { message } from 'antd';
import { ApiError } from '../../api/client.ts';

const NEXT: Record<string, string> = {
  'source-not-allowed': '数据源不在平台为本单位维护的允许范围内，或无法解析（具体原因已记入审计）。请联系平台管理员在"数据源允许清单"中为本单位加入该地址与端口后重试。',
  'hostname-invalid': '主机名不合法：只接受 DNS 主机名（例如 his-db.example.internal），不接受 IP 地址、localhost 或单段名称。请改正后重试。',
  'source-exists': '该数据源或名称已经登记过。请换一个名称，或直接在列表中使用已登记的数据源。',
  'source-in-use': '该数据源仍被数据插件绑定。请先到数据插件详情页改绑或解绑，再删除。',
  'credential-missing': '有凭据引用还没有写入凭据。请先在"数据源"页的"数据源凭据"中写入该引用，再保存绑定。',
  'credential-shared': '该凭据引用已被另一个数据插件使用。请在"数据源凭据"中写入一个新的引用，再在这里填写它。',
  'account-ack-required': '请勾选"已确认该账号为最小权限的只读账号"后再保存。',
  'credential-rotation-required': '该插件的凭据曾被回显，必须先轮换：请在"数据源"页的"数据源凭据"中重新写入同一引用的凭据，再点"重新启动"。',
  'confirmation-loosens': '确认值只能比声明更严格（级别更高、用途更少）。请调整后重新确认。',
  'signature-changed': '工具已经变化。请刷新页面，按新观察到的签名重新确认。',
  'tool-blocked': '该工具被安全检查拦截，不能确认。请联系插件提供方。',
  'write-unsupported': '写工具暂不支持，无需确认。',
  'roles-invalid': '角色超出租户管理员设定的上限。请在上限内选择。',
  'audit-unavailable': '审计暂时不可用，操作没有生效。请稍后重试；持续出现请联系运维。',
  'data-plugin-forbidden': '只有本单位的租户管理员可以执行此操作。',
  'state-conflict': '状态已经变化。请刷新页面后重试。',
  'not-found': '对象不存在或已被删除。请刷新页面。',
  'result-too-large': '数量超过控制台可显示的上限，请联系运维。',
};

/** The text for a failed console data call: the code's explanation and next step, else the server's message. */
export function dataErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const known = NEXT[e.code];
    if (known !== undefined) return e.code === 'credential-missing' && e.details.length > 0 ? `凭据引用 ${e.details.join('、')} 还没有写入凭据。请先在"数据源"页的"数据源凭据"中写入，再保存绑定。` : known;
    const details = e.details.length > 0 ? `（${e.details.join('；')}）` : '';
    return `${e.message}${details}`;
  }
  if (e instanceof TypeError) return '网络连接失败，请检查网络后重试。';
  return e instanceof Error ? e.message : String(e);
}

/** Like the console's `attemptOk`, with these texts: true when the call succeeded, else a toast with the next step. */
export async function dataAttempt(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    void message.error(dataErrorText(e));
    return false;
  }
}
