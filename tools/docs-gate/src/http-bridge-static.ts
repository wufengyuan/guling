// Spec 046 (security M1, NFR-SEC-008): per-file static check that the data runner's HTTP bridge and tunnel never connect
// anywhere and never resolve a name, and that data-init only connects to its fixed loopback, tunnel and relay targets.
// Comments are ignored. The runtime stand-in tests (AC2) remain the behavioural proof; this keeps a later edit honest.

export interface StaticProblem {
  file: string;
  line: number;
  rule: string;
}

export const HTTP_BRIDGE_FILES = ['apps/plugin-runner/src/data/http-bridge.ts', 'apps/plugin-runner/src/data/tunnel.ts'];
export const DATA_INIT_FILE = 'apps/plugin-runner/sandbox/data-init.ts';

/** Removes comments (keeps line structure; string and template contents are kept, so `//` inside a string is not a comment). */
export function stripComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    const n = source[i + 1];
    if (c === '/' && n === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      out += c;
      i++;
      while (i < source.length && source[i] !== c) {
        if (source[i] === '\\') {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i];
        i++;
      }
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

/** The text between the parentheses of the call starting at `open` (the index of `(`), strings respected. */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === '`') {
      i++;
      while (i < text.length && text[i] !== c) i += text[i] === '\\' ? 2 : 1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Splits top-level call arguments on commas (nesting and strings respected). */
function splitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (c === "'" || c === '"' || c === '`') {
      i++;
      while (i < args.length && args[i] !== c) i += args[i] === '\\' ? 2 : 1;
      continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      out.push(args.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (args.slice(start).trim() !== '') out.push(args.slice(start).trim());
  return out;
}

/** The body range of `class <name>` (brace matched), or undefined. */
function classBody(text: string, name: string): [number, number] | undefined {
  const m = new RegExp(`\\bclass\\s+${name}\\b[^{]*\\{`).exec(text);
  if (m === null) return undefined;
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return [m.index, i];
  }
  return [m.index, text.length];
}

/** The `import … from 'node:<module>'` clauses of a file (comments already stripped). */
function importsOf(code: string, module: string): { index: number; typeOnly: boolean; defaultOrNamespace: boolean; named: string[] }[] {
  const out: { index: number; typeOnly: boolean; defaultOrNamespace: boolean; named: string[] }[] = [];
  for (const m of code.matchAll(new RegExp(`\\bimport\\s+(type\\s+)?([^;'"]*?)\\s+from\\s+'node:${module}'`, 'g'))) {
    const clause = m[2]!.trim();
    const brace = clause.indexOf('{');
    const outside = (brace < 0 ? clause : clause.slice(0, brace)).replace(/,/g, '').trim();
    const named = brace < 0 ? [] : clause.slice(brace + 1, clause.lastIndexOf('}')).split(',').map((p) => p.trim()).filter(Boolean);
    out.push({ index: m.index, typeOnly: m[1] !== undefined, defaultOrNamespace: outside !== '', named });
  }
  return out;
}

/** Rules of the HTTP bridge and the tunnel (design "需要同步的文档" item 10). */
export function httpBridgeProblems(file: string, source: string): StaticProblem[] {
  const problems: StaticProblem[] = [];
  const code = stripComments(source);
  // Strings are kept for the import specifiers; a copy with string contents blanked finds identifiers only.
  const add = (index: number, rule: string) => problems.push({ file, line: lineOf(code, index), rule });
  // Imports from node:net: only createServer and types; from node:http: only request, Agent and types (security review L1).
  // A default or namespace import (alone or beside named ones) is refused; an alias is refused as a different name.
  for (const [module, allowed] of [['net', ['createServer']], ['http', ['request', 'Agent']]] as const) {
    for (const imp of importsOf(code, module)) {
      if (imp.typeOnly) continue;
      if (imp.defaultOrNamespace) add(imp.index, `${module}-default-import`);
      for (const part of imp.named) if (!part.startsWith('type ') && !(allowed as readonly string[]).includes(part)) add(imp.index, `${module}-import:${part.split(/\s/)[0]}`);
    }
  }
  for (const [re, rule] of [
    [/'node:(?:tls|dns|dns\/promises|https|http2|dgram)'/g, 'forbidden-module'],
    // Bare specifiers only in an import (a string such as 'http' elsewhere is not a module).
    [/(?:\bfrom\s+|\bimport\s+)'(?:net|tls|dns|http|https|http2|dgram)'/g, 'forbidden-module'],
    [/\bundici\b/g, 'undici'],
    [/\bfetch\s*\(/g, 'fetch'],
    [/\bimport\s*\(/g, 'dynamic-import'],
    [/\brequire\s*\(/g, 'require'],
    [/\bagent\s*:\s*false\b/g, 'agent-false'],
    [/(?<![.\w])connect\s*\(/g, 'connect'],
    [/\.connect\s*\(/g, 'connect'],
  ] as const) for (const m of code.matchAll(re)) add(m.index!, rule);
  // createConnection: only the TunnelAgent's own method definition.
  const agent = classBody(code, 'TunnelAgent');
  for (const m of code.matchAll(/\bcreateConnection\b/g)) {
    const inAgent = agent !== undefined && m.index! > agent[0] && m.index! < agent[1];
    const definition = /^\s*(?:override\s+)?createConnection\s*\(/.test(code.slice(code.lastIndexOf('\n', m.index!) + 1));
    if (!(inAgent && definition)) add(m.index!, 'createConnection');
  }
  // Request option objects: no host / hostname / port / socketPath / lookup / createConnection; `agent` only a new TunnelAgent.
  for (const m of code.matchAll(/\brequest\s*\(/g)) {
    const args = callArgs(code, m.index! + m[0].length - 1);
    // The first argument is an object literal: never a URL string or an options object built elsewhere (security review L1).
    if (!args.trimStart().startsWith('{')) add(m.index!, 'request-first-arg');
    for (const k of args.matchAll(/(?:^|[{,\s])(host|hostname|port|socketPath|lookup|createConnection|family|localAddress)\s*:/g)) add(m.index!, `request-option:${k[1]}`);
    for (const k of args.matchAll(/\bagent\s*:\s*([^,}]+)/g)) if (!/^new\s+TunnelAgent\s*\(/.test(k[1]!.trim())) add(m.index!, 'request-agent');
    if (/\.\.\./.test(args)) add(m.index!, 'request-spread');
  }
  return problems;
}

/**
 * data-init: `connect(` / `createConnection(` only as a bare call to the literal loopback (host argument), the tunnel path or
 * a relay path; never a method-style `.connect(` / `.createConnection(`, never `new Socket(` / `new net.Socket(`, and never a
 * default or namespace import of node:net (security review L1).
 */
export function dataInitProblems(file: string, source: string): StaticProblem[] {
  const problems: StaticProblem[] = [];
  const code = stripComments(source);
  const add = (index: number, rule: string) => problems.push({ file, line: lineOf(code, index), rule });
  for (const m of code.matchAll(/(?<![\w.])(?:connect|createConnection)\s*\(/g)) {
    const args = splitArgs(callArgs(code, m.index + m[0].length - 1));
    const ok =
      (args.length === 1 && (args[0] === "'/run/mcp/t.sock'" || args[0]!.startsWith('`/run/ds/'))) ||
      (args.length === 2 && args[1] === "'127.0.0.1'");
    if (!ok) add(m.index, 'data-init-connect');
  }
  for (const m of code.matchAll(/\.\s*(?:connect|createConnection)\s*\(/g)) add(m.index, 'data-init-connect');
  for (const m of code.matchAll(/\bnew\s+(?:[\w$]+\s*\.\s*)?Socket\s*\(/g)) add(m.index, 'data-init-socket');
  for (const imp of importsOf(code, 'net')) if (!imp.typeOnly && imp.defaultOrNamespace) add(imp.index, 'data-init-net-import');
  for (const m of code.matchAll(/'node:(?:dns|dns\/promises|tls|https|http|http2|dgram)'|(?:\bfrom\s+|\bimport\s+)'(?:net|tls|dns|http|https|http2|dgram)'|\bfetch\s*\(|\bimport\s*\(|\brequire\s*\(/g)) add(m.index, 'data-init-forbidden');
  return problems;
}
