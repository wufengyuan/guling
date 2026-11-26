// IPC protocol between the personal host launcher (uid 0) and the host process (uid 10010), spec 039 design 3.1.
// The only channel between them is the Node IPC socketpair inherited at spawn: no filesystem endpoint exists. Every
// request is a fixed-form JSON message; unknown fields, unknown ops and out-of-range values are refused
// (`launch-invalid`). The launcher never accepts paths, OCI fragments or command lines.

import { MAX_BUILD_PACKAGES } from '@guling/kernel-port';

/** `authoring` only for an authoring instance (spec 043: one workspace shared by its sessions, R135). */
export const PURPOSES = ['clinical', 'qc_audit', 'research', 'authoring'] as const;
export type Purpose = (typeof PURPOSES)[number];
/** Spec 043 AC2: instance classes of a personal host (`personal`) and a non-production personal host (`authoring`). */
export const INSTANCE_CLASSES = ['personal', 'authoring'] as const;
export type InstanceClassParam = (typeof INSTANCE_CLASSES)[number];
export const CAPABILITY_POLICIES = ['baseline', 'personal', 'personal-no-local-tools', 'authoring'] as const;

/** Spec 040: identity and quota of an instance whose data the launcher allocates at its first preparation. */
export interface PrepAllocation {
  tenantId: string;
  spaceId: string;
  memberId: string;
  purpose: Purpose;
  quotaMiB: number;
}

export interface CreateParams {
  id: string;
  /** Spec 043 AC2: must match the host class (personal ↔ personal, personal-nonprod ↔ authoring). */
  instanceClass: InstanceClassParam;
  /** Spec 043 AC2: authoring instances only with `authoring`, personal instances never with it. */
  capabilityPolicy?: (typeof CAPABILITY_POLICIES)[number];
  tenantId: string;
  spaceId: string;
  memberId: string;
  purpose: Purpose;
  quotaMiB: number;
  limits: { memoryMiB: number; pids: number; cpus: number };
  exec: { entry: string; args: string[]; env: Record<string, string> };
  /** Kernel plan directories (fixed launcher allowlist), the ones kept across restarts, and the launch directory. */
  dirs: string[];
  stateDirs: string[];
  launchDir: string;
  instanceSecrets: Record<string, string>;
  files: { path: string; content: string }[];
  profileFiles: { name: string; content: string }[];
  /** Spec 040 AC6: the profile generation mounted entry by entry (personal compositions). */
  profile?: ProfileMountParams;
  /** Spec 040 AC15: preset instruction hashes of the composition (32 hex). */
  presets?: string[];
}

export interface ProfileMountParams {
  generation: number;
  profileDir: string;
  entries: { name: string; kind: 'file' | 'dir' }[];
  present: string[];
  homePatch: string;
}

export interface PrepExec {
  entry: string;
  args: string[];
}

/** Spec 041 AC13: one approved package of a build (name, version and the integrity the relay served). */
export interface BuildPackage {
  name: string;
  version: string;
  integrity: string;
}

/** Spec 041 AC11: one verify run of an intake reference preparation (a composition policy and its profile files). */
export interface IntakeVerify {
  policy: string;
  exec: PrepExec;
  profileFiles: { name: string; content: string }[];
  profile: ProfileMountParams;
}

export const INTAKE_JOB = /^[a-z0-9][a-z0-9-]{7,59}$/;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** Kernel review 2: the only data directories and launch directory names the launcher creates and mounts. */
export const ALLOWED_DATA_DIRS: readonly string[] = ['home', 'dsh-home', 'agents-home'];
export const ALLOWED_LAUNCH_DIRS: readonly string[] = ['launch'];

export type LauncherRequest =
  | { rid: number; op: 'create'; params: CreateParams }
  | { rid: number; op: 'start'; id: string }
  | { rid: number; op: 'stop'; id: string; keepData: boolean }
  | { rid: number; op: 'restart'; id: string; params?: CreateParams }
  | { rid: number; op: 'instructions'; id: string; files: { path: string; content: string }[] }
  | { rid: number; op: 'pin'; tenantId: string }
  | { rid: number; op: 'prepare-setup'; id: string; generation: number; pnpmRc: Record<string, number>; allocation: PrepAllocation }
  | { rid: number; op: 'prepare'; id: string; generation: number; runs: PrepExec[]; env: Record<string, string> }
  | { rid: number; op: 'verify'; id: string; generation: number; exec: PrepExec; profileFiles: { name: string; content: string }[]; profile: ProfileMountParams }
  | { rid: number; op: 'rebuild'; id: string }
  | { rid: number; op: 'workspace'; id: string; wsop: 'quarantine' | 'index-skills' | 'export' | 'reset' | 'read-skill' | 'index-plugins'; cwd?: string; name?: string }
  // Spec 043 AC7: pack one workspace directory of an authoring instance (the host process runs its author-view relay).
  | { rid: number; op: 'authoring-pack'; id: string; dir: string; limits: { files: number; bytes: number } }
  // Spec 053: write an installed plugin's files (read and checked by the server) into a new authoring workspace directory.
  | { rid: number; op: 'workspace-seed'; id: string; target: string; files: { path: string; base64: string }[] }
  | { rid: number; op: 'drop-generations'; id: string; keep: number }
  // Spec 041 AC13: approved builds of a freshly prepared generation (before its verify).
  | { rid: number; op: 'build'; id: string; generation: number; exec: PrepExec; packages: BuildPackage[] }
  // Spec 041 AC5 / AC8 / AC11: intake jobs (HOST_CLASS=intake only).
  | { rid: number; op: 'intake-scan'; job: string; archiveBase64: string; formats: unknown[]; pathHmacKeyBase64: string }
  | { rid: number; op: 'intake-vuln'; job: string; sbom: Record<string, unknown> }
  | { rid: number; op: 'intake-reference'; job: string; runs: PrepExec[]; env: Record<string, string>; verify: IntakeVerify[] }
  | { rid: number; op: 'intake-read-file'; job: string; archiveBase64: string; package: { name: string; version: string }; path: string }
  | { rid: number; op: 'intake-done'; job: string }
  | { rid: number; op: 'stats' | 'list' | 'residue' | 'health' };

export type LauncherErrorCode =
  | 'launch-invalid'
  | 'host-pinned-elsewhere'
  | 'already-pinned'
  | 'host-not-empty'
  | 'sandbox-unavailable'
  | 'data-budget-exceeded'
  | 'instruction-path-invalid'
  | 'not-found'
  | 'exists'
  | 'instance-running'
  | 'generation-missing'
  | 'generation-mounted'
  | 'generation-not-prepared'
  | 'mount-type-mismatch'
  | 'verify-timeout'
  | 'workspace-op-failed'
  | 'workspace-ops-busy'
  | 'build-failed'
  | 'intake-host'
  | 'intake-busy'
  | 'intake-failed'
  | 'capacity'
  | 'instance-class'
  | 'pack-failed'
  | 'internal';

export type LauncherResponse = { rid: number; ok: true; result?: unknown } | { rid: number; ok: false; code: LauncherErrorCode; message: string };

/** Launcher → host events (not responses). `stdio` messages carry a socket handle (SCM_RIGHTS). */
export type LauncherEvent =
  | { ev: 'init'; hostSecret: string; tls: { ca: string; cert: string; key: string }; hostId: string }
  | { ev: 'stdio'; rid: number; id: string; which: 'stdin' | 'stdout' }
  | { ev: 'exited'; id: string; gen: number; code: number | null; signal: string | null };

export interface InstanceStat {
  id: string;
  running: boolean;
  dataRetained: boolean;
  memoryCurrentBytes?: number;
  dataUsedBytes?: number;
}

export interface LauncherHealth {
  sandbox: 'available' | 'unavailable';
  form: 'dev' | 'production';
  checks: { userns: boolean; yama: boolean; nsdelegate: boolean };
  draining: boolean;
  pinnedTenant: string | null;
  dataBudget: { usedMiB: number; totalMiB: number };
  instances: number;
}

export class LauncherError extends Error {
  readonly code: LauncherErrorCode;
  constructor(code: LauncherErrorCode, message: string) {
    super(message);
    this.name = 'LauncherError';
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const PROFILE_FILE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Spec 043: the kernel launch env may also carry a package manager's lower-case registry variable (checked against the launcher's allowlist). */
const LAUNCH_ENV_NAME = /^([A-Z][A-Z0-9_]{0,63}|[a-z][a-z0-9_]{0,63})$/;
const SECRET_VALUE = /^[A-Za-z0-9._-]{1,512}$/;

const invalid = (what: string): never => {
  throw new LauncherError('launch-invalid', `invalid ${what}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Exactly these keys (optional ones may be absent). */
function exactKeys(v: unknown, required: readonly string[], optional: readonly string[] = [], what = 'message'): Record<string, unknown> {
  if (!isObj(v)) return invalid(what);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) invalid(`${what} field ${k}`);
  for (const k of required) if (!(k in v)) invalid(`${what} missing ${k}`);
  return v;
}
const str = (v: unknown, re: RegExp | undefined, max: number, what: string): string => {
  if (typeof v !== 'string' || v.length > max || (re !== undefined && !re.test(v))) return invalid(what);
  return v;
};
const int = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return invalid(what);
  return v;
};
const num = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return invalid(what);
  return v;
};
const record = (v: unknown, keyRe: RegExp, valRe: RegExp | undefined, maxVal: number, maxEntries: number, what: string): Record<string, string> => {
  if (!isObj(v)) return invalid(what);
  const entries = Object.entries(v);
  if (entries.length > maxEntries) invalid(what);
  const out: Record<string, string> = {};
  for (const [k, val] of entries) {
    if (!keyRe.test(k)) invalid(`${what} key`);
    out[k] = str(val, valRe, maxVal, `${what} value`);
  }
  return out;
};

export function parseInstructionFiles(v: unknown): { path: string; content: string }[] {
  if (!Array.isArray(v) || v.length > 16) return invalid('files');
  return v.map((f) => {
    const o = exactKeys(f, ['path', 'content'], [], 'file');
    return { path: str(o.path, undefined, 256, 'file path'), content: str(o.content, undefined, 65_536, 'file content') };
  });
}

const ENTRY_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const PRESET_HASH = /^[0-9a-f]{32}$/;
const PKG_ARG = /^[A-Za-z0-9@%._/:=+-]{1,256}$/;

export function parseProfileMount(v: unknown): ProfileMountParams {
  const o = exactKeys(v, ['generation', 'profileDir', 'entries', 'present', 'homePatch'], [], 'profile');
  if (!Array.isArray(o.entries) || o.entries.length > 16 || !Array.isArray(o.present) || o.present.length > 16) return invalid('profile entries');
  const entries = (o.entries as unknown[]).map((e) => {
    const x = exactKeys(e, ['name', 'kind'], [], 'profile entry');
    if (x.kind !== 'file' && x.kind !== 'dir') invalid('profile entry kind');
    return { name: str(x.name, ENTRY_NAME, 64, 'profile entry name'), kind: x.kind as 'file' | 'dir' };
  });
  const present = (o.present as unknown[]).map((n) => str(n, ENTRY_NAME, 64, 'profile present'));
  if (!present.every((n) => entries.some((e) => e.name === n))) invalid('profile present');
  return { generation: int(o.generation, 1, 1_000_000, 'profile generation'), profileDir: str(o.profileDir, /^[a-z0-9-]+(\/[a-z0-9-]+)?$/, 64, 'profileDir'), entries, present, homePatch: str(o.homePatch, ENTRY_NAME, 64, 'homePatch') };
}

// Verify arguments may reference the instance's profile files (`${INSTANCE_ROOT}/profile/<name>`); the launcher then
// checks the exact shape (checkVerifyExec).
const VERIFY_ARG = /^(\$\{INSTANCE_ROOT\})?[A-Za-z0-9@%._/:=+-]{1,240}$/;
const parseExec = (v: unknown, what: string, arg: RegExp = PKG_ARG): PrepExec => {
  const o = exactKeys(v, ['entry', 'args'], [], what);
  if (!Array.isArray(o.args) || o.args.length > 64) invalid(`${what}.args`);
  return { entry: str(o.entry, undefined, 256, `${what}.entry`), args: (o.args as unknown[]).map((a) => str(a, arg, 256, `${what}.args`)) };
};

export function parseCreateParams(v: unknown): CreateParams {
  const o = exactKeys(v, ['id', 'instanceClass', 'tenantId', 'spaceId', 'memberId', 'purpose', 'quotaMiB', 'limits', 'exec', 'dirs', 'stateDirs', 'launchDir', 'instanceSecrets', 'files', 'profileFiles'], ['profile', 'presets', 'capabilityPolicy'], 'params');
  const names = (x: unknown, what: string): string[] => {
    if (!Array.isArray(x) || x.length > ALLOWED_DATA_DIRS.length || new Set(x).size !== x.length) return invalid(what);
    return x.map((n) => {
      if (typeof n !== 'string' || !ALLOWED_DATA_DIRS.includes(n)) invalid(what);
      return n as string;
    });
  };
  const dirs = names(o.dirs, 'dirs');
  const stateDirs = names(o.stateDirs, 'stateDirs');
  if (stateDirs.some((d) => !dirs.includes(d))) invalid('stateDirs');
  if (typeof o.launchDir !== 'string' || !ALLOWED_LAUNCH_DIRS.includes(o.launchDir)) invalid('launchDir');
  const limits = exactKeys(o.limits, ['memoryMiB', 'pids', 'cpus'], [], 'limits');
  const exec = exactKeys(o.exec, ['entry', 'args', 'env'], [], 'exec');
  if (!Array.isArray(exec.args) || exec.args.length > 64) invalid('exec.args');
  if (!Array.isArray(o.profileFiles) || o.profileFiles.length > 8) invalid('profileFiles');
  if (typeof o.purpose !== 'string' || !(PURPOSES as readonly string[]).includes(o.purpose)) invalid('purpose');
  // Spec 043 AC2: class, policy and the workspace segment go together.
  if (typeof o.instanceClass !== 'string' || !(INSTANCE_CLASSES as readonly string[]).includes(o.instanceClass)) invalid('instanceClass');
  if (o.capabilityPolicy !== undefined && (typeof o.capabilityPolicy !== 'string' || !(CAPABILITY_POLICIES as readonly string[]).includes(o.capabilityPolicy))) invalid('capabilityPolicy');
  if ((o.instanceClass === 'authoring') !== (o.purpose === 'authoring')) invalid('purpose');
  if ((o.instanceClass === 'authoring') !== (o.capabilityPolicy === 'authoring')) invalid('capabilityPolicy');
  return {
    id: str(o.id, INSTANCE_ID, 63, 'id'),
    instanceClass: o.instanceClass as InstanceClassParam,
    ...(o.capabilityPolicy === undefined ? {} : { capabilityPolicy: o.capabilityPolicy as CreateParams['capabilityPolicy'] }),
    tenantId: str(o.tenantId, UUID, 36, 'tenantId'),
    spaceId: str(o.spaceId, UUID, 36, 'spaceId'),
    memberId: str(o.memberId, UUID, 36, 'memberId'),
    purpose: o.purpose as Purpose,
    quotaMiB: int(o.quotaMiB, 64, 65_536, 'quotaMiB'),
    limits: { memoryMiB: int(limits.memoryMiB, 128, 768, 'limits.memoryMiB'), pids: int(limits.pids, 16, 512, 'limits.pids'), cpus: num(limits.cpus, 0.25, 2, 'limits.cpus') },
    exec: {
      entry: str(exec.entry, undefined, 256, 'exec.entry'),
      args: (exec.args as unknown[]).map((a) => str(a, undefined, 1024, 'exec.args')),
      env: record(exec.env, LAUNCH_ENV_NAME, undefined, 4096, 32, 'exec.env'),
    },
    dirs,
    stateDirs,
    launchDir: o.launchDir as string,
    instanceSecrets: record(o.instanceSecrets, ENV_NAME, SECRET_VALUE, 512, 8, 'instanceSecrets'),
    files: parseInstructionFiles(o.files),
    profileFiles: (o.profileFiles as unknown[]).map((f) => {
      const p = exactKeys(f, ['name', 'content'], [], 'profileFile');
      return { name: str(p.name, PROFILE_FILE, 64, 'profileFile name'), content: str(p.content, undefined, 65_536, 'profileFile content') };
    }),
    ...(o.profile === undefined ? {} : { profile: parseProfileMount(o.profile) }),
    ...(o.presets === undefined ? {} : { presets: (() => {
      if (!Array.isArray(o.presets) || o.presets.length > 20 || new Set(o.presets).size !== o.presets.length) return invalid('presets');
      return (o.presets as unknown[]).map((h) => str(h, PRESET_HASH, 32, 'preset'));
    })() }),
  };
}

/** Spec 043 AC7: a workspace-relative directory (no control, bidirectional or zero-width character; segments re-checked). */
// eslint-disable-next-line no-control-regex -- the characters refused
const PACK_DIR = /^[^\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff/][^\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]{0,511}$/;

/** Parses one host → launcher message; anything off-form is `launch-invalid` (the rid is echoed when readable). */
export function parseLauncherRequest(v: unknown): LauncherRequest {
  if (!isObj(v)) return invalid('message');
  const rid = int(v.rid, 1, Number.MAX_SAFE_INTEGER, 'rid');
  switch (v.op) {
    case 'create': {
      const o = exactKeys(v, ['rid', 'op', 'params']);
      return { rid, op: 'create', params: parseCreateParams(o.params) };
    }
    case 'start':
      return { rid, op: 'start', id: str(exactKeys(v, ['rid', 'op', 'id']).id, INSTANCE_ID, 63, 'id') };
    case 'stop': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'keepData']);
      if (typeof o.keepData !== 'boolean') invalid('keepData');
      return { rid, op: 'stop', id: str(o.id, INSTANCE_ID, 63, 'id'), keepData: o.keepData as boolean };
    }
    case 'restart': {
      const o = exactKeys(v, ['rid', 'op', 'id'], ['params']);
      const id = str(o.id, INSTANCE_ID, 63, 'id');
      if (o.params === undefined) return { rid, op: 'restart', id };
      return { rid, op: 'restart', id, params: parseCreateParams(o.params) };
    }
    case 'instructions': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'files']);
      return { rid, op: 'instructions', id: str(o.id, INSTANCE_ID, 63, 'id'), files: parseInstructionFiles(o.files) };
    }
    case 'pin':
      return { rid, op: 'pin', tenantId: str(exactKeys(v, ['rid', 'op', 'tenantId']).tenantId, UUID, 36, 'tenantId') };
    case 'prepare-setup': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'generation', 'pnpmRc', 'allocation']);
      const al = isObj(o.allocation) ? exactKeys(o.allocation, ['tenantId', 'spaceId', 'memberId', 'purpose', 'quotaMiB'], [], 'allocation') : invalid('allocation');
      if (typeof al.purpose !== 'string' || !(PURPOSES as readonly string[]).includes(al.purpose)) invalid('allocation purpose');
      const allocation: PrepAllocation = { tenantId: str(al.tenantId, UUID, 36, 'tenantId'), spaceId: str(al.spaceId, UUID, 36, 'spaceId'), memberId: str(al.memberId, UUID, 36, 'memberId'), purpose: al.purpose as Purpose, quotaMiB: int(al.quotaMiB, 64, 65_536, 'quotaMiB') };
      if (!isObj(o.pnpmRc) || Object.keys(o.pnpmRc).length > 8) invalid('pnpmRc');
      const rc: Record<string, number> = {};
      for (const [k, val] of Object.entries(o.pnpmRc as Record<string, unknown>)) {
        if (!['fetchRetries', 'fetchRetryMintimeout', 'fetchRetryMaxtimeout', 'fetchTimeout'].includes(k)) invalid(`pnpmRc ${k}`);
        rc[k] = int(val, 0, 600_000, `pnpmRc ${k}`);
      }
      return { rid, op: 'prepare-setup', id: str(o.id, INSTANCE_ID, 63, 'id'), generation: int(o.generation, 1, 1_000_000, 'generation'), pnpmRc: rc, allocation };
    }
    case 'prepare': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'generation', 'runs', 'env']);
      if (!Array.isArray(o.runs) || o.runs.length === 0 || o.runs.length > 64) invalid('runs');
      return { rid, op: 'prepare', id: str(o.id, INSTANCE_ID, 63, 'id'), generation: int(o.generation, 1, 1_000_000, 'generation'), runs: (o.runs as unknown[]).map((r) => parseExec(r, 'run')), env: record(o.env, /^[A-Za-z][A-Za-z0-9_]{0,63}$/, undefined, 4096, 32, 'env') };
    }
    case 'verify': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'generation', 'exec', 'profileFiles', 'profile']);
      if (!Array.isArray(o.profileFiles) || o.profileFiles.length > 8) invalid('profileFiles');
      return {
        rid, op: 'verify', id: str(o.id, INSTANCE_ID, 63, 'id'), generation: int(o.generation, 1, 1_000_000, 'generation'), exec: parseExec(o.exec, 'exec', VERIFY_ARG),
        profileFiles: (o.profileFiles as unknown[]).map((f) => {
          const p = exactKeys(f, ['name', 'content'], [], 'profileFile');
          return { name: str(p.name, PROFILE_FILE, 64, 'profileFile name'), content: str(p.content, undefined, 65_536, 'profileFile content') };
        }),
        profile: parseProfileMount(o.profile),
      };
    }
    case 'rebuild':
      return { rid, op: 'rebuild', id: str(exactKeys(v, ['rid', 'op', 'id']).id, INSTANCE_ID, 63, 'id') };
    case 'build': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'generation', 'exec', 'packages']);
      if (!Array.isArray(o.packages) || o.packages.length === 0 || o.packages.length > MAX_BUILD_PACKAGES) invalid('packages');
      const packages = (o.packages as unknown[]).map((p) => {
        const x = exactKeys(p, ['name', 'version', 'integrity'], [], 'package');
        return { name: str(x.name, NPM_NAME, 214, 'package name'), version: str(x.version, /^[0-9A-Za-z.+-]{1,64}$/, 64, 'package version'), integrity: str(x.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, 100, 'package integrity') };
      });
      return { rid, op: 'build', id: str(o.id, INSTANCE_ID, 63, 'id'), generation: int(o.generation, 1, 1_000_000, 'generation'), exec: parseExec(o.exec, 'exec', /^[A-Za-z0-9@%._/:=+{}",-]{1,2048}$/), packages };
    }
    case 'intake-scan': {
      const o = exactKeys(v, ['rid', 'op', 'job', 'archiveBase64', 'formats', 'pathHmacKeyBase64']);
      if (!Array.isArray(o.formats) || o.formats.length > 20) invalid('formats');
      return { rid, op: 'intake-scan', job: str(o.job, INTAKE_JOB, 60, 'job'), archiveBase64: str(o.archiveBase64, /^[A-Za-z0-9+/]*={0,2}$/, 89_478_488, 'archive'), formats: o.formats as unknown[], pathHmacKeyBase64: str(o.pathHmacKeyBase64, /^[A-Za-z0-9+/]{43,86}={0,2}$/, 88, 'key') };
    }
    case 'intake-vuln': {
      const o = exactKeys(v, ['rid', 'op', 'job', 'sbom']);
      if (!isObj(o.sbom) || JSON.stringify(o.sbom).length > 8 * 1024 * 1024) invalid('sbom');
      return { rid, op: 'intake-vuln', job: str(o.job, INTAKE_JOB, 60, 'job'), sbom: o.sbom as Record<string, unknown> };
    }
    case 'intake-reference': {
      const o = exactKeys(v, ['rid', 'op', 'job', 'runs', 'env', 'verify']);
      if (!Array.isArray(o.runs) || o.runs.length === 0 || o.runs.length > 4) invalid('runs');
      if (!Array.isArray(o.verify) || o.verify.length === 0 || o.verify.length > 4) invalid('verify');
      return {
        rid, op: 'intake-reference', job: str(o.job, INTAKE_JOB, 60, 'job'), runs: (o.runs as unknown[]).map((r) => parseExec(r, 'run')), env: record(o.env, /^[A-Za-z][A-Za-z0-9_]{0,63}$/, undefined, 4096, 32, 'env'),
        verify: (o.verify as unknown[]).map((x) => {
          const w = exactKeys(x, ['policy', 'exec', 'profileFiles', 'profile'], [], 'verify');
          if (!Array.isArray(w.profileFiles) || w.profileFiles.length > 8) invalid('profileFiles');
          return {
            policy: str(w.policy, /^[a-z][a-z0-9-]{0,39}$/, 40, 'policy'), exec: parseExec(w.exec, 'exec', VERIFY_ARG), profile: parseProfileMount(w.profile),
            profileFiles: (w.profileFiles as unknown[]).map((f) => {
              const p = exactKeys(f, ['name', 'content'], [], 'profileFile');
              return { name: str(p.name, PROFILE_FILE, 64, 'profileFile name'), content: str(p.content, undefined, 262_144, 'profileFile content') };
            }),
          };
        }),
      };
    }
    case 'intake-read-file': {
      const o = exactKeys(v, ['rid', 'op', 'job', 'archiveBase64', 'package', 'path']);
      const p = exactKeys(o.package, ['name', 'version'], [], 'package');
      return { rid, op: 'intake-read-file', job: str(o.job, INTAKE_JOB, 60, 'job'), archiveBase64: str(o.archiveBase64, /^[A-Za-z0-9+/]*={0,2}$/, 89_478_488, 'archive'), package: { name: str(p.name, NPM_NAME, 214, 'package name'), version: str(p.version, /^[0-9A-Za-z.+-]{1,64}$/, 64, 'package version') }, path: str(o.path, /^[^\0]{1,1024}$/, 1024, 'path') };
    }
    case 'intake-done':
      return { rid, op: 'intake-done', job: str(exactKeys(v, ['rid', 'op', 'job']).job, INTAKE_JOB, 60, 'job') };
    case 'workspace': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'wsop'], ['cwd', 'name']);
      if (!['quarantine', 'index-skills', 'export', 'reset', 'read-skill', 'index-plugins'].includes(o.wsop as string)) invalid('wsop');
      if (o.cwd !== undefined && o.wsop !== 'index-skills' && o.wsop !== 'read-skill') invalid('cwd');
      // Spec 042: `read-skill` names exactly one skill and always has a cwd; no other operation takes a name.
      if ((o.name !== undefined) !== (o.wsop === 'read-skill') || (o.wsop === 'read-skill' && o.cwd === undefined)) invalid('name');
      const cwd = o.cwd === undefined ? undefined : str(o.cwd, /^(\/data\/ws\/|\/presets\/)[A-Za-z0-9._/~-]{0,900}$/, 1024, 'cwd');
      if (cwd !== undefined && cwd.split('/').some((x) => x === '..' || x === '.')) invalid('cwd');
      const name = o.name === undefined ? undefined : str(o.name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 128, 'name');
      return { rid, op: 'workspace', id: str(o.id, INSTANCE_ID, 63, 'id'), wsop: o.wsop as 'quarantine', ...(cwd === undefined ? {} : { cwd }), ...(name === undefined ? {} : { name }) };
    }
    case 'authoring-pack': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'dir', 'limits']);
      const l = exactKeys(o.limits, ['files', 'bytes'], [], 'limits');
      const dir = str(o.dir, PACK_DIR, 512, 'dir');
      if (dir.split('/').some((x) => x === '' || x === '.' || x === '..' || Buffer.byteLength(x) > 255) || dir.split('/').length > 32) invalid('dir');
      return { rid, op: 'authoring-pack', id: str(o.id, INSTANCE_ID, 63, 'id'), dir, limits: { files: int(l.files, 1, 5000, 'limits.files'), bytes: int(l.bytes, 1, 16 * 1024 * 1024, 'limits.bytes') } };
    }
    case 'workspace-seed': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'target', 'files']);
      const target = str(o.target, PACK_DIR, 512, 'target');
      if (target.split('/').some((x) => x === '' || x === '.' || x === '..' || Buffer.byteLength(x) > 255) || target.split('/').length > 32) invalid('target');
      if (!Array.isArray(o.files) || o.files.length === 0 || o.files.length > 300) invalid('files');
      const files = (o.files as unknown[]).map((f) => {
        const x = exactKeys(f, ['path', 'base64'], [], 'file');
        const path = str(x.path, PACK_DIR, 1024, 'file path');
        if (path.split('/').some((s) => s === '' || s === '.' || s === '..' || Buffer.byteLength(s) > 255) || path.split('/').length > 16) invalid('file path');
        return { path, base64: str(x.base64, /^[A-Za-z0-9+/]*={0,2}$/, 1_398_104, 'file content') };
      });
      return { rid, op: 'workspace-seed', id: str(o.id, INSTANCE_ID, 63, 'id'), target, files };
    }
    case 'drop-generations': {
      const o = exactKeys(v, ['rid', 'op', 'id', 'keep']);
      return { rid, op: 'drop-generations', id: str(o.id, INSTANCE_ID, 63, 'id'), keep: int(o.keep, 1, 1_000_000, 'keep') };
    }
    case 'stats':
    case 'list':
    case 'residue':
    case 'health':
      exactKeys(v, ['rid', 'op']);
      return { rid, op: v.op };
    default:
      return invalid('op');
  }
}
