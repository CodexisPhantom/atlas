// Step 3: person names, without a language model.
// 1) Names known for certain: From / To / Cc headers (display name, or derived from the address).
// 2) Names discovered by heuristic: after a greeting ("Bonjour Marie"),
//    a title ("Mme Martin") or a closing formula ("Cordialement,\nPaul Durand").
// 3) Every occurrence of these names in the text is then replaced.
import type { Address, NamePart, Person, Span } from "./types";

export const normalize = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cap = (w: string) => (w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w);

const PARTICLES = new Set(["de", "du", "des", "la", "le", "van", "von", "der", "den", "di", "da", "dos", "del", "y"]);

/** Builds a person from a display name ("Dupont, Marie", "DUPONT Marie", "Marie Dupont"). */
export function parseName(display: string): Person | null {
  let name = display.replace(/["'“”]/g, "").replace(/\(.*?\)/g, "").trim();
  if (!name || name.includes("@")) return null;
  let first: string | undefined;
  let last: string | undefined;

  if (name.includes(",")) {
    const [l, f] = name.split(",").map((x) => x.trim());
    if (l && f) {
      first = f;
      last = l;
      name = `${f} ${l}`;
    }
  } else {
    const words = name.split(/\s+/);
    if (words.length >= 2) {
      const upperIdx = words.findIndex((w) => w.length > 1 && w === w.toUpperCase() && /\p{L}/u.test(w));
      if (upperIdx > 0 && upperIdx === words.length - 1) {
        // "Marie DUPONT"
        first = words.slice(0, upperIdx).join(" ");
        last = words[upperIdx];
      } else if (upperIdx === 0) {
        // "DUPONT Marie"
        last = words[0];
        first = words.slice(1).join(" ");
        name = `${first} ${last}`;
      } else {
        // "Marie Dupont", "Jean de la Fontaine"
        let i = 1;
        while (i < words.length - 1 && !PARTICLES.has(words[i]!.toLowerCase())) i++;
        if (i === words.length - 1 && !PARTICLES.has(words[i - 1]!.toLowerCase())) i = words.length - 1;
        first = words.slice(0, i).join(" ");
        last = words.slice(i).join(" ");
      }
    }
  }
  return { key: normalize(name), full: name, first, last };
}

// Words of a role mailbox or a company, not of a person: "info.support@", "Swisscom AG", "GitHub Notifications".
// Without this, common words ("Support", "Reply") are masked in the whole body.
const NOT_PERSON = new Set(
  [
    "info", "infos", "support", "contact", "service", "services", "client", "clients", "customer", "customers",
    "no", "reply", "noreply", "donotreply", "admin", "team", "equipe", "sales", "hello", "bonjour", "billing",
    "office", "mail", "news", "newsletter", "notification", "notifications", "help", "aide", "kundendienst",
    "kunden", "facturation", "compta", "rh", "hr", "jobs", "marketing", "commande", "commandes", "order",
    "orders", "webmaster", "postmaster", "security", "account", "accounts", "compte", "alert", "alerts",
    "ag", "sa", "sarl", "gmbh", "sas", "ltd", "inc", "llc", "corp", "kg", "plc", "bv", "nv",
  ],
);
const isPerson = (name: string) => !normalize(name).split(/[^a-z0-9]+/).some((w) => NOT_PERSON.has(w));

/** Name from an address: display name, otherwise "marie.dupont@…" → Marie Dupont. */
export function personFromAddress(a: Address): Person | null {
  if (a.name && isPerson(a.name)) {
    const p = parseName(a.name);
    if (p) return p;
  }
  const local = a.email.split("@")[0] ?? "";
  const m = /^([a-zà-ÿ]{2,})[._\-]([a-zà-ÿ]{2,})$/i.exec(local);
  if (!m || !isPerson(local)) return null;
  return parseName(`${cap(m[1]!)} ${cap(m[2]!)}`);
}

// --- Heuristics ---------------------------------------------------------------

const TITLES = [
  "Monsieur", "Madame", "Mademoiselle", "M.", "Mme", "Mlle", "Mr", "Mr.", "Mrs", "Mrs.", "Ms", "Ms.",
  "Dr", "Dr.", "Me", "Maître", "Herr", "Frau", "Prof.", "Professeur", "Docteur",
];
const GREETINGS = [
  "Bonjour", "Bonsoir", "Salut", "Coucou", "Hello", "Hi", "Hey", "Dear", "Hallo", "Liebe", "Lieber",
  "Cher", "Chère", "Merci", "Grüezi", "Ciao",
];
const NOT_NAMES = new Set(
  [
    "tous", "toutes", "tout", "à", "all", "team", "everyone", "équipe", "equipe", "messieurs", "mesdames",
    "dames", "client", "cliente", "clients", "support", "service", "collègue", "collègues", "kollegen",
    "kolleginnen", "grüße", "grüsse", "gruss", "gruß", "beaucoup", "encore", "pour", "de", "du", "et",
    "the", "there", "again", "so", "much", "zusammen", "allerseits", "world", "monde", "bien",
    ...TITLES,
  ].map(normalize),
);

const NAME_TOKEN = String.raw`\p{Lu}[\p{L}'’\-]*\.?`;
const NAME_SEQ = String.raw`${NAME_TOKEN}(?:[ \t]+${NAME_TOKEN}){0,2}`;

const AFTER_TRIGGER = new RegExp(
  String.raw`(?<![\p{L}])(?:${[...GREETINGS, ...TITLES].map(escapeRe).join("|")})[ \t]+(${NAME_SEQ})`,
  "gud",
);
const CLOSINGS = [
  "Cordialement", "Bien cordialement", "Bien à vous", "Bien à toi", "Salutations", "Meilleures salutations",
  "Sincères salutations", "Best regards", "Kind regards", "Regards", "Best", "Cheers", "Thanks", "Merci",
  "Merci d'avance", "Bonne journée", "Belle journée", "Bonne soirée", "Amicalement", "Bises", "À bientôt",
  "Freundliche Grüsse", "Freundliche Grüße", "Mit freundlichen Grüssen", "Mit freundlichen Grüßen",
  "Viele Grüsse", "Viele Grüße", "Liebe Grüsse", "Liebe Grüße", "Beste Grüsse",
];
const AFTER_CLOSING = new RegExp(
  String.raw`^[ \t]*(?:${CLOSINGS.map(escapeRe).join("|")})[^\n]{0,20}\n+[ \t]*(${NAME_SEQ})[ \t]*$`,
  "gmud",
);

/** Removes titles and words that are not names at the start/end of a capture. */
function trimNonNames(words: string[]): string[] {
  const w = words.map((x) => x.replace(/\.$/, (d) => (TITLES.includes(x) ? d : "")));
  while (w.length && NOT_NAMES.has(normalize(w[0]!))) w.shift();
  while (w.length && NOT_NAMES.has(normalize(w[w.length - 1]!))) w.pop();
  return w;
}

export function discoverNames(text: string): Person[] {
  const found: Person[] = [];
  for (const re of [AFTER_TRIGGER, AFTER_CLOSING]) {
    for (const m of text.matchAll(re)) {
      const words = trimNonNames(m[1]!.split(/[ \t]+/));
      if (!words.length || words.join("").length < 2) continue;
      const p = words.length === 1 ? { key: normalize(words[0]!), full: words[0]! } : parseName(words.join(" "));
      if (p) found.push(p);
    }
  }
  return found;
}

// --- Registry + occurrence search ---------------------------------------------

export class PersonRegistry {
  readonly persons = new Map<string, Person>();

  add(p: Person | null) {
    if (!p || this.persons.has(p.key)) return;
    // a lone discovered name ("Marie") matching a part of a known person is ignored
    for (const known of this.persons.values()) {
      if ([known.first, known.last].some((x) => x && normalize(x) === p.key)) return;
    }
    this.persons.set(p.key, p);
  }

  /** Finds all occurrences of known names. */
  findSpans(text: string): Span[] {
    const forms = new Map<string, { key: string; part: NamePart }>();
    for (const p of this.persons.values()) {
      forms.set(normalize(p.full), { key: p.key, part: "FULL" });
      if (p.first && p.last) forms.set(normalize(`${p.last} ${p.first}`), { key: p.key, part: "FULL" });
      for (const [part, v] of [["FIRSTNAME", p.first], ["LASTNAME", p.last]] as const) {
        if (v && v.length >= 2 && !forms.has(normalize(v))) forms.set(normalize(v), { key: p.key, part });
      }
    }
    if (!forms.size) return [];

    // Search on an accent-free version to match "Helene" / "Hélène".
    // NFD changes the length: keep a position mapping table.
    const { plain, map } = stripAccentsWithMap(text);
    const alternatives = [...forms.keys()].sort((a, b) => b.length - a.length).map(escapeRe).map((f) => f.replace(/ /g, "\\s+"));
    const re = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${alternatives.join("|")})(?![\p{L}\p{N}])`, "giu");

    const spans: Span[] = [];
    for (const m of plain.matchAll(re)) {
      const start = map[m.index!]!;
      const end = map[m.index! + m[0].length - 1]! + 1;
      const value = text.slice(start, end);
      const info = forms.get(normalize(m[0]))!;
      // a lone first/last name must start with a capital letter ("pierre" ≠ "Pierre")
      if (info.part !== "FULL" && !/^\p{Lu}/u.test(value)) continue;
      spans.push({ start, end, type: "PERSON", value, person: info });
    }
    return spans;
  }
}

function stripAccentsWithMap(text: string): { plain: string; map: number[] } {
  let plain = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const base = text[i]!.normalize("NFD").replace(/[̀-ͯ]/g, "");
    for (const ch of base) {
      plain += ch;
      map.push(i);
    }
  }
  return { plain, map };
}
