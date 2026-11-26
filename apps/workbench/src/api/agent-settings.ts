// Spec 055: 设置 › 内置插件 / Agent 预设 (docs/04-api/openapi/agent-settings.yaml).
import type { AgentSettingsComponents } from '@guling/contracts';
import { request } from './client.ts';

type S = AgentSettingsComponents['schemas'];
export type AgentSettings = S['AgentSettings'];
export type BuiltinRow = S['BuiltinRow'];
export type AgentMode = S['AgentMode'];

const enc = encodeURIComponent;

export const agentSettingsApi = {
  get: (spaceId: string) => request<AgentSettings>('GET', `/api/me/agent-settings?spaceId=${enc(spaceId)}`),
  setRow: (spaceId: string, rowId: string, enabled: boolean) => request<AgentSettings>('PUT', `/api/me/agent-settings/rows/${enc(rowId)}`, { spaceId, enabled }),
  setDefaultPreset: (spaceId: string, preset: string) => request<AgentSettings>('PUT', '/api/me/agent-settings/default-preset', { spaceId, preset }),
};

export const agentSettingsKey = (spaceId: string) => ['agent-settings', spaceId];
