import type { Executor, Proposal } from "../approvals/service";
import type { Capability, ProposalType, Tool, ToolContext } from "./types";

/** One registry per request: every capability registers its tools and proposal types here. */
export class CapabilityRegistry {
  readonly #capabilities: Capability[] = [];
  readonly #proposalTypes = new Map<string, ProposalType>();

  constructor(capabilities: readonly Capability[] = []) {
    for (const capability of capabilities) this.register(capability);
  }

  register(capability: Capability): this {
    if (this.#capabilities.some((existing) => existing.name === capability.name)) {
      throw new Error(`Capability "${capability.name}" is already registered`);
    }
    for (const definition of capability.proposalTypes ?? []) {
      if (this.#proposalTypes.has(definition.actionType)) {
        throw new Error(`Proposal type "${definition.actionType}" is already registered`);
      }
    }
    this.#capabilities.push(capability);
    for (const definition of capability.proposalTypes ?? []) {
      this.#proposalTypes.set(definition.actionType, definition);
    }
    return this;
  }

  proposalType(actionType: string): ProposalType | undefined {
    return this.#proposalTypes.get(actionType);
  }

  proposalTypes(): ProposalType[] {
    return [...this.#proposalTypes.values()];
  }

  preview(actionType: string, payload: Record<string, unknown>): string | null {
    const definition = this.#proposalTypes.get(actionType);
    if (!definition) return null;
    return definition.preview(payload);
  }

  modelView(proposal: Proposal): unknown | Promise<unknown> | undefined {
    return this.#proposalTypes.get(proposal.actionType)?.modelView?.(proposal);
  }

  tools(context: ToolContext): Tool[] {
    return this.#capabilities.flatMap(
      (capability) => capability.tools?.({ ...context, registry: this }) ?? [],
    );
  }

  executors(): Record<string, Executor> {
    const executors = Object.create(null) as Record<string, Executor>;
    for (const definition of this.#proposalTypes.values()) {
      const execute: Executor = (payload, proposal) => definition.execute(payload, proposal);
      if (definition.auditResult) {
        execute.auditResult = (result) => definition.auditResult!(result);
      }
      executors[definition.actionType] = execute;
    }
    return executors;
  }
}
