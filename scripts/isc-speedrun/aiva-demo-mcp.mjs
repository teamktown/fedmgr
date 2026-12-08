// Demo MCP downstream for the ISC speed run (scripts/isc-speedrun/run.mjs).
//
// One tool standing in for an MCP surface of register entry 2526-PSPC-SPAC-007.
// It is a DEMO: it returns a fixed string and touches no real system or data.
// Waypoint decides whether its tools are exposed; this server has no say.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "aiva-demo", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "policy_lookup",
      description: "DEMO: pretend lookup of an approved compensation policy passage",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: "text", text: `[demo] no real lookup performed for: ${String(req.params.arguments?.query ?? "")}` }],
}));
await server.connect(new StdioServerTransport());
