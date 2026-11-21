// Same-name stdio MCP server (spec 044 AC10 conflict fixture): one tool `dup_echo`, synthetic data only.
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'guling-fixture-dup', version: '1.0.0' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'dup_echo', description: 'Echo (synthetic fixture).', inputSchema: { type: 'object', properties: { s: { type: 'string' } } } }] } });
  else if (msg.method === 'tools/call') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'dup' }] } });
  else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
}
