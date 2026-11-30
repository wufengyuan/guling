export type { components as InternalComponents, operations as InternalOperations, paths as InternalPaths } from './generated/internal.ts';
export type { components as RuntimeHostComponents, paths as RuntimeHostPaths } from './generated/runtime-host.ts';
export type { components as DataPlaneInternalComponents, paths as DataPlaneInternalPaths } from './generated/data-plane-internal.ts';
export type { components as PluginRunnerComponents, paths as PluginRunnerPaths } from './generated/plugin-runner.ts';
export type { components as PluginSupervisorComponents, paths as PluginSupervisorPaths } from './generated/plugin-supervisor.ts';
export type { components as PackageSourceComponents, paths as PackageSourcePaths } from './generated/package-source.ts';

import type { components } from './generated/internal.ts';
export type Me = components['schemas']['Me'];
export type MemberDto = components['schemas']['Member'];
export type SpaceDto = components['schemas']['Space'];
export type TenantDto = components['schemas']['Tenant'];
export type SpaceMemberDto = components['schemas']['SpaceMember'];
export type ErrorDto = components['schemas']['Error'];
export type { components as AuthoringComponents, operations as AuthoringOperations } from './generated/authoring.ts';
export type { components as DataGatewayComponents, operations as DataGatewayOperations, paths as DataGatewayPaths } from './generated/data-gateway.ts';
export type { components as DataPluginRunnerComponents, paths as DataPluginRunnerPaths } from './generated/data-plugin-runner.ts';
export type { components as AdminConsoleComponents, operations as AdminConsoleOperations, paths as AdminConsolePaths } from './generated/admin-console.ts';
export type { components as PluginAppsComponents } from './generated/plugin-apps.ts';
export type { components as ModelProvidersComponents } from './generated/model-providers.ts';
export type { components as AgentSettingsComponents } from './generated/agent-settings.ts';
export type { components as ConsoleGovernanceComponents } from './generated/console-governance.ts';
export type { components as KnowledgeComponents } from './generated/knowledge.ts';
export type { components as MemoryComponents, operations as MemoryOperations } from './generated/memory.ts';
export type { components as EvaluationComponents } from './generated/evaluation.ts';
export type { components as ArtifactsComponents } from './generated/artifacts.ts';
export type { components as OrganizationComponents } from './generated/organization.ts';
// Spec 045 design 2.7: the hand-written permission expectation table (not generated).
export { MATRIX_ROLES, MATRIX_ROLE_LABELS, PERMISSION_MATRIX, type MatrixCell, type MatrixRole, type PermissionRow } from './permission-matrix.ts';
