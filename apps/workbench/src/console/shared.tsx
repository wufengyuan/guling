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

/**
 * 2026-11-29: the kernel version choices of a space — "跟随生产版本" first (value FOLLOW_PRODUCTION, sent as null: the pin
 * is removed), then every version of the support matrix. `pinned` is the space's own version, if any.
 */
export const FOLLOW_PRODUCTION = '__follow-production__';
export function kernelChoice(pinned: string | null | undefined, versions: readonly string[], production: string | undefined): { value: string; options: { value: string; label: string }[]; toApi(v: string): string | null } {
  return {
    value: pinned ?? FOLLOW_PRODUCTION,
    options: [{ value: FOLLOW_PRODUCTION, label: production === undefined ? '跟随生产版本' : `跟随生产版本（${production}）` }, ...versions.map((v) => ({ value: v, label: v === production ? `${v}（生产）` : v }))],
    toApi: (v) => (v === FOLLOW_PRODUCTION ? null : v),
  };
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
