import type { ToolCall, ToolDefinition } from "@atlas/ai";
import type { Database } from "@atlas/db";
import type { z } from "zod";

import type { Proposal } from "../approvals/service";
import type { CapabilityRegistry } from "./registry";

export type Tool = {
  definition: ToolDefinition;
  /** Must not send anything. Outgoing actions only go through the approval queue. */
  run(args: Record<string, unknown>, call: ToolCall): Promise<unknown>;
  /** Restores masked values in the assistant answer, keeping tool results masked for the model. */
  restoreText?(text: string): string;
};

export type ToolContext = {
  db: Database;
  userId: string;
  sessionId: string;
  /** IANA time zone of the user's client. Tools default to UTC when absent. */
  timeZone?: string;
};

/** Tool context with the registry that owns the capability, so tools can create proposals. */
export type CapabilityContext = ToolContext & { registry: CapabilityRegistry };

/** One approval-queue action type: its payload shape, queue preview and executor. */
export type ProposalType = {
  actionType: string;
  schema: z.ZodType<Record<string, unknown>>;
  preview(payload: Record<string, unknown>): string;
  execute(payload: Record<string, unknown>, proposal: Proposal): Promise<unknown>;
  /** Checks and normalizes a payload before chat creates or edits a proposal. */
  prepare?(
    payload: Record<string, unknown>,
    context: { db: Database; userId: string; timeZone?: string },
  ): Promise<{ payload: Record<string, unknown> } | { error: string }>;
  /** Safe representation of a proposal for chat tools. Defaults to the full row. */
  modelView?(proposal: Proposal): unknown | Promise<unknown>;
  /**
   * Projects the execution result to the fields safe for the PROPOSAL_EXECUTED audit event.
   * Return undefined to audit no result. Without this hook nothing from the result is audited.
   */
  auditResult?(result: unknown): unknown;
};

/**
 * A capability declares its chat tools and proposal types in one module.
 * Tools that change something may only create a proposal; execute runs after approval.
 */
export type Capability = {
  name: string;
  proposalTypes?: readonly ProposalType[];
  tools?: (context: CapabilityContext) => readonly Tool[];
};
