// Final step: put the real values back into the LLM answer, locally.
import type { Vault } from "./vault";

// Tolerates small model distortions: [PERSON_1], {PERSON_1}, < PERSON_1 >.
const PLACEHOLDER = /[<\[{]\s*([A-Z]+_\d+(?:_(?:FIRSTNAME|LASTNAME))?)\s*[>\]}]/g;

export interface RestoreResult {
  text: string;
  /** Placeholders invented by the model: the draft must NOT be proposed as is. */
  unknown: string[];
  ok: boolean;
}

export function restore(text: string, vault: Vault): RestoreResult {
  const unknown = new Set<string>();
  const out = text.replace(PLACEHOLDER, (match, inner: string) => {
    const original = vault.lookup(`<${inner}>`);
    if (original === undefined) {
      unknown.add(match);
      return match;
    }
    return original;
  });
  return { text: out, unknown: [...unknown], ok: unknown.size === 0 };
}
