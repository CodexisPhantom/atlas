import { proposalStatuses } from "@atlas/db/schema/proposals";
import { Vault } from "@atlas/privacy";
import { z } from "zod";

import type { CapabilityRegistry } from "../capabilities/registry";
import type { Tool, ToolContext } from "../capabilities/types";
import {
  createProposal,
  decide,
  getProposal,
  listProposals,
  type Proposal,
  UnknownProposalTypeError,
} from "../approvals/service";
import { contactMasker } from "../contacts/capability";
import { prepareEmail } from "../mail/proposal";
import { hasUnresolvedPlaceholder } from "../mail/instructions";
import { HEADERS_ONLY, type MailPrivacyConfig } from "../mail/privacy-config";

export type { Tool } from "../capabilities/types";

export type ChatToolContext = ToolContext & {
  registry: CapabilityRegistry;
  mailPrivacy?: MailPrivacyConfig;
  vault?: Vault;
};

/** What the model sees of a proposal. */
async function view(registry: CapabilityRegistry, proposal: Proposal) {
  const custom = await registry.modelView(proposal);
  if (custom !== undefined) return custom;
  const { id, actionType, summary, payload, status, actor, result, error, createdAt } = proposal;
  return {
    id,
    actionType,
    summary,
    payload,
    status,
    actor,
    result,
    error,
    createdAt,
  };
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
 * Chat tools over the approval queue plus the tools each registered capability declares.
 * The model can create, list, read and edit proposals. Approving and rejecting stay with
 * the user, so nothing runs without a human decision.
 */
export function createChatTools({
  db,
  userId,
  sessionId,
  registry,
  timeZone,
  mailPrivacy,
  vault,
}: ChatToolContext): Tool[] {
  const masker = contactMasker({
    privacy: mailPrivacy ?? HEADERS_ONLY,
    vault: vault ?? new Vault(),
  });
  const actionTypes = registry.proposalTypes().map((definition) => definition.actionType);
  const actionSchemas = registry.proposalTypes().map((definition) => {
    const schema = z.toJSONSchema(definition.schema);
    return `${definition.actionType}: ${JSON.stringify(schema)}`;
  });
  async function preparePayload(
    actionType: string,
    payload: Record<string, unknown>,
  ): Promise<{ payload: Record<string, unknown> } | { error: string }> {
    const definition = registry.proposalType(actionType);
    if (!definition?.prepare) return { payload };
    return definition.prepare(payload, { db, userId, timeZone });
  }
  const core: Tool[] = [
    {
      definition: {
        name: "create_proposal",
        description:
          "Propose an action for the user to approve. Nothing happens until the user approves " +
          `it in the queue. Registered action types: ${actionTypes.join(", ") || "none"}.` +
          (actionSchemas.length ? ` Payload schemas: ${actionSchemas.join("; ")}.` : ""),
        parameters: {
          type: "object",
          properties: {
            actionType: {
              type: "string",
              description: "One of the registered action types",
              ...(actionTypes.length ? { enum: actionTypes } : {}),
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
          if (hasUnresolvedPlaceholder(summary)) {
            return { error: "The summary contains an unresolved placeholder." };
          }
          const email = await prepareEmail(db, userId, payload, masker);
          if ("error" in email) return email;
          payload = email.payload;
        } else {
          const prepared = await preparePayload(actionType, payload);
          if ("error" in prepared) return prepared;
          payload = prepared.payload;
        }
        try {
          const proposal = await createProposal(
            db,
            {
              userId,
              actor: "chat",
              actionType,
              summary,
              payload,
              // A replayed tool call maps to the same proposal.
              idempotencyKey: `chat:${sessionId}:${call.id}`,
            },
            registry,
          );
          return await view(registry, proposal);
        } catch (error) {
          if (error instanceof UnknownProposalTypeError) return { error: error.message };
          throw error;
        }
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
        return {
          proposals: await Promise.all(
            rows.slice(0, 50).map((proposal) => view(registry, proposal)),
          ),
        };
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
        return await view(registry, await getProposal(db, id, userId, "chat"));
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
        const existing = await getProposal(db, id, userId, "chat");
        if (existing.actionType === "send_email") {
          if (summary && hasUnresolvedPlaceholder(summary)) {
            return { error: "The summary contains an unresolved placeholder." };
          }
          if (payload) {
            const email = await prepareEmail(db, userId, payload, masker);
            if ("error" in email) return email;
            payload = email.payload;
          }
        } else if (payload) {
          const prepared = await preparePayload(existing.actionType, payload);
          if ("error" in prepared) return prepared;
          payload = prepared.payload;
        }
        return await view(
          registry,
          await decide(db, id, userId, { event: "edit", summary, payload }, "chat"),
        );
      },
    },
  ];
  const tools = [...core, ...registry.tools({ db, userId, sessionId, timeZone })];
  const names = new Set<string>();
  for (const tool of tools) {
    const { name } = tool.definition;
    if (names.has(name)) throw new Error(`Tool "${name}" is already registered`);
    names.add(name);
  }
  return tools;
}
