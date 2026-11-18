// Minimal stdio MCP server (newline-delimited JSON-RPC) of the compatibility fixture: one tool, synthetic data only.
import { createInterface } from 'node:readline';
import { add } from '@guling-fixture/mcp-util';
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'guling-fixture-stdio', version: '1.0.0' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'fixture_add', description: 'Add two numbers (synthetic fixture).', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } }] } });
  else if (msg.method === 'tools/call') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(add(msg.params?.arguments?.a, msg.params?.arguments?.b)) }] } });
  else if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
  else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
}
