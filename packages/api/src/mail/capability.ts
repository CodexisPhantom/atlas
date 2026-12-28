import type { AIProvider, Embedder } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { Vault } from "@atlas/privacy";

import type { Capability } from "../capabilities/types";
import { HEADERS_ONLY, type MailPrivacyConfig } from "./privacy-config";
import { sendEmailType, type MailCapabilityOptions as ProposalOptions } from "./proposal";
import { createMailTools, proposalModelView } from "./tools";

export { prepareEmail, sendEmailSchema } from "./proposal";

export type MailCapabilityOptions = ProposalOptions & {
  db: Database;
  encryptionKey: Uint8Array;
  ai?: AIProvider | null;
  embedder?: Embedder | null;
  mailPrivacy?: MailPrivacyConfig;
  vault?: Vault;
};

export function createMailCapability(options: MailCapabilityOptions): Capability {
  const vault = options.vault ?? new Vault();
  const privacy = options.mailPrivacy ?? HEADERS_ONLY;
  const ctx = { privacy, vault, db: options.db };
  const email = sendEmailType(options);
  return {
    name: "mail",
    proposalTypes: [
      {
        ...email,
        modelView: (proposal) => proposalModelView(proposal, ctx),
      },
    ],
    tools: ({ db, userId, sessionId }) =>
      createMailTools({
        db,
        userId,
        sessionId,
        encryptionKey: options.encryptionKey,
        ai: options.ai ?? null,
        embedder: options.embedder ?? null,
        privacy,
        vault,
      }),
  };
}
