// Step 1: reduce the mail to what is useful BEFORE any detection.
// Old quoted messages and signatures often contain more personal data
// than the message itself.

const ENTITIES: Record<string, string> = {
  nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'",
  szlig: "ß", euro: "€", oelig: "œ", OElig: "Œ", aelig: "æ", AElig: "Æ",
  laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  ndash: "–", mdash: "—", hellip: "…",
};
// "&eacute;" = letter + combining mark, then NFC. Without this, "H&eacute;l&egrave;ne" hides a name.
const ACCENTS: Record<string, string> = {
  acute: "́", grave: "̀", circ: "̂", uml: "̈", tilde: "̃", cedil: "̧", ring: "̊",
};
const codePoint = (n: number) => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");

/**
 * Removes script / style / head blocks and quoted replies (blockquote: Gmail, Apple Mail…).
 * One forward pass: a lazy `<script[\s\S]*?</script>` is quadratic on many unclosed tags.
 * An unclosed block drops the rest of the document, as a browser does.
 */
function dropBlocks(html: string): string {
  const open = /<(script|style|head|blockquote)\b/gi;
  let out = "";
  let cursor = 0;
  for (let m; (m = open.exec(html)); ) {
    const close = new RegExp(`</${m[1]}\\s*>`, "gi");
    close.lastIndex = open.lastIndex;
    out += html.slice(cursor, m.index);
    cursor = close.exec(html) ? close.lastIndex : html.length;
    open.lastIndex = cursor;
  }
  return out + html.slice(cursor);
}

export function htmlToText(html: string): string {
  return dropBlocks(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[\/!]?[A-Za-z][^>]*>|<!--[\s\S]*?-->/g, "") // tags only: "a < b et c > d" stays
    .replace(/&([A-Za-z])(acute|grave|circ|uml|tilde|cedil|ring);/g, (_, l: string, a: string) =>
      (l + ACCENTS[a]).normalize("NFC"),
    )
    .replace(/&([A-Za-z]+);/g, (m, e: string) => ENTITIES[e] ?? m)
    .replace(/&#(\d{1,8});/g, (_, n: string) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => codePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&"); // last, to avoid double decoding
}

/**
 * Unicode spaces become a plain space and invisible characters are removed, so that
 * "079 123 45 67" is read as one number. Applied before any detection.
 */
export const normalizeSpaces = (text: string) =>
  text.replace(/[   -   　]/g, " ").replace(/[­​-‍⁠﻿]/g, "");

// Headers that introduce the quoted message (FR / EN / DE).
const QUOTE_HEADERS: RegExp[] = [
  // « Le lun. 9 nov. 2026 à 10:00, Marie <m@x.ch> a écrit : » (may span 2 lines)
  /^[ \t]*(?:Le|On|Am)\s[^\n]*(?:\n[^\n]*)?\s(?:a écrit|wrote|schrieb)\s*:/m,
  // Outlook: « De : … » followed by « Envoyé : / Date : »
  /^[ \t]*\**(?:De|From|Von)\s*:\**[^\n]*\n[ \t]*\**(?:Envoyé|Sent|Date|Gesendet)\s*:/m,
  /^[ \t]*-{2,}\s*(?:Original Message|Message d'origine|Message original|Ursprüngliche Nachricht)\s*-{2,}/im,
  /^_{10,}\s*$/m, // Outlook separator
];

const MOBILE_SIGNATURES =
  /^[ \t]*(?:Envoyé (?:de|depuis) mon .*|Sent from my .*|Von meinem .* gesendet|Get Outlook for .*|Obtenir Outlook pour .*)$/gim;

export interface CleanResult {
  text: string;
  /** true if a quoted history was removed (useful to decide whether to send the full thread or not). */
  removedQuote: boolean;
}

export function cleanBody(raw: string): CleanResult {
  let text = raw.replace(/\r\n?/g, "\n");
  let removedQuote = false;

  // Cut at the first quote header.
  let cut = text.length;
  for (const re of QUOTE_HEADERS) {
    const m = re.exec(text);
    if (m && m.index < cut) cut = m.index;
  }
  if (cut < text.length) {
    text = text.slice(0, cut);
    removedQuote = true;
  }

  // Quoted lines starting with ">".
  const before = text.length;
  text = text.replace(/^[ \t]*>.*$/gm, "");
  if (text.length !== before) removedQuote = true;

  // Standard signature "-- " (everything after it is removed).
  const sig = /^-- ?$/m.exec(text);
  if (sig) text = text.slice(0, sig.index);

  text = text.replace(MOBILE_SIGNATURES, "");
  // the lookbehind keeps this linear on a long run of spaces
  text = text.replace(/(?<![ \t])[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  return { text, removedQuote };
}
