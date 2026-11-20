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
