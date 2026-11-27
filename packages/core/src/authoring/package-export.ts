// "导出插件包": the root package file of a stored archive (draft or authored market version), exactly as intake recorded it.
// The archive is never parsed here: the bytes are sliced at the intake report's offset and length and accepted only when
// the whole archive's SHA-256 and the slice's integrity value match the stored ones (fail closed). The package is the npm
// tarball intake and the market keep, unchanged, so `dsh plugin add <file>` / `npm install <file>` installs it.
import { createHash } from 'node:crypto';
import { DomainError } from '../errors.ts';

export interface ExportedPackage {
  /** `npm pack` file name: `<name>-<version>.tgz` (scope without `@`, `/` → `-`). */
  fileName: string;
  integrity: string;
  bytes: Buffer;
}

interface StoredPackageRef {
  name: string;
  version: string;
  integrity: string;
  offset: number;
  length: number;
}

export const packageUnavailable = () => new DomainError('conflict', '这个插件包暂时无法导出（没有可导出的字节）', { publicCode: 'package-unavailable' });

const isRef = (x: unknown): x is StoredPackageRef => {
  const o = x as Partial<StoredPackageRef> | null;
  return typeof o === 'object' && o !== null && typeof o.name === 'string' && typeof o.version === 'string' && typeof o.integrity === 'string' && Number.isSafeInteger(o.offset) && Number.isSafeInteger(o.length);
};

/** `npm pack` naming; anything outside the npm name alphabet is refused (never builds a header from odd text). */
export function packFileName(name: string, version: string): string {
  const base = name.startsWith('@') ? name.slice(1).replace('/', '-') : name;
  const file = `${base}-${version}.tgz`;
  if (!/^[a-z0-9][a-z0-9._~-]*-[0-9A-Za-z.+-]+\.tgz$/.test(file) || file.length > 214) throw packageUnavailable();
  return file;
}

/**
 * The root package (`rootName@rootVersion`) of an archive whose SHA-256 is `sha256`, from the stored package list (with
 * offsets). Any mismatch — archive hash, missing root entry, slice out of range, integrity — refuses with `package-unavailable`.
 */
export function rootPackageOf(archive: Buffer, sha256: string, packages: readonly unknown[] | null | undefined, rootName: string, rootVersion: string): ExportedPackage {
  if (createHash('sha256').update(archive).digest('hex') !== sha256) throw packageUnavailable();
  const root = (packages ?? []).filter(isRef).find((p) => p.name === rootName && p.version === rootVersion);
  if (root === undefined || root.offset < 0 || root.length <= 0 || root.offset + root.length > archive.length) throw packageUnavailable();
  const bytes = Buffer.from(archive.subarray(root.offset, root.offset + root.length));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== root.integrity) throw packageUnavailable();
  return { fileName: packFileName(rootName, rootVersion), integrity, bytes };
}
