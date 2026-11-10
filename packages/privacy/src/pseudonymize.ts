import { cleanBody, htmlToText, normalizeSpaces } from "./clean";
import { detectByRules, detectProtectedUrls, EMAIL } from "./detectors";
import { discoverNames, PersonRegistry, personFromAddress } from "./names";
import { PLACEHOLDER } from "./restore";
import type { Address, Detector, EntityType, Span } from "./types";
import { Vault } from "./vault";

/** Masked by default. EMAIL disabled: addresses stay visible to the AI. */
export const DEFAULT_ENTITIES: Record<EntityType, boolean> = {
  PERSON: true,
  EMAIL: false,
  PHONE: true,
  IBAN: true,
  CARD: true,
  AVS: true,
  NIR: true,
  SECRET: true,
  URL: true,
  IP: true,
  ADDRESS: true,
  BIRTHDATE: true,
  NUMBER: true,
};

// On overlap, the higher-priority type wins, then the longer one.
const PRIORITY: EntityType[] = [
  "SECRET", "IBAN", "CARD", "AVS", "NIR", "EMAIL", "URL", "PHONE", "ADDRESS", "BIRTHDATE", "NUMBER", "PERSON", "IP",
];

export interface EmailInput {
  body: string;
  isHtml?: boolean;
  from?: Address;
  to?: Address[];
  cc?: Address[];
  replyTo?: Address[];
}

export interface PseudonymizeOptions {
  entities?: Partial<Record<EntityType, boolean>>;
  /** Remove quotes / signatures (default: true). */
  clean?: boolean;
  maskAllUrls?: boolean;
  /** Any unidentified run of at least N digits is masked as <NUMBER_n> (default 7). */
  minDigitsForNumber?: number;
  /** Extra detectors (e.g. GLiNER2-PII via a small HTTP service if the machine allows it). */
  extraDetectors?: Detector[];
}

export interface PseudonymizeResult {
  /** Text to send to the LLM. */
  text: string;
  removedQuote: boolean;
  /** What was masked (types + placeholders, without values: safe to log). */
  masked: Array<{ type: EntityType; placeholder: string }>;
}

function resolveOverlaps(spans: Span[]): Span[] {
  const rank = (t: EntityType) => PRIORITY.indexOf(t);
  const sorted = [...spans].sort(
    (a, b) =>
      rank(a.type) - rank(b.type) ||
      b.end - b.start - (a.end - a.start) ||
      Number(!!a.keep) - Number(!!b.keep) ||
      a.start - b.start,
  );
  const kept: Span[] = [];
  for (const s of sorted) {
    if (!kept.some((k) => s.start < k.end && k.start < s.end)) kept.push(s);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/** Longer bodies are cut before any work: detection is synchronous and the text is untrusted. */
const MAX_CHARS = 200_000;

type Enabled = Record<EntityType, boolean>;

/**
 * An e-mail address as the LLM sees it. With EMAIL off, "marie.dupont@x.ch" would still give
 * the masked name away: the local part is masked and the domain stays.
 */
function maskEmail(email: string, vault: Vault, enabled: Enabled): { placeholder: string; text: string } | null {
  if (enabled.EMAIL) {
    const placeholder = vault.placeholderFor("EMAIL", email);
    return { placeholder, text: placeholder };
  }
  if (!enabled.PERSON || !personFromAddress({ email })) return null;
  const at = email.lastIndexOf("@");
  const placeholder = vault.placeholderFor("EMAIL", email.slice(0, at));
  return { placeholder, text: placeholder + email.slice(at) };
}

export async function pseudonymize(
  input: EmailInput,
  vault: Vault,
  options: PseudonymizeOptions = {},
): Promise<PseudonymizeResult> {
  const enabled = { ...DEFAULT_ENTITIES, ...options.entities };

  const body = input.body.slice(0, MAX_CHARS);
  // A placeholder typed by the sender would be restored to a real value of the thread: neutralize it.
  let text = normalizeSpaces(input.isHtml ? htmlToText(body) : body).replace(PLACEHOLDER, "[placeholder removed]");
  let removedQuote = false;
  if (options.clean !== false) ({ text, removedQuote } = cleanBody(text));

  // Persons: headers first (certain), then the persons already known in the thread, then heuristics.
  const registry = new PersonRegistry();
  for (const a of [input.from, ...(input.to ?? []), ...(input.cc ?? []), ...(input.replyTo ?? [])]) {
    const p = a ? personFromAddress(a) : null;
    registry.add(p);
    // remembered for the next mails of the thread, even when this body does not name the person
    if (p && enabled.PERSON) vault.registerPerson(p);
  }
  for (const p of vault.persons()) registry.add(p);
  for (const p of discoverNames(text)) registry.add(p);
  // "marie.dupont@x.ch" in the body → we know Marie Dupont
  for (const m of text.matchAll(EMAIL)) registry.add(personFromAddress({ email: m[0] }));

  const extra = await Promise.all((options.extraDetectors ?? []).map((d) => d(text)));
  const spans = resolveOverlaps([
    ...detectByRules(text, { maskAllUrls: options.maskAllUrls, minDigitsForNumber: options.minDigitsForNumber }),
    ...detectProtectedUrls(text), // normal URLs: reserved, not masked
    ...registry.findSpans(text),
    ...extra.flat(),
  ]);

  const masked: PseudonymizeResult["masked"] = [];
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    out += text.slice(cursor, s.start);
    const email = s.type === "EMAIL" && !s.keep ? maskEmail(s.value, vault, enabled) : null;
    if (email) {
      out += email.text;
      masked.push({ type: s.type, placeholder: email.placeholder });
    } else if (enabled[s.type] && !s.keep && s.type !== "EMAIL") {
      const known = s.person && registry.persons.get(s.person.key);
      if (known) vault.registerPerson(known);
      const ph = vault.placeholderFor(s.type, s.value, s.person);
      out += ph;
      masked.push({ type: s.type, placeholder: ph });
    } else {
      out += s.value;
    }
    cursor = s.end;
  }
  out += text.slice(cursor);

  return { text: out, removedQuote, masked };
}

/** Pseudonymizes a header ("Marie Dupont <marie@x.ch>" → "<PERSON_1> <marie@x.ch>"). */
export function pseudonymizeAddress(a: Address, vault: Vault, options: PseudonymizeOptions = {}): string {
  const enabled = { ...DEFAULT_ENTITIES, ...options.entities };
  const p = personFromAddress(a);
  const name = p && enabled.PERSON ? vault.registerPerson(p) : a.name;
  const email = maskEmail(a.email, vault, enabled)?.text ?? a.email;
  return name ? `${name} <${email}>` : email;
}
