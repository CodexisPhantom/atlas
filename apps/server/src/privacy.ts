import { parseEntityOverrides, type MailPrivacyConfig } from "@atlas/api/mail/privacy-config";

import { ENV } from "./env.server";

/** Throws at boot on a malformed PRIVACY_ENTITIES. */
export const mailPrivacy: MailPrivacyConfig = {
  content: ENV.MAIL_AI_CONTENT,
  openRedaction: ENV.PRIVACY_OPENREDACTION,
  nullPii: { enabled: ENV.PRIVACY_NULLPII, modelDir: ENV.PRIVACY_NULLPII_MODEL_DIR, minScore: ENV.PRIVACY_NULLPII_MIN_SCORE },
  entities: parseEntityOverrides(ENV.PRIVACY_ENTITIES),
  bodyChars: ENV.PRIVACY_BODY_CHARS,
};
