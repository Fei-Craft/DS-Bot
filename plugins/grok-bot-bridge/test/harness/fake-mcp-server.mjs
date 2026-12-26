// A fixed fake MCP server (stdio, ndjson JSON-RPC) used to self-test the harness client.
// Supports: initialize, tools/list, tools/call (echo tool).
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, "");
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id === undefined || msg.id === null) continue; // notifications ignored
    if (msg.method === "initialize") {
      send(msg.id, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "0.0.1" },
      });
    } else if (msg.method === "tools/list") {
      send(msg.id, {
        tools: [
          {
            name: "echo",
            description: "echoes back the text argument",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          },
        ],
      });
    } else if (msg.method === "tools/call" && msg.params?.name === "echo") {
      send(msg.id, { content: [{ type: "text", text: String(msg.params.arguments?.text ?? "") }] });
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\n");
    }
  }
});

function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
