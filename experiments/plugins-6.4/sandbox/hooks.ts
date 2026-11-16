// Spec 038 T001 / E1 (d): sandbox module hooks (defence in depth; gVisor is the boundary).
// Loaded via `node --import /opt/sbx/hooks.ts`. SBX_HOOK_SCOPE=global denies for every importer (design as written);
// SBX_HOOK_SCOPE=plugin denies only for importers under /plugin (needed if allowed packages import denied builtins).
import { builtinModules, registerHooks } from 'node:module';

// Design section 3 deny list, verbatim.
const DENY = new Set(['vm', 'inspector', 'net', 'http', 'https', 'http2', 'tls', 'child_process', 'worker_threads', 'cluster', 'dgram', 'dns', 'fs', 'fs/promises', 'module', 'v8', 'repl']);
const EXTRA = (process.env.SBX_HOOK_EXTRA_DENY ?? '').split(',').filter(Boolean);
for (const e of EXTRA) DENY.add(e);
const BUILTINS = new Set(builtinModules);
const SCOPE = process.env.SBX_HOOK_SCOPE ?? 'global';
const KIT_SLIM = 'file:///opt/sbx/kit-plugin.ts';
const KIT_PARENT = 'file:///app/apps/connectors/synthetic-clinical/src/main.ts';
const ZOD_PARENT = 'file:///app/packages/mcp-kit/src/index.ts';
const ALLOWED_ROOTS = ['file:///plugin/', 'file:///opt/sbx/', 'file:///app/packages/', 'file:///app/node_modules/.pnpm/'];

function deny(spec: string, why: string): never {
  const e = new Error(`plugin import denied: ${spec} (${why})`) as Error & { code: string };
  e.code = 'ERR_GULING_IMPORT_DENIED';
  throw e;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? '';
    const enforce = SCOPE === 'global' || parent.startsWith('file:///plugin/');
    if (/^(data|https?|blob):/i.test(specifier)) deny(specifier, 'scheme');
    const bare = specifier.replace(/^node:/, '');
    if (BUILTINS.has(bare) || specifier.startsWith('node:')) {
      if (enforce && (DENY.has(bare) || DENY.has(bare.split('/')[0]))) deny(specifier, 'builtin');
      return nextResolve(specifier, context);
    }
    if (specifier === '@guling/mcp-kit/plugin') return nextResolve(KIT_SLIM, context);
    if (specifier === '@guling/mcp-kit') return nextResolve(specifier, { ...context, parentURL: KIT_PARENT });
    if (specifier === 'zod' || specifier.startsWith('zod/')) return nextResolve(specifier, { ...context, parentURL: ZOD_PARENT });
    const isRelOrAbs = specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:');
    if (enforce && parent.startsWith('file:///plugin/') && !isRelOrAbs) deny(specifier, 'package not allowed');
    const r = nextResolve(specifier, context);
    if (enforce && r.url.startsWith('file:') && !ALLOWED_ROOTS.some((p) => r.url.startsWith(p))) deny(specifier, `outside allowed roots: ${r.url}`);
    if (enforce && parent.startsWith('file:///plugin/') && isRelOrAbs && !r.url.startsWith('file:///plugin/')) deny(specifier, 'plugin may only import its own files');
    return r;
  },
});
