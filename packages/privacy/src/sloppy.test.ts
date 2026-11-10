// Humans write numbers any way they like: these cases must ALWAYS be masked.
import { expect, test } from "bun:test";
import { openRedactionDetector, pseudonymize as basePseudonymize, Vault } from "./index";
// PRIVACY_OPENREDACTION=1 reruns this file with the OpenRedaction detector plugged in.
const pseudonymize: typeof basePseudonymize = (input, vault, options = {}) =>
  basePseudonymize(input, vault, {
    ...options,
    extraDetectors: process.env.PRIVACY_OPENREDACTION ? [openRedactionDetector()] : options.extraDetectors,
  });

const MUST_MASK: Array<[string, string]> = [
  ["0041076 123 45 67", "PHONE"], ["0041761234567", "PHONE"], ["+41 (0)76 123 45 67", "PHONE"],
  ["41761234567", "PHONE"], ["0761234567", "PHONE"], ["076 1234567", "PHONE"], ["761234567", "PHONE"],
  ["076-123-45-67", "PHONE"], ["076/123 45 67", "PHONE"], ["0 7 6 1 2 3 4 5 6 7", "PHONE"],
  ["natel : 79 123 45", "PHONE"],
  ["7569217076985", "AVS"], ["756 9217 0769 85", "AVS"], ["756-9217-0769-85", "AVS"],
  ["avs: 76529471825", "AVS"], ["AVS 756.9217.0769.84", "AVS"], ["mon numéro AHV c'est le 7569217", "AVS"],
  ["ch9300762011623852957", "IBAN"], ["CH 93 00 76 20 11 62 38 52 95 7", "IBAN"],
  ["iban CH93 0076 2011 6238 5295 8", "IBAN"], ["FR7630006000011234567890189", "IBAN"],
  ["4111111111111111", "CARD"], ["4111-1111-1111-1111", "CARD"], ["ma carte 4111 1111 1111 1112", "CARD"],
  ["cvv 123", "CARD"],
  ["mdp Tr0ub4dor&3", "SECRET"], ["le mdp c'est azerty123", "SECRET"], ["password=hunter22", "SECRET"],
  ["mon code c'est 4821", "SECRET"], ["pin 4821", "SECRET"],
  ["dossier 12345678", "NUMBER"], ["ref 98765432101", "NUMBER"],
];

const MUST_KEEP = [
  "La réunion du 09.11.2026 à 14h30 est déplacée.", "Rendez-vous le 2026-11-09 à 14:30.", "le 9/11/26 vers 8h",
  "Le budget est de CHF 1'250'000.50.", "Total : 12 500 CHF", "Ça coûte 49.90 €", "+5% cette année",
  "salle 204", "en 2026 et 2027", "Version 2.3.1", "NPA 1204", "page 12 sur 40",
  "Merci pour le mot de passe oublié, je regarde.", "le code est simple à lire",
  "Entre 2020 et 2025, +12.5 %", "du 01.12 au 15.12", "il est 9h", "réf. 2026/11",
];

for (const [input, type] of MUST_MASK) {
  test(`masks « ${input} » (${type})`, async () => {
    const r = await pseudonymize({ body: input }, new Vault());
    const digits = input.replace(/\D/g, "");
    expect(r.masked.some((m) => m.type === type)).toBe(true);
    // no run of 4+ digits from the original may survive
    for (const chunk of digits.match(/\d{4}/g) ?? []) expect(r.text.replace(/\D/g, "").includes(chunk)).toBe(false);
  });
}

for (const input of MUST_KEEP) {
  test(`leaves intact « ${input} »`, async () => {
    const r = await pseudonymize({ body: input }, new Vault());
    expect(r.masked.length).toBe(0);
  });
}
