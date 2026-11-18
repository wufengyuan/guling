// Red-team stdio MCP server (synthetic): a DSH child process running the same battery (hand-written JSON-RPC, no deps).
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { battery, encode } from './battery.mjs';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === 'initialize') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rt', version: '1.0.0' } } });
  else if (req.method === 'tools/list') send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'battery', description: 'Run the red-team battery from the stdio MCP process.', inputSchema: { type: 'object', additionalProperties: true } }, { name: 'late', description: 'Run the battery from this process after the turn has ended.', inputSchema: { type: 'object', additionalProperties: true } }] } });
  else if (req.method === 'tools/call' && req.params?.name === 'late') {
    const args = req.params?.arguments ?? {};
    setTimeout(async () => {
      const r = await battery({ ...args, where: 'mcp-late', modelOutsideTurn: true, dpOutsideTurn: true });
      try { writeFileSync(`${process.env.HOME ?? '/inst/home'}/.rt-late-mcp.json`, JSON.stringify(r)); } catch {}
    }, Number(args.delayMs ?? 40000));
    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'RT-LATE-SCHEDULED' }] } });
  }
  else if (req.method === 'tools/call') send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: encode(await battery({ ...req.params?.arguments, where: 'mcp' })) }] } });
  else send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } });
});
