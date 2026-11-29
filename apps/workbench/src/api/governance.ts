// Spec 056 package A: the console's governance overview (console-governance.yaml). Read-only calls; every path segment
// is encoded. The server decides every request — the console only reflects answers.
import type { ConsoleGovernanceComponents } from '@guling/contracts';
import { request } from './client.ts';

type G = ConsoleGovernanceComponents['schemas'];
export type AccessPolicyView = G['AccessPolicyView'];
export type PluginPermissions = G['PluginPermissions'];
export type PluginPermissionRow = G['PluginPermissionRow'];
export type ApprovalsOverview = G['ApprovalsOverview'];
export type ApprovalMeta = G['ApprovalMeta'];
export type RuntimeOverview = G['RuntimeOverview'];
export type KernelProfileSummary = G['KernelProfileSummary'];
export type ApprovalStatusFilter = ApprovalMeta['status'];
export type PluginTool = G['PluginTool'];

const enc = encodeURIComponent;

export const governanceApi = {
  accessPolicy: () => request<AccessPolicyView>('GET', '/api/admin/access-policy'),
  pluginPermissions: (spaceId: string) => request<PluginPermissions>('GET', `/api/admin/plugin-permissions?spaceId=${enc(spaceId)}`),
  approvals: (q: { status?: ApprovalStatusFilter; spaceId?: string } = {}) => {
    const p = new URLSearchParams();
    if (q.status !== undefined) p.set('status', q.status);
    if (q.spaceId !== undefined) p.set('spaceId', q.spaceId);
    const s = p.toString();
    return request<ApprovalsOverview>('GET', `/api/admin/approvals${s === '' ? '' : `?${s}`}`);
  },
  runtime: () => request<RuntimeOverview>('GET', '/api/admin/runtime'),
  /** Spec 056 P1 (tenant admins): a data tool's role whitelist; null removes the rule. */
  putDataToolRoles: (installId: string, server: string, tool: string, roles: string[] | null) =>
    request<{ installId: string; server: string; tool: string; roles: string[] | null }>('PUT', `/api/admin/data-plugins/${enc(installId)}/tools/${enc(server)}/${enc(tool)}/roles`, { roles }),
  kernelProfile: (spaceId: string) => request<KernelProfileSummary>('GET', `/api/admin/spaces/${enc(spaceId)}/kernel-profile`),
};
