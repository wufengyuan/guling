// Spec 048 AC7 (security re-review F2): the platform flag is read only where the allow-list says, counted per file by
// token (type fields, object keys, property reads and comments all count). One more, one fewer, or a file outside the
// list fails; destructuring and bracket access fail regardless of the list.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');

/** (file, token count) after spec 048; measured in T001. */
const ALLOWED: Readonly<Record<string, number>> = {
  // Principal field; isPrivileged parameter type and read; holdsPlatformRole.
  'packages/core/src/authz.ts': 4,
  // Member field; principal key and read; platform-target status guard; isPrivileged argument key and read.
  'packages/core/src/tenancy.ts': 6,
  'packages/core/src/oidc-login.ts': 1,
  'packages/db/src/repos.ts': 1,
  'packages/db/src/sso.ts': 1,
  // memberDto key and read.
  'apps/server/src/handlers/auth.ts': 2,
  // Bootstrap and break-glass reset audit payload keys (before / after).
  'apps/server/src/bootstrap.ts': 4,
};

const TOKEN = /\bplatformAdmin\b/g;
/**
 * Destructuring and element access, whatever the allow-list says — found on the TypeScript syntax tree, so a binding
 * spread over several lines is caught too (spec 048 security review L1):
 * - an object binding pattern element named `platformAdmin` (`const { platformAdmin } = p`, `({ platformAdmin: f }) =>`,
 *   parameters, catch clauses, for-of heads);
 * - an object literal used as an assignment target with such a property (`({ platformAdmin } = p)`);
 * - an element access with the key `'platformAdmin'` (string or template literal).
 */
const named = (n: ts.PropertyName | ts.BindingName | undefined): boolean => n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'platformAdmin';

function flagMisuse(fileName: string, text: string): number[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines: number[] = [];
  const at = (n: ts.Node) => lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
  const literalTarget = (o: ts.ObjectLiteralExpression) => {
    for (const prop of o.properties) {
      if ((ts.isShorthandPropertyAssignment(prop) || ts.isPropertyAssignment(prop)) && named(prop.name)) at(prop);
      else if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) literalTarget(prop.initializer);
    }
  };
  const visit = (n: ts.Node): void => {
    if (ts.isObjectBindingPattern(n)) for (const el of n.elements) if (named(el.propertyName) || (el.propertyName === undefined && named(el.name))) at(el);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(n.left)) literalTarget(n.left);
    if (ts.isElementAccessExpression(n) && (ts.isStringLiteral(n.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(n.argumentExpression)) && n.argumentExpression.text === 'platformAdmin') at(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function scanned(): string[] {
  const files: string[] = [];
  for (const top of ['packages', 'apps']) {
    for (const pkg of readdirSync(join(ROOT, top))) {
      if (top === 'apps' && pkg === 'workbench') continue;
      const src = join(ROOT, top, pkg, 'src');
      try {
        if (!statSync(src).isDirectory()) continue;
      } catch {
        continue;
      }
      sources(src, files);
    }
  }
  return files;
}

describe('REQ-TEN-002 平台标志的读取位置（规格 048 AC7）', () => {
  it('REQ-TEN-002 平台标志只在允许清单中的位置读取', () => {
    const counts: Record<string, number> = {};
    const forbidden: string[] = [];
    for (const f of scanned()) {
      const text = readFileSync(f, 'utf8');
      const rel = relative(ROOT, f).split('\\').join('/');
      const n = text.match(TOKEN)?.length ?? 0;
      if (n > 0) counts[rel] = n;
      for (const line of flagMisuse(rel, text)) forbidden.push(`${rel}:${line}`);
    }
    expect(forbidden).toEqual([]);
    expect(counts).toEqual(ALLOWED);
  });

  it('REQ-TEN-002 失败模式能识别解构与方括号访问', () => {
    const bad = [
      'const { platformAdmin } = p;', 'const { tenantId, platformAdmin: flag } = p;', 'let {platformAdmin = false} = p;', '({ platformAdmin } = p);',
      'function f({ tenantId, platformAdmin }: P) {}', 'const f = ({ platformAdmin }) => platformAdmin;', 'const g = ({ platformAdmin: f }: P) => f;',
      "if (p['platformAdmin']) {}", 'p["platformAdmin"];', 'p[`platformAdmin`];', 'for (const { platformAdmin } of list) {}',
      // Multi-line destructuring (security review L1).
      'const {\n  tenantId,\n  platformAdmin,\n} = p;', 'function h({\n  memberId,\n  platformAdmin: isPlatform,\n}: P) {\n  return isPlatform;\n}', '({\n  platformAdmin: x,\n} = p);',
    ];
    for (const code of bad) expect(flagMisuse('bad.ts', code).length, code).toBeGreaterThan(0);
    const ok = [
      'interface P {\n  platformAdmin: boolean;\n}', 'const x = { tenantId, memberId, platformAdmin: member.platformAdmin, tenantRoles };', 'const holdsPlatformRole = (p: Principal): boolean => p.platformAdmin;',
      'export const isPrivileged = (m: { platformAdmin: boolean; tenantRoles: readonly string[] }): boolean => m.platformAdmin;',
      'if (isPrivileged({ platformAdmin: before.platformAdmin, tenantRoles: roles })) await x();', 'const toMember = (r: Row): Member => ({ id: r.id, platformAdmin: r.platform_admin, status: r.status });',
      "await audit(tenantId, 'member.bootstrapped', memberId, { platformAdmin: true });", 'if (p.platformAdmin === true) {}', 'const o = {\n  platformAdmin: true,\n};',
    ];
    for (const code of ok) expect(flagMisuse('ok.ts', code), code).toEqual([]);
  });
});
