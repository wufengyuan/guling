// Spec 051: DSH plugin apps (docs/04-api/openapi/plugin-apps.yaml).
import type { PluginAppsComponents } from '@guling/contracts';
import { request } from './client.ts';

export type PluginApp = PluginAppsComponents['schemas']['PluginApp'];
const enc = encodeURIComponent;

export interface PluginLoadStatus {
  packageName: string;
  enabled: boolean;
  phase: string | null;
  diagnostic?: string;
}

export const pluginApps = {
  /** Spec 051 revision (item 4): the session instance's plugin load status (display only). */
  status: (sessionId: string) => request<{ running: boolean; plugins: PluginLoadStatus[] }>('GET', `/api/sessions/${enc(sessionId)}/plugin-status`),
  list: (sessionId: string) => request<{ apps: PluginApp[] }>('GET', `/api/sessions/${enc(sessionId)}/plugin-apps`),
  module: (sessionId: string, app: string) => request<{ id: string; version: string; source: string }>('GET', `/api/sessions/${enc(sessionId)}/plugin-app-module?app=${enc(app)}`),
  fetch: (sessionId: string, r: { app: string; method: string; path: string; headers: Record<string, string>; bodyBase64: string }) =>
    request<{ status: number; headers: [string, string][]; bodyBase64: string }>('POST', `/api/sessions/${enc(sessionId)}/plugin-app-fetch`, r),
};
