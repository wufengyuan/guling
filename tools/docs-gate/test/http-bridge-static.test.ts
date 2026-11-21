// Spec 046 AC2 (security M1): the per-file static check of the HTTP bridge, the tunnel and data-init — each rule with a
// violating and a conforming sample, and the real files pass.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DATA_INIT_FILE, dataInitProblems, HTTP_BRIDGE_FILES, httpBridgeProblems } from '../src/http-bridge-static.ts';

const root = resolve(import.meta.dirname, '../../..');
const rules = (source: string) => httpBridgeProblems('x.ts', source).map((p) => p.rule);
const initRules = (source: string) => dataInitProblems('d.ts', source).map((x) => x.rule);

describe('NFR-SEC-008 HTTP 桥不做任何名称解析（规格 046，安全 M1）', () => {
  it('NFR-SEC-008 HTTP 桥不做任何名称解析，DNS 重绑定无从发生', () => {
    const cases: [string, string, string][] = [
      ["import { connect, createServer } from 'node:net';", "import { createServer, type Socket } from 'node:net';", 'net-import:connect'],
      ["import net from 'node:net';", "import type { Socket } from 'node:net';", 'net-default-import'],
      ["import { lookup } from 'node:dns';", "import { request } from 'node:http';", 'forbidden-module'],
      ["const d = await import('node:dns');", "const x = 1;", 'dynamic-import'],
      ["const t = require('node:tls');", "const t = 1;", 'require'],
      ["import { request } from 'undici';", "import { Agent } from 'node:http';", 'undici'],
      ["await fetch('http://127.0.0.1/');", "await take();", 'fetch'],
      ["socket.connect(3000, '127.0.0.1');", "socket.destroy();", 'connect'],
      ["const s = connect('/x');", "const s = take();", 'connect'],
      ["request({ method: 'POST', agent: false });", "request({ method: 'POST', agent: new TunnelAgent(s) });", 'agent-false'],
      ["request({ method: 'POST', hostname: 'h', agent: new TunnelAgent(s) });", "request({ method: 'POST', setHost: false, agent: new TunnelAgent(s) });", 'request-option:hostname'],
      ["request({ host: '127.0.0.1', agent: new TunnelAgent(s) });", "request({ headers: { Host: '127.0.0.1:3000' }, agent: new TunnelAgent(s) });", 'request-option:host'],
      ["request({ port: 3000, agent: new TunnelAgent(s) });", "request({ path: '/mcp', agent: new TunnelAgent(s) });", 'request-option:port'],
      ["request({ socketPath: '/run/x', agent: new TunnelAgent(s) });", "request({ path: '/mcp', agent: new TunnelAgent(s) });", 'request-option:socketPath'],
      ["request({ lookup: myLookup, agent: new TunnelAgent(s) });", "request({ path: '/mcp', agent: new TunnelAgent(s) });", 'request-option:lookup'],
      ["request({ agent: globalAgent });", "request({ agent: new TunnelAgent(s) });", 'request-agent'],
      ["request({ ...opts, agent: new TunnelAgent(s) });", "request({ path, agent: new TunnelAgent(s) });", 'request-spread'],
      ["const c = net.createConnection(3000);", "class TunnelAgent extends Agent {\n  override createConnection(): Socket {\n    return s;\n  }\n}", 'createConnection'],
      ["class Other extends Agent {\n  override createConnection(): Socket {\n    return s;\n  }\n}", "class TunnelAgent extends Agent {\n  createConnection(): Socket {\n    return s;\n  }\n}", 'createConnection'],
    ];
    const l1Cases: [string, string, string][] = [
      // Security review L1 (implementation): the reviewer's synthetic snippets.
      ["request('http://evil.example/x');", "request({ path: '/mcp', agent: new TunnelAgent(s) });", 'request-first-arg'],
      ["const o = { host: 'evil', port: 80 }; request(o);", "request({ method: 'POST', agent: new TunnelAgent(s) });", 'request-first-arg'],
      ["import { get } from 'node:http';\nget({ path: '/mcp' });", "import { Agent, request, type IncomingMessage } from 'node:http';", 'http-import:get'],
      ["import { request as r } from 'node:http';", "import type { ClientRequest } from 'node:http';", 'http-import:request'],
      ["import http from 'node:http';", "import { request } from 'node:http';", 'http-default-import'],
      ["import * as http from 'node:http';", "import { Agent } from 'node:http';", 'http-default-import'],
      ["import net, { createServer } from 'node:net';", "import { createServer } from 'node:net';", 'net-default-import'],
      ["import { get } from 'http';", "import { request } from 'node:http';", 'forbidden-module'],
    ];
    for (const [bad, good, rule] of [...cases, ...l1Cases]) {
      expect(rules(bad), bad).toContain(rule);
      expect(rules(good), good).toEqual([]);
    }
    // Comments never count.
    expect(rules("// connect( fetch( import('node:dns') agent: false\n/* createConnection */")).toEqual([]);
    // The real files pass.
    for (const f of HTTP_BRIDGE_FILES) expect(httpBridgeProblems(f, readFileSync(resolve(root, f), 'utf8')), f).toEqual([]);
  });

  it('NFR-SEC-008 data-init 只连接字面量回环、隧道路径与中继路径', () => {
    expect(initRules("connect(port, host);")).toEqual(['data-init-connect']);
    expect(initRules("connect(`/run/x/${i}.sock`);")).toEqual(['data-init-connect']);
    expect(initRules("connect({ host: '127.0.0.1', port });")).toEqual(['data-init-connect']);
    expect(initRules("const u = connect(target);")).toEqual(['data-init-connect']);
    expect(initRules("import { lookup } from 'node:dns';")).toEqual(['data-init-forbidden']);
    // Security review L1 (implementation): namespace / default net imports, method-style connects and new sockets.
    expect(initRules("net.connect(80, '10.0.0.1');")).toEqual(['data-init-connect']);
    expect(initRules("net.connect(80, '127.0.0.1');")).toEqual(['data-init-connect']);
    expect(initRules("new net.Socket().connect(80, '10.0.0.1');")).toEqual(expect.arrayContaining(['data-init-socket', 'data-init-connect']));
    expect(initRules("const s = new Socket();")).toEqual(['data-init-socket']);
    expect(initRules("x.createConnection({ port: 80 });")).toEqual(['data-init-connect']);
    expect(initRules("import net from 'node:net';")).toEqual(['data-init-net-import']);
    expect(initRules("import * as net from 'node:net';")).toEqual(['data-init-net-import']);
    expect(initRules("import net, { connect } from 'node:net';")).toEqual(['data-init-net-import']);
    expect(initRules("import { connect, createServer, type Socket } from 'node:net';")).toEqual([]);
    expect(initRules("s.once('connect', () => undefined);")).toEqual([]);
    expect(initRules("import { connect } from 'net';")).toContain('data-init-forbidden');
    expect(initRules("if (mode !== 'http') fail(64);")).toEqual([]);
    expect(initRules("connect(port, '127.0.0.1'); connect('/run/mcp/t.sock'); connect(`/run/ds/${f.index}.sock`); server.listen(f.port, `127.0.0.${2 + f.index}`);")).toEqual([]);
    expect(dataInitProblems(DATA_INIT_FILE, readFileSync(resolve(root, DATA_INIT_FILE), 'utf8'))).toEqual([]);
  });
});
