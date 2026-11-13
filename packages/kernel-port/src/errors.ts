export type KernelErrorCode = 'unsupported-version' | 'missing-capability' | 'invalid-profile' | 'launch-failed' | 'not-ready' | 'rpc-failed' | 'timeout' | 'closed';

const MESSAGES: Record<KernelErrorCode, string> = {
  'unsupported-version': '不支持的内核版本',
  'missing-capability': '内核缺少平台要求的能力',
  'invalid-profile': '内核配置无效',
  'launch-failed': '内核实例启动失败',
  'not-ready': '内核实例尚未就绪',
  'rpc-failed': '内核调用失败',
  timeout: '内核调用超时',
  closed: '内核实例已关闭',
};

/** Typed kernel error; `message` is Chinese for users, `detail` carries technical context for logs. */
export class KernelError extends Error {
  readonly code: KernelErrorCode;
  readonly detail: string | undefined;

  constructor(code: KernelErrorCode, detail?: string, options?: { cause?: unknown }) {
    super(MESSAGES[code], options);
    this.name = 'KernelError';
    this.code = code;
    this.detail = detail;
  }
}

export function isKernelError(error: unknown, code?: KernelErrorCode): error is KernelError {
  return error instanceof KernelError && (code === undefined || error.code === code);
}
