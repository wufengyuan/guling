// The reason a failed turn shows the user (`turn.failed.message`). The kernel's error detail is never shown as such: it may
// carry request or model text. Only fixed texts of the model gateway's own refusals (closed list below) are recognised in
// it, and the identifier refusal is rebuilt from known labels; anything else stays the generic message (fail closed).
import { isKernelError } from '@guling/kernel-port';

export const TURN_FAILED = '本轮处理失败';

/** User-facing labels of the egress identifier rules (rule names only — never the matched text). */
const IDENTIFIER_LABELS: Readonly<Record<string, string>> = {
  'cn-id': '身份证号',
  'cn-mobile': '手机号',
  'l3-marker': '高敏数据标记',
  'supervisor-identifier': '监督模型复核判定',
};
const CUSTOM_LABEL = '租户自定义标识';
const KNOWN_LABELS = new Set([...Object.values(IDENTIFIER_LABELS), CUSTOM_LABEL]);
const IDENTIFIER_PREFIX = '出域网关拒绝：内容含疑似真实标识';

/** The gateway's refusal for identifier findings (rule names → labels, de-duplicated, in order). */
export function identifierRefusalMessage(rules: readonly string[]): string {
  const labels = [...new Set(rules.map((r) => IDENTIFIER_LABELS[r] ?? CUSTOM_LABEL))];
  return labels.length === 0 ? IDENTIFIER_PREFIX : `${IDENTIFIER_PREFIX}（${labels.join('、')}）`;
}

/**
 * Fixed texts of model-gateway refusals a member can meet in a turn (each is a `GatewayError` message; a test keeps the
 * list in step with the gateway sources).
 */
export const GATEWAY_TURN_MESSAGES: readonly string[] = [
  '模型提供商拒绝了 API 密钥：请管理员在“设置 › 模型”中检查并更新密钥',
  '模型提供商找不到该模型或地址：请管理员在“设置 › 模型”中检查 Base URL 与模型名',
  '该实例上的会话含高敏数据，不能使用可能出域的模型',
  '请求包含不能检查的内容（图片等），已拒绝出域',
  '没有可用的域内模型，创作会话暂不可用',
  '当前不在对话回合中，模型请求被拒绝',
  '实例并发请求过多，请稍后再试',
  '该实例只能使用域内模型，已拒绝',
  '模型后端返回的结果无法读取',
  '模型提供商限流，请稍后再试',
  '该模型只属于添加它的成员',
  '出域复核失败，已拒绝',
  '出域检查失败，已拒绝',
  '审计暂不可用，已拒绝',
  '该模型未分配给本空间',
  '该模型不支持图片输入',
  '模型后端暂不可用',
  '模型后端返回错误',
  '模型密钥暂不可用',
];

// The gateway's message as the kernel reports it: right after the HTTP status, either as text ("403 <message>") or as the
// provider's error object ("403: {"type":…,"message":"<message>"}", DSH 0.2.2). Only a message that is exactly one of the
// fixed texts counts, so a phrase quoted elsewhere in the detail (e.g. inside a tool error) is never taken as the reason
// (security review L1).
const STATUS_THEN_REST = /(?:^|[\s:])[45]\d\d:? ([^\n]{1,2000})$/;
function gatewayMessage(detail: string): string | undefined {
  // Only the end of the detail is read (bounded regex work on a long detail; security re-review).
  const rest = STATUS_THEN_REST.exec(detail.slice(-4096))?.[1]?.trim();
  if (rest === undefined) return undefined;
  if (!rest.startsWith('{')) return rest;
  try {
    const body = JSON.parse(rest) as { message?: unknown; error?: { message?: unknown } };
    const m = body.message ?? body.error?.message;
    return typeof m === 'string' ? m : undefined;
  } catch {
    return undefined;
  }
}
const IDENTIFIER_EXACT = new RegExp(`^${IDENTIFIER_PREFIX}(?:（([^（）]{1,80})）)?$`);

/** The message of a failed turn: a recognised gateway refusal, a kernel availability error, or the generic text. */
export function turnFailureMessage(error: unknown): string {
  if (!isKernelError(error)) return TURN_FAILED;
  if (error.code === 'closed' || error.code === 'timeout') return `${TURN_FAILED}：${error.message}`;
  const message = typeof error.detail === 'string' ? gatewayMessage(error.detail) : undefined;
  if (message === undefined) return TURN_FAILED;
  const id = IDENTIFIER_EXACT.exec(message);
  if (id !== null) {
    // Rebuilt from known labels only: an unknown piece is dropped, never echoed.
    const labels = (id[1] ?? '').split('、').filter((l) => KNOWN_LABELS.has(l));
    return labels.length === 0 ? IDENTIFIER_PREFIX : `${IDENTIFIER_PREFIX}（${[...new Set(labels)].join('、')}）`;
  }
  return GATEWAY_TURN_MESSAGES.includes(message) ? message : TURN_FAILED;
}
