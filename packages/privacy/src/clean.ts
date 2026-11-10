// Step 1: reduce the mail to what is useful BEFORE any detection.
// Old quoted messages and signatures often contain more personal data
// than the message itself.

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "") // quoted replies (Gmail, Apple Mail…)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(nbsp|lt|gt|quot|apos|#39);/g, (_, e: string) => ENTITIES[e] ?? "")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&"); // last, to avoid double decoding
}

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
  text = text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  return { text, removedQuote };
}
