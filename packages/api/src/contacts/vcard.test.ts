import { describe, expect, test } from "bun:test";

import { parseVCard, toVCard } from "./vcard";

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
});
