export type { components as InternalComponents, operations as InternalOperations, paths as InternalPaths } from './generated/internal.ts';
export type { components as RuntimeHostComponents, paths as RuntimeHostPaths } from './generated/runtime-host.ts';

import type { components } from './generated/internal.ts';
export type Me = components['schemas']['Me'];
export type MemberDto = components['schemas']['Member'];
export type SpaceDto = components['schemas']['Space'];
export type TenantDto = components['schemas']['Tenant'];
export type SpaceMemberDto = components['schemas']['SpaceMember'];
export type ErrorDto = components['schemas']['Error'];
