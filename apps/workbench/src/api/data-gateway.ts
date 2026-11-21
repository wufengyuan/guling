// Spec 044 (AC15, AC19): the workbench's data-gateway calls (same-origin `/api/*` only). Types come from the generated
// `data-gateway.yaml` contract. The console pages (9.7) use the admin calls; the session page uses `evidence`.
import type { DataGatewayComponents } from '@guling/contracts';
import { request } from './client.ts';

type S = DataGatewayComponents['schemas'];
export type DataEvidenceResponse = S['DataEvidenceResponse'];
export type DataEvidenceRecord = S['DataEvidenceRecord'];
export type DataPluginSummary = S['DataPluginSummary'];
export type DataPluginDetail = S['DataPluginDetail'];
export type DataSource = S['DataSource'];

const enc = encodeURIComponent;

export const dataGateway = {
  evidence: (sessionId: string, toolCallId?: string) =>
    request<DataEvidenceResponse>('GET', `/api/sessions/${enc(sessionId)}/data-evidence${toolCallId === undefined ? '' : `?toolCallId=${enc(toolCallId)}`}`),
  plugins: () => request<DataPluginSummary[]>('GET', '/api/admin/data-plugins'),
  plugin: (installId: string) => request<DataPluginDetail>('GET', `/api/admin/data-plugins/${enc(installId)}`),
  sources: () => request<DataSource[]>('GET', '/api/admin/data-sources'),
};
