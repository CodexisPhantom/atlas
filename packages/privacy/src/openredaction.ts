// Optional extra detector backed by OpenRedaction (@openredaction/core).
// We use it only to FIND values (type + offsets). Its own redaction output is never used:
// its markers ([EMAIL_9619]) are random per call, while the Vault keeps them stable per thread.
import type { Detector, EntityType, Span } from "./types";

/**
 * Allowlist: OpenRedaction pattern -> our entity type. Anything else is dropped.
 * Why not everything: its NAME pattern swallows greetings and words ("Bonjour Marie Dupont",
 * "Budget CHF"), several patterns are junk (XBOX_GAMERTAG matches "Call "), and its phone,
 * ZIP, DATE and number patterns would hit the dates, amounts and times the package protects
 * ("14h30", "CHF 1'250'000.50", TVA numbers). Our rules already cover phones, IBAN, cards,
 * AVS/NIR and IPv4 better, so only what the rules miss is kept: tokens and keys, crypto
 * wallets, IPv6 and MAC addresses, license plates, and dates of birth (context-gated).
 */
export const OPENREDACTION_TYPES: Record<string, EntityType> = {
  ...Object.fromEntries(
    [
      "OPENAI_API_KEY", "AWS_ACCESS_KEY", "AWS_SECRET_KEY", "GOOGLE_API_KEY", "STRIPE_API_KEY",
      "GITHUB_TOKEN", "SLACK_TOKEN", "JWT_TOKEN", "BEARER_TOKEN", "NPM_TOKEN", "PYPI_TOKEN",
      "SENDGRID_API_KEY", "TWILIO_API_KEY", "MAILGUN_API_KEY", "FIREBASE_API_KEY", "HEROKU_API_KEY",
      "PRIVATE_KEY", "SSH_PRIVATE_KEY", "OAUTH_CLIENT_SECRET", "OAUTH_TOKEN", "AZURE_STORAGE_KEY",
      "BITCOIN_ADDRESS", "ETHEREUM_ADDRESS",
    ].map((t) => [t, "SECRET" as const]),
  ),
  IPV6: "IP",
  MAC_ADDRESS: "IP",
  FRENCH_LICENSE_PLATE: "NUMBER",
  UK_LICENSE_PLATE: "NUMBER",
  GERMAN_LICENSE_PLATE: "NUMBER",
  DATE_OF_BIRTH: "BIRTHDATE",
};

export interface OpenRedactionDetectorOptions {
  /** Drop detections below this confidence (0-1). Default 0.5, the library's own default. */
  minConfidence?: number;
}

/** Spans for `pseudonymize(..., { extraDetectors: [openRedactionDetector()] })`. The library loads on first use. */
export function openRedactionDetector(options: OpenRedactionDetectorOptions = {}): Detector {
  const min = options.minConfidence ?? 0.5;
  let engine: Promise<{ detect(text: string): Promise<{ detections: Detection[] }> }> | undefined;
  type Detection = { type: string; value: string; position: [number, number]; confidence?: number };

  return async (text) => {
    engine ??= import("@openredaction/core").then(
      ({ OpenRedaction }) =>
        new OpenRedaction({
          patterns: Object.keys(OPENREDACTION_TYPES),
          includeNames: false,
          includePhones: false,
          includeAddresses: false,
          includeEmails: false,
        }),
    );
    const { detections } = await (await engine).detect(text);
    const spans: Span[] = [];
    for (const d of detections) {
      const type = OPENREDACTION_TYPES[d.type];
      const [start, end] = d.position;
      if (!type || (d.confidence ?? 1) < min || text.slice(start, end) !== d.value) continue;
      spans.push({ start, end, type, value: d.value });
    }
    return spans;
  };
}
