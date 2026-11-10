import type { AIProvider } from "@atlas/ai";
import type { Session } from "@atlas/auth";
import type { Database } from "@atlas/db";

import type { MailPrivacyConfig } from "./mail/privacy-config";

export type Context = {
  session: Session | null;
  db: Database;
  /** Null when AI_MODEL or AI_API_KEY is not set. */
  ai: AIProvider | null;
  /** AES-256-GCM key for credential columns. */
  encryptionKey: Uint8Array;
  /** What triage may send to the AI model. */
  mailPrivacy: MailPrivacyConfig;
  /** Request origin, recorded on denials. */
  client: { ip?: string; userAgent?: string };
};
