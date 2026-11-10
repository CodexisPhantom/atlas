// Robust detection of numbers, whatever way a human typed them.
//
// Principle: we do not look for a FORMAT, we look for a RUN OF DIGITS, regardless of
// separators (spaces, dots, dashes, slashes, (0)...). We then classify it by its shape
// (prefix, length, checksum) and by its CONTEXT ("avs", "tel", "iban"... just before).
// Anything long and unclassified is still masked as <NUMBER_n>: since
// pseudonymization is reversible, masking too much costs almost nothing, masking too little leaks.
import type { EntityType, Span } from "./types";
import { ibanValid, luhn, nirValid } from "./validators";

export interface NumberOptions {
  /** Any run of at least N digits is masked, even if unrecognized (default 7). */
  minDigitsForNumber?: number;
}

// --- 1. Zones NOT to read as numbers (dates, times, amounts, %) ---------------

const isDate = (d: number, m: number, y?: number) =>
  d >= 1 && d <= 31 && m >= 1 && m <= 12 && (y === undefined || y < 100 || (y >= 1900 && y <= 2100));

function reservedZones(text: string): Array<[number, number]> {
  const zones: Array<[number, number]> = [];
  const add = (re: RegExp, ok: (m: RegExpMatchArray) => boolean = () => true) => {
    for (const m of text.matchAll(re)) if (ok(m)) zones.push([m.index!, m.index! + m[0].length]);
  };
  // 09.11.2026  9/11/26  09-11-2026
  add(/(?<![\d.\-/])(\d{1,2})[./\-](\d{1,2})[./\-](\d{2}|\d{4})(?![\d.\-/]*\d)/g, (m) => isDate(+m[1]!, +m[2]!, +m[3]!));
  // 2026-11-09
  add(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g, (m) => isDate(+m[3]!, +m[2]!, +m[1]!));
  // 14:30  14h30  14h
  add(/(?<!\d)([01]?\d|2[0-3])\s?[:h]\s?([0-5]\d)?(?![\d])/g, (m) => m[0].includes(":") || /h/.test(m[0]));
  // amounts: CHF 1'250.50 · 12 500 CHF · 30 € · 15%
  const CUR = String.raw`(?:CHF|EUR|USD|GBP|Fr\.|frs?\.?|francs?|euros?|€|\$|£|%)`;
  add(new RegExp(String.raw`${CUR}\s?\d{1,3}(?:['’ .,]?\d{3})*(?:[.,]\d{1,2}|\.[-–])?`, "gi"));
  add(new RegExp(String.raw`(?<![\d'’])\d{1,3}(?:['’ ]?\d{3})*(?:[.,]\d{1,2})?\s?${CUR}(?![\p{L}])`, "giu"));
  return zones;
}

// --- 2. Context keywords ------------------------------------------------------

const CONTEXT: Array<[EntityType, RegExp]> = [
  ["AVS", /(?:avs|ahv|n°\s*avs|numéro\s+avs|no\s+avs|sécu(?:rité\s+sociale)?|secu|nir|insee|ssn|social\s+security|sozialversicherung)/i],
  ["CARD", /(?:carte(?:\s+(?:bancaire|de\s+crédit|de\s+credit|visa|mastercard))?|cb|card|credit\s+card|karte|kreditkarte|visa|mastercard|amex|cvv|cvc|cryptogramme|crypto)/i],
  ["IBAN", /(?:iban|rib|compte(?:\s+bancaire)?|account(?:\s+number)?|konto(?:nummer)?|n°\s*de\s+compte|postfinance|ccp)/i],
  ["PHONE", /(?:t[ée]l(?:[ée]phone)?\.?|phone|natel|mobile|portable|port\.|handy|whatsapp|fixe|fax|appel(?:le)?[sz]?(?:-moi)?\s+au|joignable\s+au)/i],
  ["NUMBER", /(?:num[ée]ro|nummer|number|n°|no\.|nr\.)/i],
];
// keyword, then up to ~25 link characters (":", "c'est le", "est", "=" ...)
const contextBefore = (text: string, start: number): EntityType | null => {
  const window = text.slice(Math.max(0, start - 40), start);
  for (const [type, kw] of CONTEXT) {
    const re = new RegExp(String.raw`(?<![\p{L}])${kw.source}(?![\p{L}])[^\n\d]{0,25}$`, "iu");
    if (re.test(window)) return type;
  }
  return null;
};

// --- 3. Digit runs with any separators ----------------------------------------

// separator between two digits: 1 space, 1 punctuation mark (+ space), or "(0)"
const SEP = String.raw`(?:[ \t]?[.\-/·][ \t]?|[ \t]|[ \t]?\([ \t]?0?[ \t]?\)[ \t]?)`;
const RUN = new RegExp(String.raw`(?<![\p{L}\d])\+?[ \t]?\d(?:${SEP}?\d)*`, "gu");

function classify(digits: string, plus: boolean): EntityType | null {
  const n = digits.length;
  if (n === 13 && digits.startsWith("756")) return "AVS"; // even if the checksum is wrong (typo)
  // international phone first: +41..., 0041..., 00410... (a leading 00 is never a card)
  const intl = plus ? digits : digits.startsWith("00") ? digits.slice(2) : null;
  if (intl && intl.length >= 8 && intl.length <= 15) return "PHONE";
  if (n === 15 && /^[12]/.test(digits) && nirValid(digits)) return "NIR";
  if (n >= 13 && n <= 19 && luhn(digits)) return "CARD";
  if (n === 10 && digits.startsWith("0")) return "PHONE"; // 076..., 06...
  if ((n === 11 || n === 12) && /^(41|33|49|43|39|32|352|423)/.test(digits)) return "PHONE"; // 4176... without +
  if (n === 9 && /^[1-9]/.test(digits)) return "PHONE"; // 761234567 (missing zero)
  if (n >= 13 && n <= 19) return "CARD"; // card with a typo: still masked
  return null;
}

export function detectNumbers(text: string, opts: NumberOptions = {}): Span[] {
  const minDigits = opts.minDigitsForNumber ?? 7;
  const zones = reservedZones(text);
  const inZone = (s: number, e: number) => zones.some(([a, b]) => s >= a && e <= b);

  // Reserved zones are replaced by "§" (same length, so same positions).
  let masked = text;
  for (const [a, b] of zones) masked = masked.slice(0, a) + "§".repeat(b - a) + masked.slice(b);

  const spans: Span[] = [];
  for (const m of masked.matchAll(RUN)) {
    let start = m.index!;
    let raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    start += lead;
    raw = raw.trim();
    const end = start + raw.length;
    if (inZone(start, end)) continue;

    const digits = raw.replace(/\D/g, "");
    const plus = raw.startsWith("+");
    const ctx = contextBefore(text, start);

    let type = classify(digits, plus);
    if (ctx && digits.length >= 3) type = ctx === "IBAN" && !type ? "IBAN" : ctx; // context wins
    if (!type && digits.length >= minDigits) type = "NUMBER";
    if (!type) continue;
    // without context, AVS/PHONE/... still need a minimum length
    if (!ctx && digits.length < 6) continue;

    spans.push({ start, end, type, value: text.slice(start, end) });
  }
  return spans;
}

// --- 4. IBAN typed any way ----------------------------------------------------

const IBAN_LENGTH: Record<string, number> = {
  CH: 21, LI: 21, FR: 27, MC: 27, DE: 22, AT: 20, IT: 27, SM: 27, ES: 24, PT: 25, BE: 16, LU: 20,
  NL: 18, GB: 22, IE: 22, DK: 18, SE: 24, NO: 15, FI: 18, PL: 28, CZ: 24, SK: 24, HU: 28, GR: 27,
  HR: 21, SI: 19, RO: 24, BG: 22, EE: 20, LV: 21, LT: 20, MT: 31, CY: 28, IS: 26, TR: 26,
};

// Country letters + check digits, then alphanumeric characters separated in any way.
const IBAN_LOOSE = /(?<![\p{L}\d])([A-Za-z]{2})[ \t.\-]?(\d[ \t.\-]?\d)((?:[ \t.\-]?[A-Za-z0-9]){8,32})/gu;

export function detectIbans(text: string): Span[] {
  const spans: Span[] = [];
  for (const m of text.matchAll(IBAN_LOOSE)) {
    const cc = m[1]!.toUpperCase();
    const len = IBAN_LENGTH[cc];
    if (!len) continue;
    // advance in the original text until exactly `len` alphanumeric characters
    const start = m.index!;
    let count = 0;
    let end = start;
    while (end < text.length && count < len) {
      const ch = text[end]!;
      if (/[A-Za-z0-9]/.test(ch)) count++;
      else if (!/[ \t.\-]/.test(ch)) break;
      end++;
    }
    if (count < len) continue;
    const value = text.slice(start, end);
    const compact = value.replace(/[^A-Za-z0-9]/g, "");
    const ctx = contextBefore(text, start) === "IBAN";
    // the IBAN must be mostly digits after the country code (avoids "Le 12 rue...")
    const digitRatio = compact.slice(4).replace(/\D/g, "").length / (len - 4);
    if (ibanValid(compact) || ((ctx || cc === m[1]) && digitRatio > 0.7)) {
      spans.push({ start, end, type: "IBAN", value });
    }
  }
  return spans;
}
