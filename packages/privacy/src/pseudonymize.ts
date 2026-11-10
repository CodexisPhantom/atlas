import { cleanBody, htmlToText } from "./clean";
import { detectByRules, detectProtectedUrls } from "./detectors";
import { discoverNames, PersonRegistry, personFromAddress } from "./names";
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

export async function pseudonymize(
  input: EmailInput,
  vault: Vault,
  options: PseudonymizeOptions = {},
): Promise<PseudonymizeResult> {
  const enabled = { ...DEFAULT_ENTITIES, ...options.entities };

  let text = input.isHtml ? htmlToText(input.body) : input.body;
  let removedQuote = false;
  if (options.clean !== false) ({ text, removedQuote } = cleanBody(text));

  // Persons: headers first (certain), then heuristics.
  const registry = new PersonRegistry();
  for (const a of [input.from, ...(input.to ?? []), ...(input.cc ?? []), ...(input.replyTo ?? [])]) {
    if (a) registry.add(personFromAddress(a));
  }
  for (const p of discoverNames(text)) registry.add(p);
  // "marie.dupont@x.ch" in the body → we know Marie Dupont
  for (const m of text.matchAll(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)) {
    registry.add(personFromAddress({ email: m[0] }));
  }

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
    const mask = enabled[s.type] && !s.keep;
    if (mask) {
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
  const name = p && enabled.PERSON ? vault.placeholderFor("PERSON", p.full, { key: p.key, part: "FULL" }) : a.name;
  const email = enabled.EMAIL ? vault.placeholderFor("EMAIL", a.email) : a.email;
  return name ? `${name} <${email}>` : email;
}
