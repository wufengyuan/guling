// Sandbox module hooks (spec 038 design 3 "沙箱内引导"; defence in depth — the gVisor sandbox is the boundary).
// Loaded with `node --import /opt/app/sandbox/hooks.js`; decides EVERY import, for every importer (the bootstrap,
// zod, the kit entry and the plugin alike):
//   - builtins: only the allowlist below (with or without `node:`);
//   - packages: only `@guling/mcp-kit/plugin` and `zod` (incl. subpath exports), resolved under <app>/node_modules;
//   - files: `.ts` under /plugin, and files inside those two package directories;
//   - everything else (data:, http:, https:, other packages, other paths) is refused.
// Paths derive from this file's location (<app>/sandbox/hooks.js, plugin root <app>/../../plugin) so the same file
// works in the sandbox root (/opt/app, /plugin) and in unit tests. Only imports node:module.
import { builtinModules, registerHooks, stripTypeScriptTypes } from 'node:module';

// Node's type stripper (amaro) instantiates its WebAssembly module lazily through the global `WebAssembly`, which
// child.ts deletes before importing the plugin's .ts files. Initialise it now, while the global still exists.
stripTypeScriptTypes('const warm: number = 1;');

/** Same list as PLUGIN_BUILTIN_ALLOWLIST in packages/core/src/plugins/rules.ts (a unit test compares them). */
export const BUILTIN_ALLOWLIST: readonly string[] = ['buffer', 'crypto', 'util', 'util/types', 'url', 'events', 'string_decoder', 'timers', 'timers/promises', 'path', 'path/posix', 'assert', 'assert/strict'];

const APP = new URL('../', import.meta.url).href;
const PLUGIN = new URL('../../../plugin/', import.meta.url).href;
const CHILD = new URL('./child.js', import.meta.url).href;
const KIT_DIR = `${APP}node_modules/@guling/mcp-kit/`;
const ZOD_DIR = `${APP}node_modules/zod/`;
const BUILTINS = new Set(builtinModules);
const ZOD_SPECIFIER = /^zod(\/[a-z0-9][a-z0-9_-]*)*$/;

function deny(specifier: string): never {
  const error = new Error(`import not allowed: ${specifier.slice(0, 100)}`) as Error & { code: string };
  error.code = 'ERR_GULING_IMPORT_DENIED';
  throw error;
}

const inPackages = (url: string) => url.startsWith(KIT_DIR) || url.startsWith(ZOD_DIR);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
    if (specifier.startsWith('node:') || BUILTINS.has(bare)) {
      if (!BUILTIN_ALLOWLIST.includes(bare)) deny(specifier);
      return nextResolve(`node:${bare}`, context);
    }
    if (specifier === '@guling/mcp-kit/plugin' || ZOD_SPECIFIER.test(specifier)) {
      // Resolved as if imported by the bootstrap, so a plugin under /plugin finds <app>/node_modules.
      const resolved = nextResolve(specifier, { ...context, parentURL: CHILD });
      if (!inPackages(resolved.url)) deny(specifier);
      return resolved;
    }
    const isPath = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/') || specifier.startsWith('file:');
    if (!isPath) deny(specifier);
    const resolved = nextResolve(specifier, context);
    const url = resolved.url;
    if (url === CHILD && context.parentURL === undefined) return resolved;
    if (url.startsWith(PLUGIN) && url.endsWith('.ts')) return resolved;
    if (inPackages(url)) return resolved;
    return deny(specifier);
  },
});
