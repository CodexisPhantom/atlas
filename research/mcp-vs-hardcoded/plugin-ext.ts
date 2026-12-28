import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createChatTools } from "../../packages/api/src/chat/tools";
import { createSeededDatabase, snapshotProposals, writeStateFile } from "./common";

console.log = (...args: unknown[]) => console.error(...args);

export default async function (pi: ExtensionAPI) {
  const taskId = process.env.ATLAS_TASK_ID;
  const stateFile = process.env.ATLAS_STATE_FILE;
  if (!taskId || !stateFile) throw new Error("ATLAS_TASK_ID and ATLAS_STATE_FILE are required");
  const db = await createSeededDatabase(taskId);
  writeStateFile(stateFile, await snapshotProposals(db));
  const tools = createChatTools({ db, userId: "u1", sessionId: "research-plugin" });
  for (const tool of tools) {
    pi.registerTool({
      name: tool.definition.name,
      label: tool.definition.name,
      description: tool.definition.description,
      parameters: tool.definition.parameters as Record<string, unknown>,
      async execute(callId, params) {
        try {
          const result = await tool.run(params as Record<string, unknown>, {
            id: callId,
            name: tool.definition.name,
            arguments: params as Record<string, unknown>,
          });
          writeStateFile(stateFile, await snapshotProposals(db));
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
        } catch (error) {
          writeStateFile(stateFile, await snapshotProposals(db));
          return {
            content: [{ type: "text", text: (error as Error).message }],
            details: {},
            isError: true,
          };
        }
      },
    });
  }
}
