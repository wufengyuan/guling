// npm registry request targets the `pkg` relay upstream forwards and the package source serves (spec 040 AC4, design
// 4.5): fixed whole-match patterns, GET only; a package file's base name must equal the package name.
export type PkgTarget = { kind: 'metadata'; name: string } | { kind: 'tarball'; name: string; version: string };

const SCOPE = '@[a-z0-9][a-z0-9._-]*';
const NAME = '[a-z0-9][a-z0-9._-]*';
const VERSION = '\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?';
/** Package metadata: `/<name>` or `/@<scope>%2f<name>` (T001 E3: pnpm sends `%2F`). */
export const PKG_METADATA = new RegExp(`^/(?:(${SCOPE})%2[fF])?(${NAME})$`);
/** Default-form package file: `/<name>/-/<name>-<version>.tgz`, `/@<scope>/<name>/-/<name>-<version>.tgz` (base name = package name). */
export const PKG_TARBALL = new RegExp(`^/(?:(${SCOPE})/)?(${NAME})/-/\\2-(${VERSION})\\.tgz$`);

export function matchPkg(method: string, target: string): PkgTarget | undefined {
  if (method !== 'GET' || target.length > 512) return undefined;
  const t = PKG_TARBALL.exec(target);
  if (t) return { kind: 'tarball', name: t[1] ? `${t[1]}/${t[2]}` : t[2]!, version: t[3]! };
  const m = PKG_METADATA.exec(target);
  if (m) return { kind: 'metadata', name: m[1] ? `${m[1]}/${m[2]}` : m[2]! };
  return undefined;
}

