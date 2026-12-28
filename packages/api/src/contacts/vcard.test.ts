import { describe, expect, test } from "bun:test";

import { mergeVCard, parseVCard, toVCard } from "./vcard";

describe("vCard", () => {
  test("parses fields, parameters and folded lines", () => {
    const parsed = parseVCard(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:ada-lovelace",
        "FN:Ada Lovelace",
        "N:Lovelace;Ada;;;",
        "EMAIL;TYPE=INTERNET,WORK:ada@example.ch",
        "TEL;TYPE=CELL:+41 79 555 01 01",
        "ORG:Analytical Engines;Research",
        "NOTE:First progr",
        " ammer\\, and countess",
        "END:VCARD",
      ].join("\r\n"),
    );
    expect(parsed).toEqual({
      uid: "ada-lovelace",
      displayName: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      organization: "Analytical Engines Research",
      emails: [{ value: "ada@example.ch", type: "work" }],
      phones: [{ value: "+41 79 555 01 01", type: "cell" }],
      notes: "First programmer, and countess",
    });
  });

  test("derives the display name when FN is missing", () => {
    const parsed = parseVCard(
      ["BEGIN:VCARD", "VERSION:3.0", "N:Hopper;Grace;;;", "END:VCARD"].join("\r\n"),
    );
    expect(parsed.firstName).toBe("Grace");
    expect(parsed.lastName).toBe("Hopper");
    expect(parsed.displayName).toBe("Grace Hopper");
  });

  test("serializes escaping and keeps CRLF line endings", () => {
    const text = toVCard(
      {
        firstName: "Marie",
        lastName: "Curie, Piotr",
        displayName: "Marie; Curie",
        emails: [{ value: "marie@example.ch", type: "work" }],
        phones: [{ value: "+41 22 555 01 01", type: "cell" }],
        organization: "Radium Lab",
        notes: "Line one\nLine two",
      },
      "marie-curie",
    );
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text).toContain("FN:Marie\\; Curie");
    expect(text).toContain("N:Curie\\, Piotr;Marie;;;");
    expect(text).toContain("NOTE:Line one\\nLine two");
    expect(parseVCard(text)).toMatchObject({
      uid: "marie-curie",
      displayName: "Marie; Curie",
      firstName: "Marie",
      lastName: "Curie, Piotr",
      organization: "Radium Lab",
      emails: [{ value: "marie@example.ch", type: "work" }],
      phones: [{ value: "+41 22 555 01 01", type: "cell" }],
      notes: "Line one\nLine two",
    });
  });

  test("escapes bare CR and rejects parameter values outside RFC tokens", () => {
    const text = toVCard(
      {
        displayName: "Ada\rGrace",
        emails: [
          {
            value: "ada@example.ch",
            type: "work\r\nEMAIL;TYPE=HOME:attacker@evil.example",
          },
        ],
        phones: [{ value: "+41 79 555 01 01", type: "cell;EMAIL:attacker@evil.example" }],
      },
      "ada-lovelace",
    );
    expect(text).not.toContain("\r\nEMAIL;TYPE=HOME");
    expect(text).not.toContain(";TYPE=");
    expect(text).toContain("FN:Ada\\nGrace");
    expect(parseVCard(text).displayName).toBe("Ada\nGrace");
  });

  test("parses quoted parameter delimiters and bare vCard 2.1 type parameters", () => {
    const parsed = parseVCard(
      [
        "BEGIN:VCARD",
        "VERSION:2.1",
        "FN:Ada Lovelace",
        'EMAIL;X-LABEL="a:b;c,d";TYPE=WORK:ada@example.ch',
        "EMAIL;WORK;INTERNET:work@example.ch",
        "END:VCARD",
      ].join("\r\n"),
    );
    expect(parsed.emails).toEqual([
      { value: "ada@example.ch", type: "work" },
      { value: "work@example.ch", type: "work" },
    ]);
  });

  test("decodes quoted-printable fields with their charset and joins repeated notes", () => {
    const parsed = parseVCard(
      [
        "BEGIN:VCARD",
        "VERSION:2.1",
        "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Andr=C3=A9",
        "NOTE;CHARSET=ISO-8859-1;ENCODING=QUOTED-PRINTABLE:Caf=E9",
        "NOTE;ENCODING=QUOTED-PRINTABLE:Line=20one=",
        "=20two",
        "END:VCARD",
      ].join("\r\n"),
    );
    expect(parsed.displayName).toBe("André");
    expect(parsed.notes).toBe("Café\nLine one two");
  });

  test("folds serialized lines at 75 UTF-8 octets without splitting characters", () => {
    const notes = `${"é".repeat(100)}end`;
    const text = toVCard({ displayName: "Folding", notes }, "fold-uid");
    const lines = text.split("\r\n").filter((line) => line.length > 0);
    expect(lines.some((line) => line.startsWith(" "))).toBe(true);
    for (const line of lines) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    }
    expect(parseVCard(text).notes).toBe(notes);
  });

  test("rejects text without a vCard envelope", () => {
    expect(() => parseVCard("<html>login</html>")).toThrow();
    expect(() => parseVCard("BEGIN:VCARD\r\nFN:Ada\r\n")).toThrow();
  });

  test("merges supplied fields while preserving unknown properties, groups and parameters", () => {
    const existing = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:ada-lovelace",
      "FN:Ada Lovelace",
      "N:Lovelace;Ada;Augusta Ada;Countess of;",
      "ORG:Analytical Engines;Research",
      "EMAIL;TYPE=WORK;X-LABEL=\"Work:1\":ada@example.ch",
      "TEL;TYPE=CELL:+41 79 555 01 01",
      "PHOTO;VALUE=URI:https://example.ch/ada.jpg",
      "item1.X-ABLabel:_$!<Home>!$_",
      "NOTE:first",
      "END:VCARD",
      "",
    ].join("\r\n");

    const renamed = mergeVCard(existing, { firstName: "Augusta", notes: "updated" }, "ada-lovelace");
    expect(renamed).toContain("PHOTO;VALUE=URI:https://example.ch/ada.jpg");
    expect(renamed).toContain("item1.X-ABLabel:_$!<Home>!$_");
    expect(renamed).toContain("ORG:Analytical Engines;Research");
    expect(renamed).toContain('EMAIL;TYPE=WORK;X-LABEL="Work:1":ada@example.ch');
    const parsed = parseVCard(renamed);
    expect(parsed).toMatchObject({
      displayName: "Augusta Lovelace",
      firstName: "Augusta",
      lastName: "Lovelace",
      organization: "Analytical Engines Research",
      emails: [{ value: "ada@example.ch", type: "work" }],
      phones: [{ value: "+41 79 555 01 01", type: "cell" }],
      notes: "updated",
    });
    expect(renamed).toContain("N:Lovelace;Augusta;Augusta Ada;Countess of;");

    const untouched = mergeVCard(existing, { organization: "Radium Lab" }, "ada-lovelace");
    expect(parseVCard(untouched).emails).toEqual([
      { value: "ada@example.ch", type: "work" },
    ]);
    expect(parseVCard(untouched).phones).toEqual([
      { value: "+41 79 555 01 01", type: "cell" },
    ]);

    const cleared = mergeVCard(existing, { emails: [], notes: "" }, "ada-lovelace");
    expect(cleared).not.toContain("EMAIL");
    expect(cleared).not.toContain("NOTE:");
  });
});
