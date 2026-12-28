import type { ToolCall, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { proposalStatuses } from "@atlas/db/schema/proposals";

import {
  createProposal,
  decide,
  getProposal,
  listProposals,
  type Proposal,
} from "../approvals/service";
import { prepareEmail } from "../mail/send";

export type Tool = {
  definition: ToolDefinition;
  /** Must not send anything. Outgoing actions only go through the approval queue. */
  run(args: Record<string, unknown>, call: ToolCall): Promise<unknown>;
};

export type ChatToolContext = { db: Database; userId: string; sessionId: string };

/** What the model sees of a proposal. */
function view(proposal: Proposal) {
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  return { id, actionType, summary, payload, status, actor, result, error, createdAt };
}

const asString = (value: unknown) => (typeof value === "string" ? value : undefined);
const asObject = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const PAYLOAD_HELP =
  "For send_email: { from?: the user's sending address, to: string[], cc?: string[], " +
  "subject: string, text: string (plain-text body) }.";

/**
 * Chat tools over the approval queue. The model can create, list, read and edit proposals.
 * Approving and rejecting stay with the user, so nothing runs without a human decision.
 */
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
            payload: { type: "object", description: `Action details. ${PAYLOAD_HELP}` },
          },
          required: ["actionType", "summary"],
        },
      },
      async run(args, call) {
        const actionType = asString(args.actionType);
        const summary = asString(args.summary);
        if (!actionType || !summary) return { error: "actionType and summary must be strings" };
        let payload = asObject(args.payload) ?? {};
        if (actionType === "send_email") {
          const email = await prepareEmail(db, userId, payload);
          if ("error" in email) return email;
          payload = email.payload;
        }
        const proposal = await createProposal(db, {
          userId,
          actor: "chat",
          actionType,
          summary,
          payload,
          // A replayed tool call maps to the same proposal.
          idempotencyKey: `chat:${sessionId}:${call.id}`,
        });
        return view(proposal);
      },
    },
    {
      definition: {
        name: "list_proposals",
        description:
          "List proposals in the approval queue, newest first. Use it to see what is waiting, " +
          "what the user approved or rejected, and what executed or failed.",
        parameters: {
          type: "object",
          properties: {
            status: { type: "string", enum: [...proposalStatuses] },
          },
        },
      },
      async run(args) {
        const status = proposalStatuses.find((candidate) => candidate === args.status);
        const rows = await listProposals(db, userId, status);
        return { proposals: rows.slice(0, 50).map(view) };
      },
    },
    {
      definition: {
        name: "get_proposal",
        description: "Read one proposal by id, including its payload, status, result and error.",
        parameters: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      async run(args) {
        const id = asString(args.id);
        if (!id) return { error: "id must be a string" };
        return view(await getProposal(db, id, userId, "chat"));
      },
    },
    {
      definition: {
        name: "edit_proposal",
        description:
          "Change the summary or payload of a pending or edited proposal. The user still has " +
          "to approve it. Approved, rejected, executed and failed proposals cannot be edited.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            summary: { type: "string" },
            payload: {
              type: "object",
              description: `Replaces the whole payload. ${PAYLOAD_HELP}`,
            },
          },
          required: ["id"],
        },
      },
      async run(args) {
        const id = asString(args.id);
        if (!id) return { error: "id must be a string" };
        const summary = asString(args.summary);
        let payload = asObject(args.payload);
        if (!summary && !payload) return { error: "give a new summary or payload" };
        if (payload && (await getProposal(db, id, userId, "chat")).actionType === "send_email") {
          const email = await prepareEmail(db, userId, payload);
          if ("error" in email) return email;
          payload = email.payload;
        }
        return view(await decide(db, id, userId, { event: "edit", summary, payload }, "chat"));
      },
    },
  ];
}
