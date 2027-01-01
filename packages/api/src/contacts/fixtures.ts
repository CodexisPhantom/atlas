/**
 * Hand-written CardDAV fixtures for Infomaniak's SabreDAV server. They follow the
 * CardDAV discovery, PROPFIND, sync-collection REPORT and vCard responses described in
 * RFC 6352 and RFC 6578. They are not recorded from a live server: no live Infomaniak
 * account was available. Tests run them on a local HTTP server.
 */
import type { CardProvider } from "@atlas/db/schema/contacts";

export type FixtureContact = { href: string; vcard: string; etag: string };
export type FixtureAddressBook = {
  href: string;
  name: string;
  contacts: FixtureContact[];
};
export type CardDavFixture = {
  principalHref: string;
  homeSetHref: string;
  addressBooks: FixtureAddressBook[];
};

const vcard = (lines: string[]): string => `${lines.join("\r\n")}\r\n`;

export const cardDavFixtures: Record<CardProvider, CardDavFixture> = {
  infomaniak: {
    principalHref: "/principals/AB12345/",
    homeSetHref: "/addressbooks/AB12345/",
    addressBooks: [
      {
        href: "/addressbooks/AB12345/contacts/",
        name: "Contacts",
        contacts: [
          {
            href: "/addressbooks/AB12345/contacts/ada-lovelace.vcf",
            etag: '"ada-1"',
            vcard: vcard([
              "BEGIN:VCARD",
              "VERSION:3.0",
              "UID:ada-lovelace",
              "FN:Ada Lovelace",
              "N:Lovelace;Ada;;;",
              "EMAIL;TYPE=INTERNET,WORK:ada@example.ch",
              "TEL;TYPE=CELL:+41 79 555 01 01",
              "ORG:Analytical Engines",
              "NOTE:First programmer",
              "END:VCARD",
            ]),
          },
          {
            href: "/addressbooks/AB12345/contacts/grace-hopper.vcf",
            etag: '"grace-1"',
            vcard: vcard([
              "BEGIN:VCARD",
              "VERSION:3.0",
              "UID:grace-hopper",
              "FN:Grace Hopper",
              "N:Hopper;Grace;;;",
              "EMAIL;TYPE=WORK:grace@example.ch",
              "ORG:US Navy",
              "END:VCARD",
            ]),
          },
        ],
      },
      {
        href: "/addressbooks/AB12345/team/",
        name: "Team",
        contacts: [
          {
            href: "/addressbooks/AB12345/team/linus.vcf",
            etag: '"linus-1"',
            vcard: vcard([
              "BEGIN:VCARD",
              "VERSION:3.0",
              "UID:linus",
              "FN:Linus Torvalds",
              "N:Torvalds;Linus;;;",
              "EMAIL;TYPE=INTERNET:linus@example.ch",
              "END:VCARD",
            ]),
          },
        ],
      },
    ],
  },
};

export const cloneCardFixture = (provider: CardProvider): CardDavFixture =>
  structuredClone(cardDavFixtures[provider]);

export type FakeServer = { port: number; stop(): void };

export type FakeCardDavRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};

export type FakeCardDavIntercept = (input: {
  req: Request;
  url: URL;
  body: string;
}) => Response | undefined | Promise<Response | undefined>;

export type FakeCardDav = FakeServer & {
  requests: FakeCardDavRequest[];
  intercept?: FakeCardDavIntercept;
  addContact(addressBookHref: string, href: string, vcard: string): string;
  updateContact(addressBookHref: string, href: string, vcard: string): string;
  removeContact(addressBookHref: string, href: string): void;
  removeAddressBook(addressBookHref: string): void;
};

type BookState = {
  href: string;
  name: string;
  seq: number;
  contacts: Map<string, { vcard: string; etag: string }>;
  changes: { seq: number; href: string; kind: "put" | "delete" }[];
};

const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const xmlHeaders = { "Content-Type": "application/xml; charset=utf-8" };

function errorXml(exception: string, message: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:exception>${escapeXml(exception)}</s:exception><s:message>${escapeXml(message)}</s:message></d:error>`;
}

function multistatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/">${responses.join("")}</d:multistatus>`;
}

function propstat(prop: string): string {
  return `<d:propstat><d:prop>${prop}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
}

function syncTokenOf(seq: number): string {
  return `http://sabre.io/ns/sync/${seq}`;
}

/**
 * Runs an Infomaniak-like CardDAV server. Basic auth accepts only the given credentials,
 * returns 401 otherwise. Mutations advance a sync token and are visible to the next REPORT.
 */
export function startFakeCardDav(
  fixture: CardDavFixture,
  credentials: { user: string; pass: string },
): FakeCardDav {
  const requests: FakeCardDavRequest[] = [];
  const books: BookState[] = fixture.addressBooks.map((book) => ({
    href: book.href,
    name: book.name,
    seq: 1,
    contacts: new Map(
      book.contacts.map((contact) => [contact.href, { vcard: contact.vcard, etag: contact.etag }]),
    ),
    changes: [],
  }));

  const expectedAuth = `Basic ${Buffer.from(
    `${credentials.user}:${credentials.pass}`,
    "utf8",
  ).toString("base64")}`;

  const findBook = (href: string): BookState | undefined =>
    books.find((book) => book.href === href);
  const bookForContact = (href: string): BookState | undefined =>
    books
      .filter((book) => href.startsWith(book.href) && href.length > book.href.length)
      .sort((a, b) => b.href.length - a.href.length)[0];

  function bumpContact(book: BookState, href: string, body: string): string {
    book.seq++;
    const etag = `"etag-${book.seq}"`;
    book.contacts.set(href, { vcard: body, etag });
    book.changes.push({ seq: book.seq, href, kind: "put" });
    return etag;
  }

  function dropContact(book: BookState, href: string): void {
    book.seq++;
    book.contacts.delete(href);
    book.changes.push({ seq: book.seq, href, kind: "delete" });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      requests.push({ method: req.method, path, headers, body });
      if (req.headers.get("authorization") !== expectedAuth) {
        return new Response(
          errorXml("Sabre\\DAV\\Exception\\NotAuthenticated", "Username or password was incorrect"),
          {
            status: 401,
            headers: {
              ...xmlHeaders,
              "WWW-Authenticate": 'Basic realm="sabre/dav", charset="UTF-8"',
            },
          },
        );
      }
      const intercepted = await api.intercept?.({ req, url, body });
      if (intercepted) return intercepted;
      const depth = req.headers.get("depth") ?? "0";

      if (req.method === "PROPFIND") {
        if (path === "/" && depth === "0") {
          return new Response(
            multistatus([
              `<d:response><d:href>/</d:href>${propstat(
                `<d:current-user-principal><d:href>${escapeXml(fixture.principalHref)}</d:href></d:current-user-principal>`,
              )}</d:response>`,
            ]),
            { status: 207, headers: xmlHeaders },
          );
        }
        if (path === fixture.principalHref) {
          return new Response(
            multistatus([
              `<d:response><d:href>${escapeXml(fixture.principalHref)}</d:href>${propstat(
                `<d:addressbook-home-set><d:href>${escapeXml(fixture.homeSetHref)}</d:href></d:addressbook-home-set>`,
              )}</d:response>`,
            ]),
            { status: 207, headers: xmlHeaders },
          );
        }
        if (path === fixture.homeSetHref && depth === "1") {
          return new Response(
            multistatus(
              books.map(
                (book) =>
                  `<d:response><d:href>${escapeXml(book.href)}</d:href>${propstat(
                    `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>${escapeXml(book.name)}</d:displayname><cs:getctag>ctag-${book.seq}</cs:getctag>`,
                  )}</d:response>`,
              ),
            ),
            { status: 207, headers: xmlHeaders },
          );
        }
        const book = findBook(path);
        if (book) {
          return new Response(
            multistatus([
              `<d:response><d:href>${escapeXml(book.href)}</d:href>${propstat(
                `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>${escapeXml(book.name)}</d:displayname><cs:getctag>ctag-${book.seq}</cs:getctag>`,
              )}</d:response>`,
            ]),
            { status: 207, headers: xmlHeaders },
          );
        }
        return new Response(errorXml("Sabre\\DAV\\Exception\\NotFound", "File not found"), {
          status: 404,
          headers: xmlHeaders,
        });
      }

      if (req.method === "REPORT") {
        const book = findBook(path);
        if (!book) {
          return new Response(errorXml("Sabre\\DAV\\Exception\\NotFound", "File not found"), {
            status: 404,
            headers: xmlHeaders,
          });
        }
        const tokenMatch = /<(?:\w+:)?sync-token[^>]*>([\s\S]*?)<\/(?:\w+:)?sync-token>/i.exec(
          body,
        );
        const rawToken = tokenMatch ? tokenMatch[1]!.trim() : "";
        let since = 0;
        if (rawToken !== "") {
          const match = /\/(\d+)$/.exec(rawToken);
          const parsed = match ? Number(match[1]) : NaN;
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > book.seq) {
            return new Response(
              `<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>`,
              { status: 403, headers: xmlHeaders },
            );
          }
          since = parsed;
        }

        const entries: { href: string; kind: "put" | "delete" | "deleted"; etag?: string }[] = [];
        if (rawToken === "") {
          for (const [href, contact] of book.contacts) {
            entries.push({ href, kind: "put", etag: contact.etag });
          }
        } else if (since < book.seq) {
          const latest = new Map<string, "put" | "delete">();
          for (const change of book.changes) {
            if (change.seq > since) latest.set(change.href, change.kind);
          }
          for (const [href, kind] of latest) {
            const contact = book.contacts.get(href);
            if (kind === "put" && contact) entries.push({ href, kind: "put", etag: contact.etag });
            else entries.push({ href, kind: "delete" });
          }
        }

        const responses = entries.map((entry) =>
          entry.kind === "put"
            ? `<d:response><d:href>${escapeXml(entry.href)}</d:href>${propstat(
                `<d:getetag>${escapeXml(entry.etag ?? "")}</d:getetag>`,
              )}</d:response>`
            : `<d:response><d:href>${escapeXml(entry.href)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`,
        );
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join(
          "",
        )}<d:sync-token>${syncTokenOf(book.seq)}</d:sync-token></d:multistatus>`;
        return new Response(xml, { status: 207, headers: xmlHeaders });
      }

      if (req.method === "GET") {
        const book = bookForContact(path);
        const contact = book?.contacts.get(path);
        if (!book || !contact) {
          return new Response(errorXml("Sabre\\DAV\\Exception\\NotFound", "File not found"), {
            status: 404,
            headers: xmlHeaders,
          });
        }
        return new Response(contact.vcard, {
          status: 200,
          headers: { "Content-Type": "text/vcard; charset=utf-8", ETag: contact.etag },
        });
      }

      if (req.method === "PUT") {
        const book = bookForContact(path);
        if (!book) {
          return new Response(errorXml("Sabre\\DAV\\Exception\\Conflict", "No address book"), {
            status: 409,
            headers: xmlHeaders,
          });
        }
        const existing = book.contacts.get(path);
        const ifNoneMatch = req.headers.get("if-none-match");
        const ifMatch = req.headers.get("if-match");
        if (ifNoneMatch === "*" && existing) {
          return new Response(
            errorXml("Sabre\\DAV\\Exception\\PreconditionFailed", "Already exists"),
            {
              status: 412,
              headers: xmlHeaders,
            },
          );
        }
        if (ifMatch && ifMatch !== "*" && existing?.etag !== ifMatch) {
          return new Response(
            errorXml("Sabre\\DAV\\Exception\\PreconditionFailed", "ETag mismatch"),
            {
              status: 412,
              headers: xmlHeaders,
            },
          );
        }
        if (ifMatch && !existing) {
          return new Response(
            errorXml("Sabre\\DAV\\Exception\\PreconditionFailed", "ETag mismatch"),
            {
              status: 412,
              headers: xmlHeaders,
            },
          );
        }
        const etag = bumpContact(book, path, body);
        return new Response(null, {
          status: existing ? 204 : 201,
          headers: { ETag: etag },
        });
      }

      if (req.method === "DELETE") {
        const book = bookForContact(path);
        const existing = book?.contacts.get(path);
        if (!book || !existing) {
          return new Response(errorXml("Sabre\\DAV\\Exception\\NotFound", "File not found"), {
            status: 404,
            headers: xmlHeaders,
          });
        }
        const ifMatch = req.headers.get("if-match");
        if (ifMatch && ifMatch !== "*" && existing.etag !== ifMatch) {
          return new Response(
            errorXml("Sabre\\DAV\\Exception\\PreconditionFailed", "ETag mismatch"),
            {
              status: 412,
              headers: xmlHeaders,
            },
          );
        }
        dropContact(book, path);
        return new Response(null, { status: 204 });
      }

      return new Response("Method not allowed", { status: 405 });
    },
  });

  const api: FakeCardDav = {
    port: server.port!,
    stop: () => server.stop(true),
    requests,
    addContact(addressBookHref, href, body) {
      const book = findBook(addressBookHref);
      if (!book) throw new Error(`Unknown address book ${addressBookHref}`);
      return bumpContact(book, href, body);
    },
    updateContact(addressBookHref, href, body) {
      const book = findBook(addressBookHref);
      if (!book) throw new Error(`Unknown address book ${addressBookHref}`);
      if (!book.contacts.has(href)) throw new Error(`Unknown contact ${href}`);
      return bumpContact(book, href, body);
    },
    removeContact(addressBookHref, href) {
      const book = findBook(addressBookHref);
      if (!book) throw new Error(`Unknown address book ${addressBookHref}`);
      if (!book.contacts.has(href)) throw new Error(`Unknown contact ${href}`);
      dropContact(book, href);
    },
    removeAddressBook(addressBookHref) {
      const index = books.findIndex((book) => book.href === addressBookHref);
      if (index < 0) throw new Error(`Unknown address book ${addressBookHref}`);
      books.splice(index, 1);
    },
  };
  return api;
}
