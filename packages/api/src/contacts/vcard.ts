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
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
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
  value.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");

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

type ParsedLine = { name: string; params: Record<string, string[]>; value: string };

function parseLine(line: string): ParsedLine | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segments = head.split(";");
  const rawName = segments.shift()!;
  const name = rawName.slice(rawName.lastIndexOf(".") + 1).toUpperCase();
  const params: Record<string, string[]> = {};
  for (const segment of segments) {
    const eq = segment.indexOf("=");
    if (eq < 0) continue;
    const key = segment.slice(0, eq).toUpperCase();
    const values = segment
      .slice(eq + 1)
      .split(",")
      .map((v) => v.replace(/^"|"$/g, ""));
    params[key] = [...(params[key] ?? []), ...values];
  }
  return { name, params, value };
}

function fieldType(params: Record<string, string[]>): string | undefined {
  const types = (params.TYPE ?? []).map((t) => t.toLowerCase());
  const chosen = types.filter((t) => t !== "internet" && t !== "pref");
  return chosen.length > 0 ? chosen.join(",") : undefined;
}

export function parseVCard(text: string): ParsedVCard {
  const lines = unfold(text);
  let inside = false;
  const parsed: ParsedVCard = { emails: [], phones: [] };
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCARD") {
      inside = true;
      continue;
    }
    if (upper === "END:VCARD") {
      if (inside) break;
      continue;
    }
    if (!inside) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const value = unescape(entry.value);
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
        parsed.notes = value;
        break;
    }
  }
  if (!parsed.displayName) {
    parsed.displayName = [parsed.firstName, parsed.lastName].filter(Boolean).join(" ") || undefined;
  }
  return parsed;
}

export function toVCard(draft: ContactDraft, uid: string): string {
  const emailLine = (field: ContactField) =>
    `EMAIL${field.type ? `;TYPE=${field.type}` : ""}:${escape(field.value)}`;
  const phoneLine = (field: ContactField) =>
    `TEL${field.type ? `;TYPE=${field.type}` : ""}:${escape(field.value)}`;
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
  return `${lines.join("\r\n")}\r\n`;
}
