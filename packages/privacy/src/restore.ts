// Final step: put the real values back into the LLM answer, locally.
import { ENTITY_TYPES } from "./types";
import type { Vault } from "./vault";

const TOKEN = String.raw`(?:${ENTITY_TYPES.join("|")})_\d+(?:_(?:FIRSTNAME|LASTNAME))?`;
// Tolerates small model distortions: [PERSON_1], {PERSON_1}, < PERSON_1 >, <person_1>, \<PERSON_1\>, &lt;PERSON_1&gt;.
export const PLACEHOLDER = new RegExp(String.raw`(?:\\?[<\[{]|&lt;)\s*(${TOKEN})\s*(?:\\?[>\]}]|&gt;)`, "gi");
// A placeholder that lost its brackets ("PHONE_1") cannot be restored safely.
const BARE = new RegExp(String.raw`(?<![A-Za-z0-9_])${TOKEN}(?![A-Za-z0-9_])`, "g");

export interface RestoreResult {
  text: string;
  /** Placeholders invented by the model: the draft must NOT be proposed as is. */
  unknown: string[];
  ok: boolean;
}

export function restore(text: string, vault: Vault): RestoreResult {
  const unknown = new Set<string>();
  const out = text.replace(PLACEHOLDER, (match, inner: string) => {
    const name = inner.toUpperCase();
    // A person known by a single name has no parts: <PERSON_1_FIRSTNAME> is that name.
    const original = vault.lookup(`<${name}>`) ?? vault.lookup(`<${name.replace(/_(?:FIRSTNAME|LASTNAME)$/, "")}>`);
    if (original === undefined) {
      unknown.add(match);
      return match;
    }
    return original;
  });
  for (const m of text.replace(PLACEHOLDER, " ").matchAll(BARE)) unknown.add(m[0]);
  return { text: out, unknown: [...unknown], ok: unknown.size === 0 };
}
