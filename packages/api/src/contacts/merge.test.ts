import { describe, expect, test } from "bun:test";

import {
  matchesQuery,
  mergeDirectory,
  normalizeEmail,
  POSSIBLE_MATCH_LIMIT,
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
    expect(matches.get(fromCard.id)).toEqual({
      items: [{ id: fromMail.id, displayName: "Ada Lovelace", email: "ada.other@example.ch" }],
      total: 1,
    });
    expect(matches.get(fromMail.id)).toEqual({
      items: [{ id: fromCard.id, displayName: "Ada Lovelace", email: "ada@example.ch" }],
      total: 1,
    });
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
    expect(possibleMatches(people).get("card-andre-card")?.items[0]?.email).toBe(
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

  test("normalizes mailto addresses and surrounding spaces", () => {
    expect(normalizeEmail(" mailto: Ada@Example.ch ")).toBe("ada@example.ch");
    expect(normalizeEmail("MAILTO:ada@example.ch")).toBe("ada@example.ch");
    expect(normalizeEmail("  Ada@Example.ch  ")).toBe("ada@example.ch");
  });

  test("keeps the same phone number with different types", () => {
    const [person] = mergeDirectory(
      [
        card({
          phones: [
            { value: "+41 79 555 01 01", type: "cell" },
            { value: "+41 79 555 01 01", type: "work" },
          ],
        }),
      ],
      [],
    );
    expect(person!.phones).toEqual([
      { value: "+41 79 555 01 01", type: "cell" },
      { value: "+41 79 555 01 01", type: "work" },
    ]);
  });

  test("keeps an own-address card visible but never matches own mail to it", () => {
    const [person] = mergeDirectory(
      [
        card({
          id: "me-card",
          emails: [
            { value: "me@example.ch", type: "home" },
            { value: "work@example.ch", type: "work" },
          ],
        }),
      ],
      [mail({ email: "me@example.ch", name: "Me", lastAt: now })],
      ["ME@example.ch"],
    );
    expect(person).toMatchObject({
      id: "card-me-card",
      emails: ["me@example.ch", "work@example.ch"],
      matchEmails: ["work@example.ch"],
      fromAddressBook: true,
      fromMail: false,
      lastInteractionAt: null,
    });

    const [meOnly] = mergeDirectory(
      [card({ id: "me-only", displayName: "Me", emails: [{ value: "me@example.ch" }] })],
      [],
      ["me@example.ch"],
    );
    expect(meOnly).toMatchObject({
      id: "card-me-only",
      displayName: "Me",
      emails: ["me@example.ch"],
      matchEmails: [],
      fromAddressBook: true,
      fromMail: false,
      lastInteractionAt: null,
    });
  });

  test("two cards sharing only an own address stay separate", () => {
    const people = mergeDirectory(
      [
        card({ id: "first", displayName: "Me", emails: [{ value: "me@example.ch" }] }),
        card({ id: "second", displayName: "Work me", emails: [{ value: "me@example.ch" }] }),
      ],
      [],
      ["me@example.ch"],
    );
    expect(people.map((person) => person.id).sort()).toEqual(["card-first", "card-second"]);
  });

  test("merges cards transitively across shared addresses and keeps profile fields together", () => {
    const people = mergeDirectory(
      [
        card({ id: "a", emails: [{ value: "one@example.ch" }], updatedAt: new Date("2026-01-01") }),
        card({
          id: "b",
          emails: [{ value: "one@example.ch" }, { value: "two@example.ch" }],
          updatedAt: new Date("2026-02-01"),
        }),
        card({
          id: "c",
          displayName: "Bob Jones",
          firstName: "Bob",
          lastName: "Jones",
          organization: "New Org",
          notes: "New note",
          emails: [{ value: "two@example.ch" }],
          updatedAt: new Date("2026-06-01"),
        }),
      ],
      [],
    );
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      id: "card-a",
      displayName: "Bob Jones",
      firstName: "Bob",
      lastName: "Jones",
      organization: "New Org",
      notes: "New note",
    });
    expect(people[0]!.emails).toEqual(["one@example.ch", "two@example.ch"]);
    expect(people[0]!.cards.map((entry) => entry.id).sort()).toEqual(["a", "b", "c"]);
  });

  test("keeps cards without emails as separate people", () => {
    const people = mergeDirectory(
      [
        card({ id: "no-email-a", emails: [] }),
        card({ id: "no-email-b", emails: [] }),
      ],
      [],
    );
    expect(people).toHaveLength(2);
    expect(people.map((person) => person.matchEmails)).toEqual([[], []]);
  });

  test("ignores generic role names when suggesting matches", () => {
    const people = mergeDirectory(
      [],
      [
        mail({ email: "support@acme.ch", name: "Support", lastAt: now }),
        mail({ email: "support@other.ch", name: "Support", lastAt: now }),
        mail({ email: "billing@acme.ch", name: "Billing", lastAt: now }),
        mail({ email: "no-reply@acme.ch", name: "No Reply", lastAt: now }),
      ],
    );
    expect(possibleMatches(people).size).toBe(0);
  });

  test("caps possible matches and resolves only the requested people", () => {
    const people = mergeDirectory(
      [card({ id: "ada-card" })],
      Array.from({ length: 6 }, (_, index) =>
        mail({ email: `ada${index}@other.ch`, name: "Ada Lovelace", lastAt: now }),
      ),
    );
    const cardPerson = people.find((person) => person.id === "card-ada-card")!;
    const matches = possibleMatches(people, [cardPerson]);
    expect(matches.size).toBe(1);
    const summary = matches.get(cardPerson.id)!;
    expect(summary.items).toHaveLength(POSSIBLE_MATCH_LIMIT);
    expect(summary.total).toBe(6);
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
