// Spec 038 design 3 (startup step 2) / T010: per-runner control keys and per-supervisor keys for the local compose.
// Host side: deploy/compose/.generated/plugin-runner/ (ignored by .gitignore's `.generated/`), directory 0700 owned by
// the user running stack:up, files `<id>.key` 0444 (on a Linux host the runner's root has no DAC_OVERRIDE, so the file
// must be world-readable; the 0700 directory is what restricts access on the host). Anything else refuses to continue.
// The same values are seeded into OpenBao (server/plugin-runner/<id>, server/plugin-supervisor/<id> and
// data-plane/plugin-supervisor/<id>) so server and data plane read them from there.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Plugin runner containers of the compose (trial t1 / t2; production p1 / p2 under profile plugins-production). */
export const PLUGIN_RUNNER_IDS = ['plugin-runner-t1', 'plugin-runner-t2', 'plugin-runner-p1', 'plugin-runner-p2'] as const;
/** Everything with an external supervisor: the runners and the nonprod runtime host. */
/** Spec 044: data plugin runners (statically pinned to a tenant), with a control key and a supervisor each. */
export const DATA_RUNNER_IDS = ['data-runner-t1', 'data-runner-t2'] as const;
export const SUPERVISED_IDS = [...PLUGIN_RUNNER_IDS, 'runtime-dsh-np', 'runtime-dsh-exec', 'runtime-dsh-p1', 'runtime-dsh-p2', 'runtime-dsh-prt', 'runtime-dsh-pn1', ...DATA_RUNNER_IDS] as const;

export const keyDirOf = (composeDir: string) => join(composeDir, '.generated', 'plugin-runner');
export const controlKeyFile = (id: string) => `${id}.key`;
export const supervisorKeyFile = (id: string) => `${id}-sup.key`;

export class KeyDirError extends Error {}

/** Checks the directory and every file; throws KeyDirError with the reason (stack:up refuses to continue). */
export function checkKeyDir(dir: string, uid = process.getuid?.() ?? -1): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new KeyDirError(`${dir} 不是目录`);
  if ((st.mode & 0o777) !== 0o700) throw new KeyDirError(`${dir} 的权限必须为 0700（当前 ${(st.mode & 0o777).toString(8)}）`);
  if (uid >= 0 && st.uid !== uid) throw new KeyDirError(`${dir} 的属主必须是执行 stack:up 的用户`);
  for (const id of [...PLUGIN_RUNNER_IDS, ...DATA_RUNNER_IDS]) checkKeyFile(join(dir, controlKeyFile(id)));
  for (const id of SUPERVISED_IDS) checkKeyFile(join(dir, supervisorKeyFile(id)));
}

function checkKeyFile(path: string): void {
  const st = lstatSync(path);
  if (!st.isFile()) throw new KeyDirError(`${path} 必须是普通文件（不能是符号链接）`);
  if ((st.mode & 0o022) !== 0) throw new KeyDirError(`${path} 不能对组或其他人可写`);
  if (st.size < 32 || st.size > 4096) throw new KeyDirError(`${path} 的长度必须在 32 B–4 KiB 之间`);
}

/** Creates missing keys (never rewrites an existing one), fixes nothing silently, then checks. Returns id → key. */
export function ensurePluginRunnerKeys(composeDir: string, key: () => string = () => randomBytes(32).toString('base64url')): { control: Record<string, string>; supervisor: Record<string, string> } {
  const dir = keyDirOf(composeDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  for (const name of [...PLUGIN_RUNNER_IDS.map(controlKeyFile), ...DATA_RUNNER_IDS.map(controlKeyFile), ...SUPERVISED_IDS.map(supervisorKeyFile)]) {
    const path = join(dir, name);
    if (!existsSync(path)) writeFileSync(path, key(), { mode: 0o444, flag: 'wx' });
  }
  checkKeyDir(dir);
  const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim();
  return {
    control: Object.fromEntries([...PLUGIN_RUNNER_IDS, ...DATA_RUNNER_IDS].map((id) => [id, read(controlKeyFile(id))])),
    supervisor: Object.fromEntries(SUPERVISED_IDS.map((id) => [id, read(supervisorKeyFile(id))])),
  };
}
