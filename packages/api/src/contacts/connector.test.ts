import { cardProviders } from "@atlas/db/schema/contacts";
import { afterEach, describe, expect, test } from "bun:test";

import {
  cardErrorMessage,
  cardPresets,
  CardDavError,
  isAuthError,
  openCardConnector,
  type CardConnectionConfig,
} from "./connector";
import { cloneCardFixture, startFakeCardDav, type FakeCardDav, type FakeServer } from "./fixtures";

const credentials = { user: "AB12345", pass: "app-password-1234" };

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

function setup(pass = credentials.pass) {
  const fixture = cloneCardFixture("infomaniak");
  const server: FakeCardDav = startFakeCardDav(fixture, credentials);
  servers.push(server);
  const config: CardConnectionConfig = {
    serverUrl: `http://127.0.0.1:${server.port}/`,
    auth: { user: credentials.user, pass },
  };
  return { fixture, server, config };
}

const bookHref = "/addressbooks/AB12345/contacts/";
const adaHref = "/addressbooks/AB12345/contacts/ada-lovelace.vcf";
const graceHref = "/addressbooks/AB12345/contacts/grace-hopper.vcf";

const contactVCard = (uid: string, name: string, email: string) =>
  [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `UID:${uid}`,
    `FN:${name}`,
    `EMAIL;TYPE=WORK:${email}`,
    "END:VCARD",
    "",
  ].join("\r\n");

describe("CardDAV connector against Infomaniak fixtures", () => {
  test("ships Infomaniak only because Google CardDAV requires OAuth", () => {
    expect(cardProviders).toEqual(["infomaniak"]);
    expect(cardPresets.infomaniak.serverUrl).toBe("https://sync.infomaniak.com/");
  });

  test("lists address books through discovery", async () => {
    const { config, fixture } = setup();
    const connector = await openCardConnector(config);
    try {
      const books = await connector.listAddressBooks();
      expect(books.map((book) => book.href).sort()).toEqual(
        fixture.addressBooks.map((book) => book.href).sort(),
      );
      expect(books.find((book) => book.href === bookHref)).toEqual({
        href: bookHref,
        name: "Contacts",
        ctag: "ctag-1",
      });
    } finally {
      await connector.close();
    }
  });

  test("fetches contacts, then only changes since the cursor", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector(config);
    try {
      const first = await connector.fetchChanges(bookHref, null);
      expect(first.reset).toBe(true);
      expect(first.syncToken).toBe("http://sabre.io/ns/sync/1");
      expect(first.changes).toHaveLength(2);
      const ada = first.changes.find((change) => change.href === adaHref);
      expect(ada?.type).toBe("put");
      if (ada?.type === "put") {
        expect(ada.etag).toBe('"ada-1"');
        expect(ada.contact).toMatchObject({
          href: adaHref,
          uid: "ada-lovelace",
          displayName: "Ada Lovelace",
          firstName: "Ada",
          lastName: "Lovelace",
          organization: "Analytical Engines",
          emails: [{ value: "ada@example.ch", type: "work" }],
          phones: [{ value: "+41 79 555 01 01", type: "cell" }],
          notes: "First programmer",
        });
      }

      const unchanged = await connector.fetchChanges(bookHref, first.syncToken);
      expect(unchanged).toEqual({
        changes: [],
        syncToken: "http://sabre.io/ns/sync/1",
        reset: false,
      });

      server.updateContact(
        bookHref,
        adaHref,
        contactVCard("ada-lovelace", "Ada King", "ada@example.ch"),
      );
      server.addContact(
        bookHref,
        "/addressbooks/AB12345/contacts/marie.vcf",
        contactVCard("marie", "Marie Curie", "marie@example.ch"),
      );
      server.removeContact(bookHref, graceHref);

      const changes = await connector.fetchChanges(bookHref, first.syncToken);
      expect(changes.reset).toBe(false);
      expect(changes.syncToken).toBe("http://sabre.io/ns/sync/4");
      expect(changes.changes.map((change) => [change.type, change.href]).sort()).toEqual(
        [
          ["delete", graceHref],
          ["put", adaHref],
          ["put", "/addressbooks/AB12345/contacts/marie.vcf"],
        ].sort(),
      );
      const updated = changes.changes.find(
        (change) => change.href === adaHref && change.type === "put",
      );
      expect(updated?.type === "put" && updated.contact.displayName).toBe("Ada King");

      // A token the server no longer knows falls back to a full listing.
      const reset = await connector.fetchChanges(bookHref, "http://sabre.io/ns/sync/999");
      expect(reset.reset).toBe(true);
      expect(reset.syncToken).toBe("http://sabre.io/ns/sync/4");
      expect(reset.changes).toHaveLength(2);
    } finally {
      await connector.close();
    }
  });

  test("creates, updates and deletes a contact on the provider", async () => {
    const { config } = setup();
    const connector = await openCardConnector(config);
    try {
      const created = await connector.createContact(
        bookHref,
        {
          firstName: "Marie",
          lastName: "Curie",
          emails: [{ value: "marie@example.ch", type: "work" }],
        },
        "marie-curie",
      );
      expect(created).toMatchObject({
        href: "/addressbooks/AB12345/contacts/marie-curie.vcf",
        uid: "marie-curie",
        displayName: "Marie Curie",
        firstName: "Marie",
        lastName: "Curie",
        emails: [{ value: "marie@example.ch", type: "work" }],
      });
      expect(created.etag).toBe('"etag-2"');

      const fetched = await connector.fetchContact(created.href);
      expect(fetched?.displayName).toBe("Marie Curie");
      expect(await connector.fetchContact("/addressbooks/AB12345/contacts/missing.vcf")).toBeNull();

      const duplicate = await connector
        .createContact(bookHref, { displayName: "Again" }, "marie-curie")
        .catch((error: unknown) => error);
      expect(duplicate).toBeInstanceOf(CardDavError);
      expect((duplicate as CardDavError).status).toBe(412);

      const updated = await connector.updateContact(
        created.href,
        {
          firstName: "Marie",
          lastName: "Curie",
          organization: "Radium Lab",
          notes: "Two Nobel prizes",
        },
        created.etag,
      );
      expect(updated).toMatchObject({
        uid: "marie-curie",
        displayName: "Marie Curie",
        organization: "Radium Lab",
        notes: "Two Nobel prizes",
      });
      expect((await connector.fetchContact(created.href))?.organization).toBe("Radium Lab");

      const stale = await connector
        .updateContact(created.href, { displayName: "Stale" }, created.etag)
        .catch((error: unknown) => error);
      expect(stale).toBeInstanceOf(CardDavError);
      expect((stale as CardDavError).status).toBe(412);

      await connector.deleteContact(created.href, updated.etag);
      expect(await connector.fetchContact(created.href)).toBeNull();
      await connector.deleteContact(created.href);
    } finally {
      await connector.close();
    }
  });

  test("a wrong password is an auth error and never appears in the message", async () => {
    const { config } = setup("wrong-secret-password");
    const error = await openCardConnector(config).catch((error: unknown) => error);
    expect(isAuthError(error)).toBe(true);
    expect(cardErrorMessage(error)).toContain("HTTP 401");
    expect(cardErrorMessage(error)).not.toContain("wrong-secret-password");
  });
});
