export type ContactField = { value: string; type?: string };

export type ContactDraft = {
  uid?: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  emails?: ContactField[];
  phones?: ContactField[];
  organization?: string;
  notes?: string;
};

export type ParsedVCard = {
  uid?: string;
  displayName?: string;
  firstName?: string;
  lastName?: string;
  organization?: string;
  emails: ContactField[];
  phones: ContactField[];
  notes?: string;
};

const unfold = (text: string): string[] => {
  const lines: string[] = [];
  for (const line of text.replace(/\r\n|\r/g, "\n").split("\n")) {
    const last = lines[lines.length - 1];
    if (last !== undefined && (line.startsWith(" ") || line.startsWith("\t"))) {
      lines[lines.length - 1] = last + line.slice(1);
    } else if (
      last !== undefined &&
      /ENCODING=QUOTED-PRINTABLE/i.test(last) &&
      last.endsWith("=")
    ) {
      lines[lines.length - 1] = last.slice(0, -1) + line;
    } else {
      lines.push(line);
    }
  }
  return lines;
};

const unescape = (value: string): string => {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch !== "\\" || i + 1 >= value.length) {
      out += ch;
      continue;
    }
    const next = value[++i]!;
    out += next === "n" || next === "N" ? "\n" : next;
  }
  return out;
};

const escape = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");

const splitUnescaped = (value: string, separator: string): string[] => {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\" && i + 1 < value.length) {
      current += ch + value[++i]!;
    } else if (ch === separator) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
};

const splitOutsideQuotes = (value: string, separator: string): string[] => {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
      continue;
    }
    if (!quoted && ch === separator) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
};

const indexOutsideQuotes = (value: string, target: string): number => {
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && ch === target) return i;
  }
  return -1;
};

const unquote = (value: string): string =>
  value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;

type ParsedLine = { name: string; params: Record<string, string[]>; value: string };

function parseLine(line: string): ParsedLine | null {
  const colon = indexOutsideQuotes(line, ":");
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segments = splitOutsideQuotes(head, ";");
  const rawName = segments.shift()!;
  const name = rawName.slice(rawName.lastIndexOf(".") + 1).toUpperCase();
  const params: Record<string, string[]> = {};
  for (const segment of segments) {
    if (!segment) continue;
    const eq = indexOutsideQuotes(segment, "=");
    if (eq < 0) {
      const values = splitOutsideQuotes(segment, ",").map(unquote);
      params.TYPE = [...(params.TYPE ?? []), ...values];
      continue;
    }
    const key = segment.slice(0, eq).trim().toUpperCase();
    const values = splitOutsideQuotes(segment.slice(eq + 1), ",").map(unquote);
    params[key] = [...(params[key] ?? []), ...values];
  }
  return { name, params, value };
}

function decodeQuotedPrintable(value: string, charset: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const source = value.replace(/=\r?\n/g, "");
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "=" && i + 2 < source.length) {
      const pair = source.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(pair)) {
        bytes.push(Number.parseInt(pair, 16));
        i += 2;
        continue;
      }
    }
    for (const byte of encoder.encode(ch)) bytes.push(byte);
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder((charset || "utf-8") as ConstructorParameters<typeof TextDecoder>[0]);
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(new Uint8Array(bytes));
}

function entryValue(entry: ParsedLine): string {
  const encoding = (entry.params.ENCODING ?? []).map((value) => value.toLowerCase());
  if (!encoding.includes("quoted-printable")) return unescape(entry.value);
  const charset = entry.params.CHARSET?.[0] ?? "utf-8";
  return unescape(decodeQuotedPrintable(entry.value, charset)).replace(/\r\n|\r/g, "\n");
}

function fieldType(params: Record<string, string[]>): string | undefined {
  const types = (params.TYPE ?? []).map((t) => t.toLowerCase());
  const chosen = types.filter((t) => t !== "internet" && t !== "pref");
  return chosen.length > 0 ? chosen.join(",") : undefined;
}

export function parseVCard(text: string): ParsedVCard {
  const lines = unfold(text);
  let inside = false;
  let ended = false;
  const parsed: ParsedVCard = { emails: [], phones: [] };
  const notes: string[] = [];
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCARD") {
      inside = true;
      continue;
    }
    if (upper === "END:VCARD") {
      if (inside) {
        ended = true;
        break;
      }
      continue;
    }
    if (!inside) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const value = entryValue(entry);
    switch (entry.name) {
      case "UID":
        parsed.uid = value;
        break;
      case "FN":
        parsed.displayName = value;
        break;
      case "N": {
        const parts = splitUnescaped(entry.value, ";").map(unescape);
        parsed.lastName = parts[0] || undefined;
        parsed.firstName = parts[1] || undefined;
        break;
      }
      case "EMAIL":
        parsed.emails.push({ value, type: fieldType(entry.params) });
        break;
      case "TEL":
        parsed.phones.push({ value, type: fieldType(entry.params) });
        break;
      case "ORG": {
        const parts = splitUnescaped(entry.value, ";").map(unescape).filter(Boolean);
        if (parts.length > 0) parsed.organization = parts.join(" ");
        break;
      }
      case "NOTE":
        notes.push(value);
        break;
    }
  }
  if (!inside || !ended) throw new Error("Invalid vCard: missing BEGIN:VCARD or END:VCARD");
  if (notes.length > 0) parsed.notes = notes.join("\n");
  if (!parsed.displayName) {
    parsed.displayName = [parsed.firstName, parsed.lastName].filter(Boolean).join(" ") || undefined;
  }
  return parsed;
}

const TYPE_TOKEN = /^[A-Za-z0-9-]+$/;

const formatType = (type: string | undefined): string => {
  if (!type) return "";
  const tokens = type
    .split(",")
    .map((token) => token.trim())
    .filter((token) => TYPE_TOKEN.test(token));
  return tokens.length > 0 ? `;TYPE=${tokens.join(",")}` : "";
};

const FOLD_LIMIT = 75;

const foldLine = (line: string): string => {
  if (Buffer.byteLength(line, "utf8") <= FOLD_LIMIT) return line;
  let out = "";
  let current = "";
  let bytes = 0;
  let first = true;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    const limit = first ? FOLD_LIMIT : FOLD_LIMIT - 1;
    if (bytes + size > limit && current.length > 0) {
      out += `${current}\r\n `;
      current = ch;
      bytes = size;
      first = false;
      continue;
    }
    current += ch;
    bytes += size;
  }
  return out + current;
};

const serializeLines = (lines: string[]): string =>
  `${lines.map(foldLine).join("\r\n")}\r\n`;

export function toVCard(draft: ContactDraft, uid: string): string {
  const emailLine = (field: ContactField) =>
    `EMAIL${formatType(field.type)}:${escape(field.value)}`;
  const phoneLine = (field: ContactField) =>
    `TEL${formatType(field.type)}:${escape(field.value)}`;
  const displayName =
    draft.displayName?.trim() ||
    [draft.firstName, draft.lastName].filter(Boolean).join(" ").trim() ||
    draft.emails?.[0]?.value ||
    uid;
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `UID:${escape(uid)}`,
    `FN:${escape(displayName)}`,
    `N:${escape(draft.lastName ?? "")};${escape(draft.firstName ?? "")};;;`,
    ...(draft.organization ? [`ORG:${escape(draft.organization)}`] : []),
    ...(draft.emails ?? []).map(emailLine),
    ...(draft.phones ?? []).map(phoneLine),
    ...(draft.notes ? [`NOTE:${escape(draft.notes)}`] : []),
    "END:VCARD",
  ];
  return serializeLines(lines);
}

export function mergeVCard(existingText: string, draft: ContactDraft, uid: string): string {
  const existing = parseVCard(existingText);
  const lines = unfold(existingText).filter((line) => line.length > 0);
  const existingN = lines
    .map((line) => parseLine(line))
    .find((entry): entry is ParsedLine => entry?.name === "N");
  const hasNameUpdate = draft.firstName !== undefined || draft.lastName !== undefined;
  const replacements = new Map<string, string[]>();
  replacements.set("UID", [`UID:${escape(uid)}`]);

  if (draft.displayName !== undefined || hasNameUpdate) {
    const displayName =
      draft.displayName?.trim() ||
      (hasNameUpdate
        ? [draft.firstName ?? existing.firstName ?? "", draft.lastName ?? existing.lastName ?? ""]
            .filter(Boolean)
            .join(" ")
            .trim()
        : "") ||
      existing.displayName ||
      draft.emails?.[0]?.value ||
      uid;
    replacements.set("FN", [`FN:${escape(displayName)}`]);
  }

  if (hasNameUpdate) {
    const parts = existingN ? splitUnescaped(existingN.value, ";") : [];
    while (parts.length < 5) parts.push("");
    if (draft.lastName !== undefined) parts[0] = escape(draft.lastName);
    if (draft.firstName !== undefined) parts[1] = escape(draft.firstName);
    replacements.set("N", [`N:${parts.join(";")}`]);
  }

  if (draft.organization !== undefined) {
    replacements.set("ORG", draft.organization ? [`ORG:${escape(draft.organization)}`] : []);
  }

  if (draft.emails !== undefined) {
    replacements.set(
      "EMAIL",
      draft.emails.map(
        (field) => `EMAIL${formatType(field.type)}:${escape(field.value)}`,
      ),
    );
  }

  if (draft.phones !== undefined) {
    replacements.set(
      "TEL",
      draft.phones.map((field) => `TEL${formatType(field.type)}:${escape(field.value)}`),
    );
  }

  if (draft.notes !== undefined) {
    replacements.set("NOTE", draft.notes ? [`NOTE:${escape(draft.notes)}`] : []);
  }

  const output: string[] = [];
  const emitted = new Set<string>();
  for (const line of lines) {
    const name = parseLine(line)?.name;
    if (name === "BEGIN") {
      output.push(line);
      continue;
    }
    if (name === "END") {
      for (const [key, replacement] of replacements) {
        if (emitted.has(key)) continue;
        output.push(...replacement);
        emitted.add(key);
      }
      output.push(line);
      continue;
    }
    if (name && replacements.has(name)) {
      if (!emitted.has(name)) {
        output.push(...replacements.get(name)!);
        emitted.add(name);
      }
      continue;
    }
    output.push(line);
  }
  return serializeLines(output);
}
