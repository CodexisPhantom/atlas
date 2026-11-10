import { createEmbedder, createProvider, type AIProvider, type Embedder } from "@atlas/ai";
import { createAuth } from "@atlas/auth";
import { createDb } from "@atlas/db";

import { ENV, desktopOrigins } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db, desktopOrigins);

/** Chat answers with a readable error instead of failing at boot when AI is unconfigured. */
export const ai: AIProvider | null = (() => {
  try {
    return createProvider(ENV);
  } catch {
    return null;
  }
})();

/** Null when EMBEDDING_MODEL is unset: search then uses full text only. */
export const embedder: Embedder | null = createEmbedder(ENV);
