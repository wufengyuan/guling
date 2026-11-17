// Control / supervisor key files (spec 038 design 3, startup step 2): opened once with O_NOFOLLOW | O_NONBLOCK,
// checked with fstat on the same descriptor, read from that descriptor and closed. The content stays in memory;
// the file is never touched again. Any failure is exit code 78 (EX_CONFIG).
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export const KEY_MIN_BYTES = 32;
export const KEY_MAX_BYTES = 4096;
export const EXIT_CONFIG = 78;

/** `strict` (default; Kubernetes) also requires owner uid 0 and mode exactly 0400; `shape` is for compose only. */
export type KeyCheckMode = 'strict' | 'shape';

export class KeyFileError extends Error {
  readonly code = 'key-file-invalid';
  readonly exitCode = EXIT_CONFIG;
  readonly reason: string;
  constructor(reason: string) {
    super(`key file rejected: ${reason}`);
    this.name = 'KeyFileError';
    this.reason = reason;
  }
}

export function parseKeyCheckMode(value: string | undefined): KeyCheckMode {
  if (value === undefined || value === '' || value === 'strict') return 'strict';
  if (value === 'shape') return 'shape';
  throw new KeyFileError('RUNNER_KEY_CHECK must be strict or shape');
}

export interface KeyStat {
  isFile(): boolean;
  mode: number;
  uid: number;
  size: number;
}

/** The file operations used, injectable for tests (uid 0 cannot be produced on a developer machine). */
export interface KeyFs {
  open(path: string, flags: number): number;
  fstat(fd: number): KeyStat;
  read(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
  close(fd: number): void;
}

export const nodeKeyFs: KeyFs = {
  open: (path, flags) => openSync(path, flags),
  fstat: (fd) => fstatSync(fd),
  read: (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position),
  close: (fd) => closeSync(fd),
};

export const KEY_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Reads a key file once. Trailing whitespace (a newline from `echo`) is not part of the key. */
export function readKeyFile(path: string, mode: KeyCheckMode, fs: KeyFs = nodeKeyFs): Buffer {
  let fd: number;
  try {
    fd = fs.open(path, KEY_OPEN_FLAGS);
  } catch (error) {
    // ELOOP: symlink refused by O_NOFOLLOW; ENOENT / EACCES: missing or unreadable.
    throw new KeyFileError(`open failed (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  try {
    const st = fs.fstat(fd);
    if (!st.isFile()) throw new KeyFileError('not a regular file');
    if ((st.mode & 0o022) !== 0) throw new KeyFileError('group or other writable');
    if (st.size < KEY_MIN_BYTES || st.size > KEY_MAX_BYTES) throw new KeyFileError('size out of range');
    if (mode === 'strict' && (st.uid !== 0 || (st.mode & 0o7777) !== 0o400)) throw new KeyFileError('strict mode requires uid 0 and mode 0400');
    const buffer = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.read(fd, buffer, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    if (read !== st.size) throw new KeyFileError('short read');
    const key = Buffer.from(buffer.toString('utf8').trimEnd(), 'utf8');
    buffer.fill(0);
    if (key.length < KEY_MIN_BYTES) throw new KeyFileError('size out of range');
    return key;
  } finally {
    fs.close(fd);
  }
}
