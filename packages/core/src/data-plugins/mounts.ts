// Mount ids, sandbox keys and the data mounts of an instance's composition (spec 044 design 2.4, AC10). Pure functions.
import { createHash } from 'node:crypto';
import type { McpServerDef } from '@guling/kernel-port';
/** The part of a data declaration mounts need (structural: no import of the declaration rules, no cycle). */
export interface MountDeclaration {
  servers: readonly { row: string; serverName: string }[];
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

const digest = (parts: string[]) => base32(createHash('sha256').update(parts.join('\0')).digest());

export const MOUNT_ID = /^[a-z2-7]{16}$/;
export const SANDBOX_KEY = /^sb-[a-z2-7]{20}$/;

/** Deterministic mount id of (install, server): 16 base32 characters. */
export const mountIdOf = (installId: string, serverName: string): string => digest(['dm1', installId, serverName]).slice(0, 16);
/**
 * Spec 024 AC28 (defence in depth): a data sandbox serves one tier only — `personal` (personal-instance sessions, ≤ L2) or
 * `executor` (executor sessions, which may be served confirmed-L3 tools). A process that saw L3 never serves ≤ L2 sessions.
 */
export type SandboxTier = 'personal' | 'executor';
export const SANDBOX_TIERS: readonly SandboxTier[] = ['personal', 'executor'];
/** Deterministic sandbox key of (install, archive hash, server, tier); the personal tier keeps its original key. */
export const sandboxKeyOf = (installId: string, archiveSha256: string, serverName: string, tier: SandboxTier = 'personal'): string =>
  `sb-${digest(tier === 'personal' ? ['sb1', installId, archiveSha256, serverName] : ['sb1', installId, archiveSha256, serverName, tier]).slice(0, 20)}`;

/** Bus internal name of a data tool (`dp.<mount id>.<tool>`, see confirmation.ts). */
export const DATA_TOOL_INTERNAL = /^dp\.([a-z2-7]{16})\.([A-Za-z0-9_-]{1,64})$/;

/**
 * Spec 024 AC26: an executor's data mounts — the parent's current mounts ∩ the delegation's tools (when given, a mount is
 * kept only if some listed internal name `dp.<mount id>.<tool>` names it; the PDP's subset rule then narrows the tools).
 */
export function executorDataMountsOf<M extends { mountId: string }>(parent: readonly M[], tools: readonly string[] | null): M[] {
  if (tools === null) return [...parent];
  const named = new Set(tools.flatMap((t) => {
    const m = DATA_TOOL_INTERNAL.exec(t);
    return m === null ? [] : [m[1]!];
  }));
  return parent.filter((m) => named.has(m.mountId));
}
/** `<toolBusUrl>/i/<instance>/d/<mount id>` (kernel L5): derived from the same base as the `guling` mount. */
export const mountUrlOf = (toolBusUrl: string, instanceId: string, mountId: string): string => `${toolBusUrl.replace(/\/+$/, '')}/i/${instanceId}/d/${mountId}`;
/** The relay's exact path of a mount (security L6). */
export const mountPathOf = (instanceId: string, mountId: string): string => `/mcp/i/${instanceId}/d/${mountId}`;

/** One archive of the instance's current composition (the mounted generation's plugin set). */
export interface CompositionArchive {
  installId: string;
  kind: 'dsh' | 'data';
  rootName: string;
  versionSource: 'platform' | 'tenant';
  versionId: string;
  archiveSha256: string;
  /** `{ [kernel version]: McpServerDef[] }` recorded at intake (absent / empty = nothing recorded). */
  mcpServers: Readonly<Record<string, readonly McpServerDef[]>>;
  /** Data plugins only. */
  declaration?: MountDeclaration | null;
  admittedKernels?: readonly string[] | null;
}

export interface DataMount {
  mountId: string;
  installId: string;
  versionSource: 'platform' | 'tenant';
  versionId: string;
  archiveSha256: string;
  server: string;
  row: string;
}

export type MountConflictReason = 'name-conflict' | 'kernel-unsupported';

/**
 * The data mounts of a composition for one kernel version (design 2.4): data archives whose version recorded MCP
 * definitions for this kernel version and admitted it; a data plugin whose server name collides with any other MCP row of
 * the composition (any archive, recorded for this kernel version), whose name is undeterminable elsewhere, collides with
 * another data server or with `guling`, is not mounted at all (security M2, kernel M1).
 */
export function dataMountsOf(archives: readonly CompositionArchive[], kernelVersion: string, reserved: readonly string[] = ['guling']): { mounts: DataMount[]; conflicts: { installId: string; reason: MountConflictReason; servers: string[] }[] } {
  const data = archives.filter((a) => a.kind === 'data' && a.declaration);
  const conflicts: { installId: string; reason: MountConflictReason; servers: string[] }[] = [];
  const candidates = data.filter((a) => {
    const ok = a.mcpServers[kernelVersion] !== undefined && (a.admittedKernels ?? []).includes(kernelVersion);
    if (!ok) conflicts.push({ installId: a.installId, reason: 'kernel-unsupported', servers: a.declaration!.servers.map((s) => s.serverName) });
    return ok;
  });
  // Every MCP row of the composition for this kernel version, with its archive.
  const rows = archives.flatMap((a) => (a.mcpServers[kernelVersion] ?? []).map((d) => ({ a, d })));
  const nameCount = new Map<string, number>();
  for (const a of candidates) for (const s of a.declaration!.servers) nameCount.set(s.serverName, (nameCount.get(s.serverName) ?? 0) + 1);
  const mounts: DataMount[] = [];
  // Kernel review M2: a non-data archive with no record for this kernel version (pre-044 archives were reset to `{}`) has
  // undeterminable MCP rows: no data plugin of the composition is mounted.
  const unknownRows = archives.some((a) => a.kind !== 'data' && a.mcpServers[kernelVersion] === undefined);
  for (const a of candidates) {
    const decl = a.declaration!;
    const own = new Set(decl.servers.map((s) => s.row));
    const clash = unknownRows || decl.servers.some((s) =>
      reserved.includes(s.serverName) ||
      (nameCount.get(s.serverName) ?? 0) > 1 ||
      rows.some(({ a: other, d }) => !(other.installId === a.installId && own.has(d.rowId) && d.bundle === a.rootName) && (d.serverName === null || d.serverName === s.serverName)),
    );
    if (clash) {
      conflicts.push({ installId: a.installId, reason: 'name-conflict', servers: decl.servers.map((s) => s.serverName) });
      continue;
    }
    for (const s of decl.servers) mounts.push({ mountId: mountIdOf(a.installId, s.serverName), installId: a.installId, versionSource: a.versionSource, versionId: a.versionId, archiveSha256: a.archiveSha256, server: s.serverName, row: s.row });
  }
  return { mounts, conflicts };
}

/**
 * Rows to disable in the last patch layer (design 2.4): the data rows of every data plugin in the composition, mounted or
 * not — never start a same-named server without credentials inside the instance. Sorted, unique.
 */
export function dataDisabledRowsOf(archives: readonly CompositionArchive[]): string[] {
  return [...new Set(archives.filter((a) => a.kind === 'data' && a.declaration).flatMap((a) => a.declaration!.servers.map((s) => s.row)))].toSorted();
}

/** runsc container id and cgroup name of a data sandbox (design 4.9: the server knows which per-sandbox cgroups to expect). */
export const dataSandboxIdOf = (sandboxKey: string): string => `d${createHash('sha256').update(`sb:${sandboxKey}`).digest('hex').slice(0, 16)}`;
/** runsc container id and cgroup name of the install sandbox of an archive. */
export const installSandboxIdOf = (archiveSha256: string): string => `d${createHash('sha256').update(`in:${archiveSha256}`).digest('hex').slice(0, 16)}`;
