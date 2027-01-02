export type ToolCallResult = { name: string; result: unknown };

export type ProposalCard = { id: string; actionType: string; summary: string; status: string };

function proposalOf({ name, result }: ToolCallResult): ProposalCard | null {
  // Reading a proposal is not a change, so it gets no card.
  if (name === "get_proposal" || !result || typeof result !== "object") return null;
  const { id, actionType, summary, status } = result as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    typeof actionType !== "string" ||
    typeof summary !== "string" ||
    typeof status !== "string"
  ) {
    return null;
  }
  return { id, actionType, summary, status };
}

/**
 * The proposals a chat reply created or changed, one per id with its latest state. Matches on
 * the shape of the result, so a capability's new proposal tool needs no change here.
 */
export function proposalsOf(calls: readonly ToolCallResult[]): ProposalCard[] {
  const byId = new Map<string, ProposalCard>();
  for (const call of calls) {
    const card = proposalOf(call);
    if (card) byId.set(card.id, card);
  }
  return [...byId.values()];
}
