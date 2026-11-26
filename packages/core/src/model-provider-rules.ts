// Spec 054: names and URL rules of tenant model providers — shared by the console catalogue, the provider service and the
// model gateway (a leaf module: errors only).
import { DomainError } from './errors.ts';

export type ProviderKind = 'openai-compatible' | 'anthropic' | 'deepseek';
export const PROVIDER_KINDS: readonly ProviderKind[] = ['openai-compatible', 'anthropic', 'deepseek'];
/** `o-` is reserved: `tp-o-<backend>` holds a tenant's key override of a deployment backend. */
export const PROVIDER_ID = /^(?!o-)[a-z][a-z0-9-]{1,23}$/;
export const overrideKeyName = (backend: string) => `tp-o-${backend}`;
/** Catalog backend names of tenant providers; the deployment's backends file may not use the prefix. */
export const PROVIDER_BACKEND_PREFIX = 'tp-';
export const providerBackend = (id: string) => `${PROVIDER_BACKEND_PREFIX}${id}`;
export const isProviderBackend = (backend: string) => backend.startsWith(PROVIDER_BACKEND_PREFIX);
/** The provider's key on the tenant's own path (same entry shape as `pnpm secrets:model-key`). */
export const providerKeyRef = (tenantId: string, id: string) => `openbao:kv/guling/${tenantId}/models/${providerBackend(id)}`;
export const DEFAULT_BASE_URL: Record<ProviderKind, string | undefined> = { 'openai-compatible': undefined, anthropic: 'https://api.anthropic.com/v1', deepseek: 'https://api.deepseek.com/v1' };
export const ID_BASE: Record<ProviderKind, string> = { 'openai-compatible': 'openai', anthropic: 'anthropic', deepseek: 'deepseek' };
export const MAX_PROVIDER_MODELS = 50;
export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{1,63}$/;
// eslint-disable-next-line no-control-regex -- control characters are what this refuses
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/**
 * Why a provider base URL is refused (undefined: acceptable). https only, except on the local compose stack (`dev`);
 * no user info, query, fragment or whitespace. Checked by the server on write and again by the gateway on use.
 */
export function providerUrlProblem(raw: string, dev: boolean): string | undefined {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 512 || /[\s?#@\\]/.test(raw) || CONTROL.test(raw)) return 'Base URL 不合规：不得含空白、?、#、@ 或反斜杠，长度 8–512';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'Base URL 不是合法的地址';
  }
  if (u.protocol !== 'https:' && !(dev && u.protocol === 'http:')) return dev ? 'Base URL 必须以 https:// 或 http:// 开头' : 'Base URL 必须以 https:// 开头';
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '' || u.hostname === '') return 'Base URL 不得带用户信息、查询或片段';
  return undefined;
}

/** Console catalog guard (spec 054): provider rows are kept by ModelProviderService only. */
export function assertNotProviderManaged(entry: { backend: string } | undefined, what: 'change' | 'delete'): void {
  if (entry !== undefined && isProviderBackend(entry.backend)) {
    throw new DomainError(what === 'delete' ? 'conflict' : 'invalid', '该模型属于设置 › 模型中添加的提供商，请在那里修改或删除', { publicCode: 'provider-managed' });
  }
}
