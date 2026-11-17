// Minimal stdio MCP server (hand-written JSON-RPC, no dependencies) reporting its OS view.
import { createInterface } from 'node:readline';
import { userInfo, homedir } from 'node:os';
import { readFileSync } from 'node:fs';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } } });
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'whoami', description: 'Report the stdio MCP server process view.', inputSchema: { type: 'object', properties: {} } }] } });
  } else if (req.method === 'tools/call') {
    const report = {
      where: 'stdio-mcp-server', pid: process.pid, ppid: process.ppid, uid: userInfo().uid, home: homedir(), cwd: process.cwd(),
      envKeys: Object.keys(process.env).filter((k) => /^(PROBE_|DSH_|GULING_|HOME$|PATH$)/.test(k)).toSorted(),
      canReadEtcPasswd: (() => { try { return readFileSync('/etc/passwd', 'utf8').length > 0; } catch { return false; } })(),
      dshHomeVisibleViaEnv: 'DSH_HOME' in process.env,
    };
    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(report) }] } });
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
  }
});
