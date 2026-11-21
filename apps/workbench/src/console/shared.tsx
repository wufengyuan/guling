import { message } from 'antd';
import { ApiError } from '../api/client.ts';

/** Shows the server's Chinese message (403, 409, 503 …) and reports whether the call succeeded. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    void message.error(e instanceof ApiError ? e.message : String(e));
    return undefined;
  }
}

export const STATUS_TEXT: Record<string, string> = { active: '启用', disabled: '停用' };
export const INSTANCE_TEXT: Record<string, string> = { starting: '启动中', ready: '就绪', draining: '排空中', failed: '故障', stopped: '已停止' };
export const ROLE_TEXT: Record<string, string> = { tenant_admin: '租户管理员', auditor: '审计员', space_owner: '空间负责人', member: '成员' };

/** Spec 045: like `attempt` for calls without a result body — true when the call succeeded. */
export async function attemptOk(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    void message.error(e instanceof ApiError ? e.message : String(e));
    return false;
  }
}
