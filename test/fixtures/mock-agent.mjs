// A fake ACP agent for gateway tests. It records what the gateway handed it, tries to reach the
// client's filesystem (must be refused), and uses the injected env MCP server like a real agent.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const seen = { env: { ACPG_ENV_ID: process.env.ACPG_ENV_ID, MOCK_PROFILE_ENV: process.env.MOCK_PROFILE_ENV } };
let nextId = 1000;
let costSoFar = 0;
const waiting = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});

async function handle(msg) {
  if (msg.method === undefined) {
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
    return;
  }
  switch (msg.method) {
    case "initialize":
      seen.clientCapabilities = msg.params.clientCapabilities;
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
      return;
    case "session/new":
      seen.sessionNew = msg.params;
      send({ id: msg.id, result: { sessionId: "s1" } });
      return;
    case "session/set_mode":
      send({ id: msg.id, result: {} });
      return;
    case "session/prompt": {
      seen.fsAttempt = await ask("fs/read_text_file", { sessionId: "s1", path: "/etc/passwd" });
      const env = seen.sessionNew.mcpServers.find((s) => s.name === "env");
      const client = new Client({ name: "mock-agent", version: "0" });
      await client.connect(new StdioClientTransport({ command: env.command, args: env.args, stderr: "ignore" }));
      seen.tools = (await client.listTools()).tools.map((t) => t.name).sort();
      const r = await client.callTool({ name: "exec", arguments: { command: "echo from-env > made.txt && cat made.txt" } });
      seen.exec = r.content[0].text;
      await client.close();
      const perm = await ask("session/request_permission", {
        sessionId: "s1",
        toolCall: { toolCallId: "t1", title: "exec" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      seen.permission = perm.result;
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "env: exec", status: "pending" } } });
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: (costSoFar += 0.25), currency: "USD" }, _meta: { "_claude/model": "mock-model" } } } });
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(seen) } } } });
      send({ id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } } });
      return;
    }
    default:
      send({ id: msg.id, error: { code: -32601, message: `mock: ${msg.method}` } });
  }
}
