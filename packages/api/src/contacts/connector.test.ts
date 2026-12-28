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

const multistatus = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/">${body}</d:multistatus>`;

const xmlResponse = (body: string, status = 207) =>
  new Response(body, { status, headers: { "Content-Type": "application/xml; charset=utf-8" } });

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
    const { config, server } = setup();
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

      const richEtag = server.updateContact(
        bookHref,
        created.href,
        [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:marie-curie",
          "FN:Marie Curie",
          "N:Curie;Marie;Skłodowska;Dr;PhD",
          "ORG:Radium Lab;Chemistry",
          'EMAIL;TYPE=WORK;X-LABEL="Lab":marie@example.ch',
          "TEL;TYPE=CELL:+41 22 555 01 01",
          "PHOTO;VALUE=URI:https://example.ch/marie.jpg",
          "item1.X-ABLabel:_$!<Work>!$_",
          "END:VCARD",
          "",
        ].join("\r\n"),
      );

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
        richEtag,
      );
      expect(updated).toMatchObject({
        uid: "marie-curie",
        displayName: "Marie Curie",
        organization: "Radium Lab",
        notes: "Two Nobel prizes",
        emails: [{ value: "marie@example.ch", type: "work" }],
        phones: [{ value: "+41 22 555 01 01", type: "cell" }],
      });
      const afterUpdate = await connector.fetchContact(created.href);
      expect(afterUpdate?.organization).toBe("Radium Lab");
      expect(afterUpdate?.emails).toEqual([{ value: "marie@example.ch", type: "work" }]);
      expect(afterUpdate?.vcard).toContain("PHOTO;VALUE=URI:https://example.ch/marie.jpg");
      expect(afterUpdate?.vcard).toContain("item1.X-ABLabel:_$!<Work>!$_");
      expect(afterUpdate?.vcard).toContain("N:Curie;Marie;Skłodowska;Dr;PhD");

      const stale = await connector
        .updateContact(created.href, { displayName: "Stale" }, richEtag)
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

  test("parses CDATA, numeric entities, self-closing tags and non-2xx propstats", async () => {
    const { config, server } = setup();
    const principalHref = "/principals/AB12345/";
    const entitiesHref = "/addressbooks/AB12345/entities/";
    const teamHref = "/addressbooks/AB12345/team/";
    server.intercept = ({ req, url }) => {
      if (req.method !== "PROPFIND") return undefined;
      if (url.pathname === "/") {
        return xmlResponse(
          multistatus(
            `<d:response><d:propstat><d:prop><d:current-user-principal><d:href>${principalHref}</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:href>${principalHref}</d:href><d:status>HTTP/1.1 200 OK</d:status></d:response>`,
          ),
        );
      }
      if (url.pathname === principalHref) {
        return xmlResponse(
          multistatus(
            `<d:response><d:href>${principalHref}</d:href><d:propstat><d:prop><d:addressbook-home-set><d:href>/addressbooks/AB12345/</d:href></d:addressbook-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
          ),
        );
      }
      if (url.pathname === "/addressbooks/AB12345/") {
        return xmlResponse(
          multistatus(`
            <d:response>
              <d:href>${bookHref}</d:href>
              <d:propstat><d:prop><d:displayname>Wrong</d:displayname></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
              <d:propstat><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname xml:lang="en"><![CDATA[Contacts <&>]]></d:displayname><cs:getctag><![CDATA[ctag-1]]></cs:getctag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
            </d:response>
            <d:response>
              <d:href>${teamHref}</d:href>
              <d:propstat><d:prop><d:displayname xml:lang="en"/><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><cs:getctag>&#65;</cs:getctag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
            </d:response>
            <d:response>
              <d:href>${entitiesHref}</d:href>
              <d:propstat><d:prop><d:resourcetype><card:addressbook/></d:resourcetype><d:displayname>&#65; &#x110000;</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
            </d:response>`),
        );
      }
      return undefined;
    };
    const connector = await openCardConnector(config);
    const books = await connector.listAddressBooks();
    expect(books.find((book) => book.href === bookHref)).toEqual({
      href: bookHref,
      name: "Contacts <&>",
      ctag: "ctag-1",
    });
    expect(books.find((book) => book.href === teamHref)).toEqual({
      href: teamHref,
      name: teamHref,
      ctag: "A",
    });
    expect(books.find((book) => book.href === entitiesHref)?.name).toBe("A &#x110000;");
  });

  test("reads the response href from outside propstat and sync tokens from CDATA", async () => {
    const { config, server } = setup();
    server.intercept = ({ req }) => {
      if (req.method !== "REPORT") return undefined;
      return xmlResponse(
        multistatus(`
          <d:response>
            <d:propstat><d:prop><d:getetag>"ada-1"</d:getetag><d:x><d:href>/wrong/</d:href></d:x></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
            <d:href>${adaHref}</d:href>
            <d:status>HTTP/1.1 200 OK</d:status>
          </d:response>
          <d:sync-token><![CDATA[http://sabre.io/ns/sync/8]]></d:sync-token>`),
      );
    };
    const connector = await openCardConnector(config);
    const changes = await connector.fetchChanges(bookHref, null);
    expect(changes.syncToken).toBe("http://sabre.io/ns/sync/8");
    expect(changes.changes.map((change) => change.href)).toEqual([adaHref]);
    expect(changes.changes[0]?.type === "put" && changes.changes[0].contact.displayName).toBe(
      "Ada Lovelace",
    );
  });

  test("follows a truncated sync-collection across pages and keeps the final token", async () => {
    const { config, server } = setup();
    server.intercept = ({ req, body }) => {
      if (req.method !== "REPORT") return undefined;
      if (body.includes("http://sabre.io/ns/sync/page-1")) {
        return xmlResponse(
          multistatus(`
            <d:response><d:href>${graceHref}</d:href><d:propstat><d:prop><d:getetag>"grace-1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
            <d:sync-token>final-token</d:sync-token>`),
        );
      }
      return xmlResponse(
        multistatus(`
          <d:response><d:href>${bookHref}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status><d:error><d:number-of-matches-within-limits/></d:error></d:response>
          <d:response><d:href>${adaHref}</d:href><d:propstat><d:prop><d:getetag>"ada-1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:sync-token>http://sabre.io/ns/sync/page-1</d:sync-token>`),
      );
    };
    const connector = await openCardConnector(config);
    const changes = await connector.fetchChanges(bookHref, null);
    expect(changes.reset).toBe(true);
    expect(changes.syncToken).toBe("final-token");
    expect(changes.changes.map((change) => [change.type, change.href]).sort()).toEqual(
      [
        ["put", adaHref],
        ["put", graceHref],
      ].sort(),
    );
    expect(server.requests.filter((request) => request.method === "REPORT")).toHaveLength(2);
  });

  test("refuses a truncated sync response whose token does not advance", async () => {
    const { config, server } = setup();
    server.intercept = ({ req }) => {
      if (req.method !== "REPORT") return undefined;
      return xmlResponse(
        multistatus(`
          <d:response><d:href>${bookHref}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status><d:error><d:number-of-matches-within-limits/></d:error></d:response>
          <d:sync-token>stuck-token</d:sync-token>`),
      );
    };
    const connector = await openCardConnector(config);
    const error = await connector.fetchChanges(bookHref, null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CardDavError);
    expect((error as CardDavError).message).toMatch(/without advancing/);
    expect(server.requests.filter((request) => request.method === "REPORT")).toHaveLength(2);
  });

  test("keeps the ETag from the GET when it changed after the REPORT", async () => {
    const { config, server } = setup();
    let mutated = false;
    server.intercept = ({ req, url }) => {
      if (req.method === "GET" && url.pathname === adaHref && !mutated) {
        mutated = true;
        server.updateContact(
          bookHref,
          adaHref,
          contactVCard("ada-lovelace", "Ada King", "ada@example.ch"),
        );
      }
      return undefined;
    };
    const connector = await openCardConnector(config);
    const changes = await connector.fetchChanges(bookHref, null);
    const ada = changes.changes.find((change) => change.href === adaHref);
    expect(ada?.type).toBe("put");
    if (ada?.type === "put") {
      expect(ada.etag).toBe('"etag-2"');
      expect(ada.contact.etag).toBe('"etag-2"');
      expect(ada.contact.displayName).toBe("Ada King");
    }
  });

  test("aborts a stalled request after the configured timeout", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector({ ...config, timeoutMs: 50 });
    server.intercept = async ({ req }) => {
      if (req.method === "GET") {
        await Bun.sleep(300);
        return new Response(contactVCard("ada-lovelace", "Ada Lovelace", "ada@example.ch"), {
          status: 200,
          headers: { "Content-Type": "text/vcard", ETag: '"slow"' },
        });
      }
      return undefined;
    };
    const started = Date.now();
    const error = await connector.fetchContact(adaHref).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(250);
  });

  test("rejects a response that exceeds the configured size cap", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector({ ...config, maxResponseBytes: 8192 });
    server.intercept = ({ req, url }) => {
      if (req.method === "GET" && url.pathname === adaHref) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("x".repeat(9000)));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/vcard", ETag: '"big"' },
        });
      }
      return undefined;
    };
    const error = await connector.fetchContact(adaHref).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CardDavError);
    expect((error as CardDavError).message).toContain("exceeded 8192 bytes");
  });

  test("skips the collection href in sync results", async () => {
    const { config, server } = setup();
    server.intercept = ({ req }) => {
      if (req.method !== "REPORT") return undefined;
      return xmlResponse(
        multistatus(`
          <d:response><d:href>${bookHref}</d:href><d:propstat><d:prop><d:getetag>"book"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>${adaHref}</d:href><d:propstat><d:prop><d:getetag>"ada-1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:sync-token>tok-1</d:sync-token>`),
      );
    };
    const connector = await openCardConnector(config);
    const changes = await connector.fetchChanges(bookHref, null);
    expect(changes.changes.map((change) => change.href)).toEqual([adaHref]);
    expect(
      server.requests.filter((request) => request.method === "GET").map((request) => request.path),
    ).toEqual([adaHref]);
  });

  test("rejects HTML or non-vCard contact responses", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector(config);
    server.intercept = ({ req }) => {
      if (req.method !== "GET") return undefined;
      return new Response("<html>login</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    };
    const wrongType = await connector.fetchContact(adaHref).catch((e: unknown) => e);
    expect(wrongType).toBeInstanceOf(CardDavError);
    expect((wrongType as CardDavError).message).toContain("unexpected content type");

    server.intercept = ({ req }) => {
      if (req.method !== "GET") return undefined;
      return new Response("<html>login</html>", {
        status: 200,
        headers: { "Content-Type": "text/vcard; charset=utf-8" },
      });
    };
    const invalidVCard = await connector.fetchContact(adaHref).catch((e: unknown) => e);
    expect(invalidVCard).toBeInstanceOf(CardDavError);
    expect((invalidVCard as CardDavError).message).toContain("valid vCard");
  });

  test("rejects cross-origin and non-HTTP discovered URLs", async () => {
    const { config, server } = setup();
    server.intercept = ({ req }) => {
      if (req.method !== "PROPFIND") return undefined;
      return xmlResponse(
        multistatus(
          `<d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>https://evil.example/principals/x/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ),
      );
    };
    const crossOrigin = await openCardConnector(config).catch((e: unknown) => e);
    expect(crossOrigin).toBeInstanceOf(CardDavError);
    expect((crossOrigin as CardDavError).message).toMatch(/cross-origin/);

    const second = setup();
    second.server.intercept = ({ req, url }) => {
      if (req.method !== "PROPFIND") return undefined;
      if (url.pathname === "/") {
        return xmlResponse(
          multistatus(
            `<d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/principals/AB12345/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
          ),
        );
      }
      return xmlResponse(
        multistatus(
          `<d:response><d:href>/principals/AB12345/</d:href><d:propstat><d:prop><d:addressbook-home-set><d:href>file:///etc/passwd</d:href></d:addressbook-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ),
      );
    };
    const nonHttp = await openCardConnector(second.config).catch((e: unknown) => e);
    expect(nonHttp).toBeInstanceOf(CardDavError);
    expect((nonHttp as CardDavError).message).toMatch(/non-HTTP/);
  });

  test("creates contacts in an address book whose href has a query string", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector(config);
    const created = await connector.createContact(
      `${bookHref}?v=1`,
      { displayName: "Query Contact" },
      "query-contact",
    );
    expect(created.href).toBe("/addressbooks/AB12345/contacts/query-contact.vcf?v=1");
    expect(server.requests.some((request) => request.path.endsWith("/query-contact.vcf"))).toBe(
      true,
    );
  });

  test("follows a 303 See Other as a bodyless GET without Content-Type", async () => {
    const { config, server } = setup();
    let redirected = false;
    server.intercept = ({ req }) => {
      if (req.method === "PUT" && !redirected) {
        redirected = true;
        return new Response(null, { status: 303, headers: { Location: adaHref } });
      }
      return undefined;
    };
    const connector = await openCardConnector(config);
    await connector.createContact(bookHref, { displayName: "Redirected" }, "redirected");
    const putIndex = server.requests.findIndex((request) => request.method === "PUT");
    const followed = server.requests.slice(putIndex + 1).find((request) => request.method === "GET");
    expect(followed?.path).toBe(adaHref);
    expect(followed?.headers["content-type"]).toBeUndefined();
    expect(followed?.body).toBe("");
  });

  test("refuses cross-origin redirects", async () => {
    const { config, server } = setup();
    server.intercept = ({ req }) => {
      if (req.method !== "PROPFIND") return undefined;
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/" },
      });
    };
    const error = await openCardConnector(config).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CardDavError);
    expect((error as CardDavError).message).toMatch(/cross-origin redirect/);
  });

  test("preconditions every update and delete, fetching the ETag when omitted", async () => {
    const { config, server } = setup();
    const connector = await openCardConnector(config);
    await connector.updateContact(adaHref, { notes: "No etag supplied" });
    const put = server.requests.filter((request) => request.method === "PUT").at(-1)!;
    expect(put.headers["if-match"]).toBe('"ada-1"');
    expect((await connector.fetchContact(adaHref))?.notes).toBe("No etag supplied");

    const stale = await connector.deleteContact(adaHref, '"stale-etag"').catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(CardDavError);
    expect((stale as CardDavError).status).toBe(412);
    expect(await connector.fetchContact(adaHref)).not.toBeNull();

    await connector.deleteContact(graceHref);
    const del = server.requests.filter((request) => request.method === "DELETE").at(-1)!;
    expect(del.headers["if-match"]).toBe('"grace-1"');
    expect(await connector.fetchContact(graceHref)).toBeNull();
  });
});
