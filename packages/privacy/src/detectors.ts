// Step 2: rule-based detection + validators. No model, a few ms per mail.
import type { EntityType, Span } from "./types";
import { ipv4Valid } from "./validators";
import { detectIbans, detectNumbers, type NumberOptions } from "./numbers";

interface ScanOpts {
  group?: number; // capture group to mask (regex with the "d" flag)
  validate?: (value: string, m: RegExpExecArray) => boolean;
  trimEnd?: RegExp; // trailing punctuation to remove
}

function scan(re: RegExp, text: string, type: EntityType, opts: ScanOpts = {}): Span[] {
  const out: Span[] = [];
  const g = opts.group ?? 0;
  for (const m of text.matchAll(re)) {
    let value = m[g];
    if (!value) continue;
    let start = g === 0 ? m.index! : m.indices![g]![0];
    if (opts.trimEnd) value = value.replace(opts.trimEnd, "");
    // remove leading/trailing spaces captured by the separators
    const lead = value.length - value.trimStart().length;
    start += lead;
    value = value.trim();
    if (!value || (opts.validate && !opts.validate(value, m))) continue;
    out.push({ start, end: start + value.length, type, value });
  }
  return out;
}

// --- Contact -----------------------------------------------------------------

// Bounded, with a lookbehind: linear time on a long unbroken run (inline base64).
export const EMAIL = /(?<![A-Za-z0-9._%+\-])[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,255}\.[A-Za-z]{2,}/g;

// Phones, AVS, NIR, cards, IBAN: see numbers.ts (tolerant of "human" formats).

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

// --- Secrets -----------------------------------------------------------------

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_\-]{20,}/g, // OpenAI / Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9\-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS
  /\bAIza[0-9A-Za-z_\-]{35}\b/g, // Google
  /\beyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g,
];
// Secret in capture group 1. No lookbehind: `(?<=Bearer\s+)` is quadratic on a long run of spaces.
const BEARER = /\b[Bb]earer\s+([A-Za-z0-9._~+\/\-]{16,}=*)/gd; // "Authorization: Bearer …"
const USERINFO = /\bhttps?:\/\/([^\/?#@\s]*:[^\/?#@\s]*)@/gid; // https://user:password@host

const SECRET_KW = String.raw`(mot de passe|mdp|password|passwort|kennwort|pwd|passcode|code(?:\s+(?:pin|secret|d['’]accès|de\s+(?:vérification|verification|confirmation|sécurité|securite|validation|connexion|activation)))?|pin|otp|token|jeton|clé\s+(?:api|d['’]accès|secrète)|api[\s_\-]?key|secret|identifiant|login|username|nom\s+d['’]utilisateur)`;
const SECRET_KV = new RegExp(
  String.raw`(?<![\p{L}])${SECRET_KW}\s*(?:c['’]est(?:\s+le)?|est(?:\s+le)?|is|ist|lautet|:|=|->|→)\s*[«"'“]?\s*([^\s"'»”,;]{3,128})`,
  "giud",
);
// Without a link word: "mdp Tr0ub4dor&3", "pin 4821". Accepted only if the value looks like a secret.
const SECRET_BARE = new RegExp(
  String.raw`(?<![\p{L}])(mot de passe|mdp|password|passwort|pwd|pass|code|pin|otp)\s+([^\s"'»”,;]{4,128})`,
  "giud",
);
function looksSecret(v: string): boolean {
  if (/^\d{4,}$/.test(v)) return true;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^\p{L}\d]/u].filter((r) => r.test(v)).length;
  return v.length >= 6 && classes >= 2 && /[\d]|[^\p{L}\d]/u.test(v); // needs at least one digit or symbol
}

// --- URLs with tokens --------------------------------------------------------

const URL = /\bhttps?:\/\/[^\s<>"'\])]+/gi;
const SENSITIVE_QUERY =
  /[?&#](?:token|access_token|id_token|key|apikey|api_key|code|session|sid|auth|sig|signature|reset|password|pwd|otp|t|invite)=/i;
const RANDOM_SEGMENT = /\/[A-Za-z0-9_\-]{24,}(?:[/?#]|$)/;

// --- Postal addresses (FR/CH/DE heuristic) -----------------------------------

const ci = (w: string) => `[${w[0]!.toUpperCase()}${w[0]}]${w.slice(1).replace(/\./g, "\\.")}`;
const STREET_TYPES = [
  "rue", "avenue", "av.", "boulevard", "bd", "chemin", "ch.", "route", "rte", "place", "pl.",
  "impasse", "allée", "allee", "quai", "passage", "sentier", "cours", "faubourg", "square", "promenade",
].map(ci).join("|");
const NAME_WORDS = String.raw`(?:(?:de|du|des|la|le|l['’]|d['’])\s*)*\p{Lu}[\p{L}'’\-]+(?:\s+(?:(?:de|du|des|la|le|l['’]|d['’])\s*)*\p{Lu}[\p{L}'’\-]+){0,3}`;
const STREET_NUM_FIRST = new RegExp(
  String.raw`(?<![\p{L}\d])\d{1,4}\s?(?:bis|ter|[a-c])?,?\s+(?:${STREET_TYPES})\s+${NAME_WORDS}`,
  "gu",
);
const STREET_NUM_LAST = new RegExp(
  String.raw`(?<![\p{L}])(?:${STREET_TYPES})\s+${NAME_WORDS}\s+\d{1,4}[a-z]?(?![\p{L}\d])`,
  "gu",
);
const STREET_DE = /(?<![\p{L}])\p{Lu}\p{Ll}+(?:strasse|straße|str\.|weg|gasse|platz|allee|ring)\s+\d{1,4}[a-z]?(?![\p{L}\d])/gu;
// Postal code (NPA) + locality: only accepted right after a street (otherwise "2026 Merci" would be an address).
const POSTAL_CITY = /^[\s,]*(?:(?:CH|F|D)-)?[1-9]\d{3,4}\s+\p{Lu}[\p{L}'’\-]+(?:[\s\-]\p{Lu}[\p{L}'’\-]+)?/u;

function detectAddresses(text: string): Span[] {
  const streets = [
    ...scan(STREET_NUM_FIRST, text, "ADDRESS"),
    ...scan(STREET_NUM_LAST, text, "ADDRESS"),
    ...scan(STREET_DE, text, "ADDRESS"),
  ];
  return streets.map((s) => {
    const m = POSTAL_CITY.exec(text.slice(s.end, s.end + 80));
    if (!m) return s;
    const end = s.end + m[0].length;
    return { ...s, end, value: text.slice(s.start, end) };
  });
}

// --- Date of birth ------------------------------------------------------------

const BIRTHDATE = new RegExp(
  String.raw`(?:né|née|né\(e\)|date de naissance|DOB|date of birth|born on|geboren(?:\s+am)?|Geburtsdatum)\s*(?:le|:|am|on)?\s*(\d{1,2}[./\-]\d{1,2}[./\-]\d{2,4}|\d{1,2}\s+\p{L}+\.?\s+\d{4})`,
  "giud",
);

// -----------------------------------------------------------------------------

export interface RuleOptions extends NumberOptions {
  /** Mask all URLs, not only those containing tokens. */
  maskAllUrls?: boolean;
}

export function detectByRules(text: string, opts: RuleOptions = {}): Span[] {
  const spans: Span[] = [
    ...scan(EMAIL, text, "EMAIL"),
    ...detectIbans(text),
    ...detectNumbers(text, opts),
    ...scan(IPV4, text, "IP", { validate: ipv4Valid }),
    ...TOKEN_PATTERNS.flatMap((re) => scan(re, text, "SECRET")),
    ...scan(BEARER, text, "SECRET", { group: 1 }),
    ...scan(USERINFO, text, "SECRET", { group: 1 }),
    ...scan(SECRET_KV, text, "SECRET", {
      group: 2,
      trimEnd: /[.!?)\]]+$/,
      // for "code / pin / otp", the value must contain a digit (avoids "le code est simple")
      validate: (v, m) => !/^(?:code|pin|otp)/i.test(m[1]!) || /\d/.test(v),
    }),
    ...scan(SECRET_BARE, text, "SECRET", { group: 2, trimEnd: /[.!?)\]]+$/, validate: looksSecret }),
    ...scan(URL, text, "URL", {
      trimEnd: /[.,;:!?]+$/,
      validate: (v) => opts.maskAllUrls || SENSITIVE_QUERY.test(v) || RANDOM_SEGMENT.test(v),
    }),
    ...detectAddresses(text),
    ...scan(BIRTHDATE, text, "BIRTHDATE", { group: 1 }),
  ];
  return spans;
}

/**
 * Normal URLs are not masked, but are still reserved so that no other detector
 * replaces a part of them in the middle.
 */
export function detectProtectedUrls(text: string): Span[] {
  return scan(URL, text, "URL", { trimEnd: /[.,;:!?]+$/ }).map((s) => ({ ...s, keep: true }));
}
