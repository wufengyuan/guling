// PX-E9 probe: a stdio MCP server whose only tool reports how it was started (cwd, argv). Synthetic.
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') return send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rel', version: '1.0.0' } } });
  if (req.method === 'tools/list') return send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'where', description: 'Report cwd and argv.', inputSchema: { type: 'object', properties: {} } }] } });
  if (req.method === 'tools/call') return send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(1) }) }] } });
  send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
});
