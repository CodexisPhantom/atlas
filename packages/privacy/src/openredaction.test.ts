import { describe, expect, test } from "bun:test";
import { openRedactionDetector, pseudonymize, Vault } from "./index";

const detector = openRedactionDetector();
const run = (body: string, extra = true) =>
  pseudonymize({ body }, new Vault(), extra ? { extraDetectors: [detector] } : {});

// What the rules miss and OpenRedaction finds: [text, secret to hide, type].
const EXTRA: Array<[string, string, string]> = [
  ["MAC 00:1A:2B:3C:4D:5E ok", "00:1A:2B:3C:4D:5E", "IP"],
  ["ipv6 2001:0db8:85a3:0000:0000:8a2e:0370:7334 ok", "2001:0db8:85a3:0000:0000:8a2e:0370:7334", "IP"],
  ["Wallet bitcoin 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2 merci", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", "SECRET"],
  ["Immatriculation AB-123-CD ici", "AB-123-CD", "NUMBER"],
];

describe("OpenRedaction detector", () => {
  for (const [text, secret, type] of EXTRA) {
    test(`adds « ${secret} » (${type}) that the rules miss`, async () => {
      expect((await run(text, false)).text).toContain(secret);
      const r = await run(text);
      expect(r.text).not.toContain(secret);
      expect(r.masked.some((m) => m.type === type)).toBe(true);
    });
  }

  test("spans carry exact offsets and values", async () => {
    const text = "x AB-123-CD y 00:1A:2B:3C:4D:5E";
    const spans = await detector(text);
    expect(spans.length).toBeGreaterThan(0);
    for (const s of spans) expect(text.slice(s.start, s.end)).toBe(s.value);
  });

  test("placeholders stay stable across calls with one vault", async () => {
    const vault = new Vault();
    const opts = { extraDetectors: [detector] };
    const a = await pseudonymize({ body: "Immatriculation AB-123-CD" }, vault, opts);
    const b = await pseudonymize({ body: "Immatriculation AB-123-CD" }, vault, opts);
    expect(a.masked[0]!.placeholder).toBe(b.masked[0]!.placeholder);
  });

  test("drops its noisy types (NAME, phones, dates, ZIP)", async () => {
    const text = "Bonjour Marie Dupont, tel 0612345678, le 09.11.2026, CHF 12, NPA 75002, TVA CHE-123.456.789";
    expect(await detector(text)).toEqual([]);
  });
});

// The sloppy.test.ts safe cases: the detector must add nothing and change nothing.
const MUST_KEEP = [
  "La réunion du 09.11.2026 à 14h30 est déplacée.", "Rendez-vous le 2026-11-09 à 14:30.", "le 9/11/26 vers 8h",
  "Le budget est de CHF 1'250'000.50.", "Total : 12 500 CHF", "Ça coûte 49.90 €", "+5% cette année",
  "salle 204", "en 2026 et 2027", "Version 2.3.1", "NPA 1204", "page 12 sur 40",
  "Merci pour le mot de passe oublié, je regarde.", "le code est simple à lire",
  "Entre 2020 et 2025, +12.5 %", "du 01.12 au 15.12", "il est 9h", "réf. 2026/11",
];
describe("no false positives on dates, amounts and times", () => {
  for (const input of MUST_KEEP) {
    test(`leaves intact « ${input} »`, async () => {
      expect(await detector(input)).toEqual([]);
      expect((await run(input)).masked.length).toBe(0);
    });
  }
});

// The existing rule cases must give the same output with and without the detector.
const SAMPLES = [
  "Bonjour Monsieur Dupont, appelez le 076 123 45 67. IBAN CH93 0076 2011 6238 5295 7. Cordialement,\nPaul Durand",
  "mdp Tr0ub4dor&3 et avs: 76529471825 cvv 123 ref 98765432101",
  "J'habite 12 rue de la Paix 75002 Paris, né le 12/03/1985, IP 192.168.1.10",
];
test("same output with and without the detector on rule-covered text", async () => {
  for (const s of SAMPLES) {
    expect((await run(s)).text).toBe((await run(s, false)).text);
  }
});
