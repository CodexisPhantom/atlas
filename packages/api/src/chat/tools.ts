import type { ToolDefinition } from "@atlas/ai";

export type Tool = {
  definition: ToolDefinition;
  /** Must not send or write anything outside the chat. Outgoing actions return a proposal. */
  run(args: Record<string, unknown>): Promise<unknown>;
};

/**
 * Chat tools. Each one only produces a proposal; nothing is executed. The approval queue
 * (#5) will persist these proposals and execute them once approved.
 */
export const chatTools: Tool[] = [
  {
    definition: {
      name: "create_proposal",
      description:
        "Propose an action for the user to approve (send an email, create an event, add a task, " +
        "...). Nothing happens until the user approves it.",
      parameters: {
        type: "object",
        properties: {
          actionType: { type: "string", description: "e.g. send_email, create_event, create_task" },
          summary: { type: "string", description: "One line the user reads in the queue" },
          payload: { type: "object", description: "Action details" },
        },
        required: ["actionType", "summary"],
      },
    },
    async run(args) {
      if (typeof args.actionType !== "string" || typeof args.summary !== "string") {
        return { error: "actionType and summary must be strings" };
      }
      return {
        proposal: {
          actionType: args.actionType,
          summary: args.summary,
          payload: args.payload ?? {},
          status: "pending",
        },
      };
    },
  },
];
