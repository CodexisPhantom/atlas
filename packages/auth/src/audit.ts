import { defineAuditCatalog, type AuditInput } from "evlog";

/**
 * The `atlas` audit vocabulary. Wire actions are `atlas.<KEY>`. Each entry is queried and
 * alerted on by name, so add new actions here rather than inline.
 */
export const atlasAudit = defineAuditCatalog("atlas", {
  PROPOSAL_CREATED: { target: "proposal", description: "A tool or the user produced a proposal" },
  PROPOSAL_APPROVED: { target: "proposal", description: "The user approved a proposal" },
  PROPOSAL_REJECTED: { target: "proposal", description: "The user rejected a proposal" },
  PROPOSAL_EDITED: { target: "proposal", description: "The user or the AI edited a proposal" },
  PROPOSAL_EXECUTED: { target: "proposal", description: "An approved proposal was executed" },
  PROPOSAL_FAILED: { target: "proposal", description: "Execution of a proposal failed" },
  AUTH_DENIED: {
    target: "resource",
    description: "An unauthenticated request, a foreign resource, or a blocked sign-up",
  },
});

declare module "evlog" {
  interface RegisteredAuditCatalogs {
    atlas: typeof atlasAudit;
  }
}

export type AuditActor = AuditInput["actor"];
