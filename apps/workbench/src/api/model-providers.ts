// Spec 054: 设置 › 模型 (docs/04-api/openapi/model-providers.yaml). The API key is sent once on create / edit and never
// comes back; the server is the only authority on who may manage providers (`canManage`).
import type { ModelProvidersComponents } from '@guling/contracts';
import { request } from './client.ts';

type S = ModelProvidersComponents['schemas'];
export type ModelProvider = S['ModelProvider'];
export type ModelProvidersView = S['ModelProvidersView'];
export type ProviderInput = S['ModelProviderInput'];
export type ProviderPatch = S['ModelProviderPatch'];
export type ProviderStatus = S['ProviderStatus'];
export type ProviderKind = S['ProviderKind'];

const enc = encodeURIComponent;

export const providersApi = {
  view: (spaceId?: string) => request<ModelProvidersView>('GET', `/api/model-providers${spaceId === undefined ? '' : `?spaceId=${enc(spaceId)}`}`),
  create: (input: ProviderInput) => request<ModelProvider>('POST', '/api/model-providers', input),
  update: (key: string, patch: ProviderPatch) => request<ModelProvider>('PATCH', `/api/model-providers/${enc(key)}`, patch),
  remove: (key: string) => request<void>('DELETE', `/api/model-providers/${enc(key)}`),
  discover: (key: string) => request<{ ok: boolean; code: string; models: string[] }>('POST', `/api/model-providers/${enc(key)}/discover`),
  test: (key: string, model?: string) => request<ProviderStatus>('POST', `/api/model-providers/${enc(key)}/test`, model === undefined ? {} : { model }),
  setDefault: (spaceId: string, model: string | null) => request<{ defaultModel: string | null }>('PUT', '/api/me/default-model', { spaceId, model }),
};

export const KIND_LABEL: Record<ProviderKind, string> = { 'openai-compatible': 'OpenAI 兼容', anthropic: 'Anthropic 兼容', deepseek: 'DeepSeek' };
export const DEFAULT_BASE: Partial<Record<ProviderKind, string>> = { anthropic: 'https://api.anthropic.com/v1', deepseek: 'https://api.deepseek.com/v1' };

/** Result codes of discovery and tests, in words. */
export const RESULT_TEXT: Record<string, string> = {
  ok: '连接成功',
  'auth-failed': 'API 密钥无效或无权限',
  'not-found': '地址或模型不存在',
  unreachable: '无法连接该地址',
  timeout: '连接超时',
  'address-refused': '该地址不是公网地址，已拒绝',
  'bad-response': '返回的内容无法识别',
  'bad-url': 'Base URL 不合规',
  'key-unavailable': '密钥暂不可用',
  'egress-off': '本单位未允许出域（控制台 › 模型目录可开启）',
  'backend-unavailable': '模型后端暂不可用',
  'rate-limited': '请求过于频繁，请稍后再试',
};
export const resultText = (code: string | undefined) => (code === undefined ? '' : (RESULT_TEXT[code] ?? (code.startsWith('http-') ? `提供商返回 ${code.slice(5)}` : code)));
