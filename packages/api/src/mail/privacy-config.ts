import { DEFAULT_ENTITIES, type EntityType, type NullPiiDetectorOptions } from "@atlas/privacy";

/** What triage may send to the model, and how mail text is masked first. Built once at boot. */
export type MailPrivacyConfig = {
  /** `headers`: sender, subject, date, labels. `pseudonymized`: also a masked body excerpt. */
  content: "headers" | "pseudonymized";
  /** Also run the OpenRedaction detector. Only used in `pseudonymized` mode. */
  openRedaction: boolean;
  /** Also run the nullpii detector (free-text names). Only used in `pseudonymized` mode. Needs the optional `nullpii` package. */
  nullPii: { enabled: boolean; modelDir?: string; minScore: number; load?: NullPiiDetectorOptions["load"] };
  /** Per-type masking overrides on top of the package defaults. */
  entities: Partial<Record<EntityType, boolean>>;
  /** Characters of masked body per message. 0: no body, -1: the whole body. */
  bodyChars: number;
};

/** Safest setting: the model sees headers only. */
export const HEADERS_ONLY: MailPrivacyConfig = {
  content: "headers",
  openRedaction: false,
  nullPii: { enabled: false, minScore: 0.5 },
  entities: {},
  bodyChars: 500,
};

const ON = new Set(["on", "true", "1"]);
const OFF = new Set(["off", "false", "0"]);

/** Parses `EMAIL=on,NUMBER=off`. Throws on an unknown type, a bad value or a missing `=`. */
export function parseEntityOverrides(value: string | undefined): Partial<Record<EntityType, boolean>> {
  const out: Partial<Record<EntityType, boolean>> = {};
  for (const part of (value ?? "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const [rawType, rawState, ...rest] = entry.split("=").map((s) => s.trim());
    const type = rawType?.toUpperCase();
    if (!type || !(type in DEFAULT_ENTITIES) || rest.length || rawState === undefined) {
      throw new Error(`PRIVACY_ENTITIES: invalid entry "${entry}". Use TYPE=on|off, TYPE one of ${Object.keys(DEFAULT_ENTITIES).join(", ")}`);
    }
    const state = rawState.toLowerCase();
    if (!ON.has(state) && !OFF.has(state)) {
      throw new Error(`PRIVACY_ENTITIES: invalid value in "${entry}". Use on or off`);
    }
    out[type as EntityType] = ON.has(state);
  }
  return out;
}
