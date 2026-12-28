import { createChatTools } from "../../packages/api/src/chat/tools";
import { createSeededDatabase, snapshotProposals, writeStateFile } from "./common";

console.log = (...args: unknown[]) => console.error(...args);

const taskId = process.env.ATLAS_TASK_ID;
const stateFile = process.env.ATLAS_STATE_FILE;
if (!taskId || !stateFile) {
  console.error("ATLAS_TASK_ID and ATLAS_STATE_FILE are required");
  process.exit(1);
}

const db = await createSeededDatabase(taskId);
const tools = createChatTools({ db, userId: "u1", sessionId: "research-mcp" });
writeStateFile(stateFile, await snapshotProposals(db));

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message: Record<string, unknown>): Promise<void> {
  const id = message.id;
  const method = typeof message.method === "string" ? message.method : "";
  const params = (message.params && typeof message.params === "object"
    ? message.params
    : {}) as Record<string, unknown>;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "atlas-proposals", version: "1.0.0" },
      },
    });
    return;
  }
  if (method.startsWith("notifications/")) return;
  if (method === "ping") {
    if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: tools.map((tool) => ({
          name: tool.definition.name,
          description: tool.definition.description,
          inputSchema: tool.definition.parameters,
        })),
      },
    });
    return;
  }
  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;
    const tool = tools.find((candidate) => candidate.definition.name === name);
    if (!tool) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true },
      });
      return;
    }
    try {
      const result = await tool.run(args, {
        id: `mcp-${String(id ?? crypto.randomUUID())}`,
        name,
        arguments: args,
      });
      writeStateFile(stateFile, await snapshotProposals(db));
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: false },
      });
    } catch (error) {
      writeStateFile(stateFile, await snapshotProposals(db));
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: (error as Error).message }], isError: true },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = "";
let stdinEnded = false;
let pending = 0;
function maybeExit(): void {
  if (stdinEnded && pending === 0) process.exit(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    pending += 1;
    void handle(message)
      .catch((error) => {
        console.error("MCP handler error:", error);
      })
      .finally(() => {
        pending -= 1;
        maybeExit();
      });
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
