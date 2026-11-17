// IPC protocol between the personal host launcher (uid 0) and the host process (uid 10010), spec 039 design 3.1.
// The only channel between them is the Node IPC socketpair inherited at spawn: no filesystem endpoint exists. Every
// request is a fixed-form JSON message; unknown fields, unknown ops and out-of-range values are refused
// (`launch-invalid`). The launcher never accepts paths, OCI fragments or command lines.

export const PURPOSES = ['clinical', 'qc_audit', 'research'] as const;
export type Purpose = (typeof PURPOSES)[number];

export interface CreateParams {
  id: string;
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
}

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
  | 'capacity'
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

export function parseCreateParams(v: unknown): CreateParams {
  const o = exactKeys(v, ['id', 'tenantId', 'spaceId', 'memberId', 'purpose', 'quotaMiB', 'limits', 'exec', 'dirs', 'stateDirs', 'launchDir', 'instanceSecrets', 'files', 'profileFiles'], [], 'params');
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
  return {
    id: str(o.id, INSTANCE_ID, 63, 'id'),
    tenantId: str(o.tenantId, UUID, 36, 'tenantId'),
    spaceId: str(o.spaceId, UUID, 36, 'spaceId'),
    memberId: str(o.memberId, UUID, 36, 'memberId'),
    purpose: o.purpose as Purpose,
    quotaMiB: int(o.quotaMiB, 64, 65_536, 'quotaMiB'),
    limits: { memoryMiB: int(limits.memoryMiB, 128, 768, 'limits.memoryMiB'), pids: int(limits.pids, 16, 512, 'limits.pids'), cpus: num(limits.cpus, 0.25, 2, 'limits.cpus') },
    exec: {
      entry: str(exec.entry, undefined, 256, 'exec.entry'),
      args: (exec.args as unknown[]).map((a) => str(a, undefined, 1024, 'exec.args')),
      env: record(exec.env, ENV_NAME, undefined, 4096, 32, 'exec.env'),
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
  };
}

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
