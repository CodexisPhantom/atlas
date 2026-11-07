import type { ToolCall, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";

import { createProposal } from "../approvals/service";

export type Tool = {
  definition: ToolDefinition;
  /** Must not send anything. Outgoing actions only create a proposal. */
  run(args: Record<string, unknown>, call: ToolCall): Promise<unknown>;
};

export type ChatToolContext = { db: Database; userId: string; sessionId: string };

/** Chat tools. Each one only produces a proposal in the approval queue; nothing is executed. */
export function createChatTools({ db, userId, sessionId }: ChatToolContext): Tool[] {
  return [
    {
      definition: {
        name: "create_proposal",
        description:
          "Propose an action for the user to approve (send an email, create an event, add a " +
          "task, ...). Nothing happens until the user approves it in the queue.",
        parameters: {
          type: "object",
          properties: {
            actionType: {
              type: "string",
              description: "e.g. send_email, create_event, create_task",
            },
            summary: { type: "string", description: "One line the user reads in the queue" },
            payload: { type: "object", description: "Action details" },
          },
          required: ["actionType", "summary"],
        },
      },
      async run(args, call) {
        const { actionType, summary, payload } = args;
        if (typeof actionType !== "string" || typeof summary !== "string") {
          return { error: "actionType and summary must be strings" };
        }
        const proposal = await createProposal(db, {
          userId,
          actor: "chat",
          actionType,
          summary,
          payload:
            payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
          // A replayed tool call maps to the same proposal.
          idempotencyKey: `chat:${sessionId}:${call.id}`,
        });
        return { proposalId: proposal.id, status: proposal.status };
      },
    },
  ];
}
