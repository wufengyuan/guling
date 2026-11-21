// Synthetic HTTP data plugin sample (spec 046 AC12): a Streamable HTTP MCP server on 127.0.0.1:3000/mcp — the endpoint
// the official DSH MCP template row names. In a standalone DSH the author starts it first; in Guling the data runner starts
// it inside the data sandbox from `guling-data.json`. Listens on the IPv4 loopback only. Synthetic data only.
import { createMcpHttpServer } from './http.mjs';
import { callTool, InvalidParams, TOOLS } from './tools.mjs';

const server = createMcpHttpServer({ tools: TOOLS, callTool, isInvalidParams: (e) => e instanceof InvalidParams });
server.listen(Number(process.env.SYNTHH_PORT ?? 3000), '127.0.0.1');
