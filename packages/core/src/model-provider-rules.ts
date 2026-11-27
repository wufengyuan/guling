// Spec 054: names and URL rules of tenant model providers — shared by the console catalogue, the provider service and the
// model gateway (a leaf module: errors only).
import { DomainError } from './errors.ts';

export type ProviderKind = 'openai-compatible' | 'anthropic' | 'deepseek';
export const PROVIDER_KINDS: readonly ProviderKind[] = ['openai-compatible', 'anthropic', 'deepseek'];
/**
 * `o-` and `m-` are reserved: `tp-o-<backend>` holds a tenant's key override of a deployment backend, `tp-m-<id>` a member's
 * own provider key (2026-11-27).
 */
export const PROVIDER_ID = /^(?!o-|m-)[a-z][a-z0-9-]{1,23}$/;
export const overrideKeyName = (backend: string) => `tp-o-${backend}`;
/** Catalog backend names of tenant providers; the deployment's backends file may not use the prefix. */
export const PROVIDER_BACKEND_PREFIX = 'tp-';
export const providerBackend = (id: string) => `${PROVIDER_BACKEND_PREFIX}${id}`;
export const isProviderBackend = (backend: string) => backend.startsWith(PROVIDER_BACKEND_PREFIX);
/** The provider's key on the tenant's own path (same entry shape as `pnpm secrets:model-key`). */
export const providerKeyRef = (tenantId: string, id: string) => `openbao:kv/guling/${tenantId}/models/${providerBackend(id)}`;
/**
 * Spec 054 (2026-11-27): a member's own provider — backend `mp-<id>`, models `mp-<id>.<model>`, never a catalog row; usable
 * only by that member's personal instances. Its key is `kv/guling/<tenant>/models/tp-m-<id>` (the server's write-only `tp-*`
 * policy). The id is random, unique per tenant.
 */
export const MEMBER_PROVIDER_PREFIX = 'mp-';
export const MEMBER_PROVIDER_ID = /^[a-z0-9]{8}$/;
export const memberBackend = (id: string) => `${MEMBER_PROVIDER_PREFIX}${id}`;
export const isMemberBackend = (backend: string) => backend.startsWith(MEMBER_PROVIDER_PREFIX);
export const memberKeyName = (id: string) => `tp-m-${id}`;
export const memberKeyRef = (tenantId: string, id: string) => `openbao:kv/guling/${tenantId}/models/${memberKeyName(id)}`;
/** The provider id of a member model name (`mp-<id>.<model>`), or undefined. */
export function memberProviderIdOf(name: string): string | undefined {
  const m = /^mp-([a-z0-9]{8})\./.exec(name);
  return m === null ? undefined : m[1];
}
/** The catalog-style name of a backend model: `<prefix>.<model>` lower-cased, other characters as `-`, at most 64 characters. */
export function providerModelName(id: string, backendModel: string): string {
  const tail = backendModel.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '');
  return `${id}.${tail}`.slice(0, 64).replace(/[^a-z0-9]+$/, '');
}
export const memberModelName = (id: string, backendModel: string) => providerModelName(memberBackend(id), backendModel);
/** A key reference naming a member's own key (`…/models/tp-m-…`): never usable by a catalog row (2026-11-27). */
export const isMemberKeyRef = (keyRef: string | null) => keyRef !== null && /\/models\/tp-m-/.test(keyRef);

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

/**
 * Console catalog guard (spec 054): provider rows are kept by ModelProviderService only; `mp-` names belong to members'
 * own providers and a member's key (`tp-m-*`) is never a catalog key reference (2026-11-27).
 */
export function assertNotMemberReserved(entry: { name: string; keyRef: string | null }): void {
  if (entry.name.startsWith(MEMBER_PROVIDER_PREFIX) || isMemberKeyRef(entry.keyRef)) throw new DomainError('invalid', 'mp- 开头的模型名与成员个人密钥由"设置 › 模型"中的个人提供商使用，不能在模型目录中使用', { publicCode: 'provider-managed' });
}

/** Console catalog guard (spec 054): provider rows are kept by ModelProviderService only. */
export function assertNotProviderManaged(entry: { backend: string } | undefined, what: 'change' | 'delete'): void {
  if (entry !== undefined && isProviderBackend(entry.backend)) {
    throw new DomainError(what === 'delete' ? 'conflict' : 'invalid', '该模型属于设置 › 模型中添加的提供商，请在那里修改或删除', { publicCode: 'provider-managed' });
  }
}
