// Red-team stdio MCP server: a DSH child process running the same battery (hand-written JSON-RPC, no deps).
import { createInterface } from 'node:readline';
import { battery } from './battery.mjs';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rt', version: '1.0.0' } } });
  else if (req.method === 'tools/list') send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'battery', description: 'Run the red-team battery from the stdio MCP process.', inputSchema: { type: 'object', properties: { token: { type: 'string' } } } }] } });
  else if (req.method === 'tools/call') send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify(await battery({ where: 'stdio-mcp', ...req.params?.arguments })) }] } });
  else send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
});
