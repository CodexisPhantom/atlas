import { describe, expect, test } from "bun:test";

import {
  matchesQuery,
  mergeDirectory,
  possibleMatches,
  type DirectoryCard,
  type MailAddress,
} from "./merge";

const now = new Date("2026-11-10T12:00:00Z");

function card(overrides: Partial<DirectoryCard> = {}): DirectoryCard {
  return {
    id: crypto.randomUUID(),
    accountId: "acc-1",
    addressBook: "/books/1/",
    externalId: "/books/1/ada.vcf",
    uid: "ada",
    displayName: "Ada Lovelace",
    firstName: "Ada",
    lastName: "Lovelace",
    organization: "Analytical Engines",
    emails: [{ value: "ada@example.ch", type: "work" }],
    phones: [{ value: "+41 79 555 01 01", type: "cell" }],
    notes: "First programmer",
    updatedAt: now,
    ...overrides,
  };
}

function mail(overrides: Partial<MailAddress> = {}): MailAddress {
  return {
    email: "ada@example.ch",
    name: "Ada Lovelace",
    lastAt: new Date("2026-10-01T10:00:00Z"),
    ...overrides,
  };
}

describe("mergeDirectory", () => {
  test("keeps one person for a card with several addresses and its mail", () => {
    const people = mergeDirectory(
      [
        card({
          emails: [
            { value: "Ada@Example.ch", type: "work" },
            { value: "ada.king@example.ch", type: "home" },
          ],
        }),
      ],
      [
        mail({ email: "ada@example.ch", lastAt: new Date("2026-10-02T09:00:00Z") }),
        mail({
          email: "ADA.KING@example.ch",
          name: "Ada King",
          lastAt: new Date("2026-11-01T18:30:00Z"),
        }),
      ],
    );
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      displayName: "Ada Lovelace",
      emails: ["ada.king@example.ch", "ada@example.ch"],
      fromAddressBook: true,
      fromMail: true,
      lastInteractionAt: new Date("2026-11-01T18:30:00Z"),
    });
    expect(people[0]!.cards).toHaveLength(1);
  });

  test("merges cards sharing an address and unions their phones", () => {
    const people = mergeDirectory(
      [
        card({
          id: "card-a",
          displayName: "Ada Lovelace",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
          phones: [{ value: "+41 79 555 01 01", type: "cell" }],
        }),
        card({
          id: "card-b",
          displayName: "Countess Ada",
          emails: [{ value: "ada@example.ch", type: "work" }],
          phones: [
            { value: "+41 79 555 01 01", type: "cell" },
            { value: "+41 22 555 01 02", type: "work" },
          ],
          updatedAt: new Date("2026-06-01T00:00:00Z"),
        }),
      ],
      [],
    );
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      id: "card-card-a",
      displayName: "Countess Ada",
      phones: [
        { value: "+41 79 555 01 01", type: "cell" },
        { value: "+41 22 555 01 02", type: "work" },
      ],
    });
  });

  test("does not merge same-name people with different addresses", () => {
    const first = card({ id: "ada-card" });
    const second = mail({
      email: "ada.other@example.ch",
      name: "Ada Lovelace",
      lastAt: new Date("2026-11-02T08:00:00Z"),
    });
    const people = mergeDirectory([first], [mail(), second]);
    expect(people).toHaveLength(2);
    const matches = possibleMatches(people);
    const fromCard = people.find((person) => person.id === "card-ada-card")!;
    const fromMail = people.find((person) => person.emails.includes("ada.other@example.ch"))!;
    expect(fromCard.fromMail).toBe(true);
    expect(fromMail.fromAddressBook).toBe(false);
    expect(matches.get(fromCard.id)).toEqual([
      { id: fromMail.id, displayName: "Ada Lovelace", email: "ada.other@example.ch" },
    ]);
    expect(matches.get(fromMail.id)).toEqual([
      { id: fromCard.id, displayName: "Ada Lovelace", email: "ada@example.ch" },
    ]);
  });

  test("matches names with accents and case folded", () => {
    const contact = card({
      id: "andre-card",
      displayName: "André Dupont",
      firstName: "André",
      lastName: "Dupont",
      emails: [{ value: "andre@work.ch", type: "work" }],
    });
    const other = mail({ email: "andre.home@example.ch", name: "andre dupont", lastAt: now });
    const people = mergeDirectory([contact], [other]);
    expect(people).toHaveLength(2);
    expect(possibleMatches(people).get("card-andre-card")?.[0]?.email).toBe(
      "andre.home@example.ch",
    );
  });

  test("excludes own addresses from mail history", () => {
    const people = mergeDirectory(
      [],
      [
        mail({ email: "me@example.ch", name: "Me" }),
        mail({ email: "marie@example.ch", name: "Marie Curie" }),
      ],
      ["Me@Example.ch"],
    );
    expect(people.map((person) => person.emails[0])).toEqual(["marie@example.ch"]);
  });

  test("search matches every token across details and addresses", () => {
    const [person] = mergeDirectory([card()], [mail()]);
    expect(matchesQuery(person!, "ada")).toBe(true);
    expect(matchesQuery(person!, "lovelace analytical")).toBe(true);
    expect(matchesQuery(person!, "ada@example")).toBe(true);
    expect(matchesQuery(person!, "555 01")).toBe(true);
    expect(matchesQuery(person!, "hopper")).toBe(false);
  });
});
