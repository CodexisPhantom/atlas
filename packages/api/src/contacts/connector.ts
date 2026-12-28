import type { CardProvider } from "@atlas/db/schema/contacts";

import { parseVCard, toVCard, type ContactDraft, type ParsedVCard } from "./vcard";

export type CardConnectionConfig = {
  serverUrl: string;
  auth: { user: string; pass: string };
};

/** Infomaniak CardDAV uses Basic auth with an app password. Google CardDAV requires OAuth 2.0. */
export const cardPresets: Record<CardProvider, { serverUrl: string }> = {
  infomaniak: { serverUrl: "https://sync.infomaniak.com/" },
};

export type AddressBook = { href: string; name: string; ctag?: string };

export type ContactCard = ParsedVCard & {
  href: string;
  etag?: string;
  vcard: string;
};

export type CardChange =
  | { type: "put"; href: string; etag?: string; contact: ContactCard }
  | { type: "delete"; href: string };

export type CardChanges = {
  changes: CardChange[];
  syncToken: string;
  /** True when the whole address book was listed instead of a delta. */
  reset: boolean;
};

export interface CardConnector {
  listAddressBooks(): Promise<AddressBook[]>;
  fetchChanges(addressBookHref: string, syncToken: string | null): Promise<CardChanges>;
  fetchContact(href: string): Promise<ContactCard | null>;
  createContact(addressBookHref: string, draft: ContactDraft, uid?: string): Promise<ContactCard>;
  updateContact(href: string, draft: ContactDraft, etag?: string): Promise<ContactCard>;
  deleteContact(href: string, etag?: string): Promise<void>;
  close(): Promise<void>;
}

export class CardDavError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CardDavError";
  }
}

export class CardDavAuthError extends CardDavError {
  constructor(status = 401) {
    super(`CardDAV authentication failed (HTTP ${status})`, status);
    this.name = "CardDavAuthError";
  }
}

export function isAuthError(error: unknown): boolean {
  return (
    error instanceof CardDavAuthError || (error instanceof CardDavError && error.status === 401)
  );
}

export function cardErrorMessage(error: unknown): string {
  const e = error as { message?: string; cause?: unknown } | null;
  if (e?.message?.startsWith("Failed query:") && e.cause instanceof Error) return e.cause.message;
  return e?.message ?? String(error);
}

const TAG_PREFIX = "(?:[A-Za-z_][\\w.-]*:)?";
const XML_HEADER = '<?xml version="1.0" encoding="utf-8"?>';
const PROPFIND_NS =
  ' xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/"';

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const decodeXml = (value: string): string =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

function elementContents(xml: string, name: string): string[] {
  const re = new RegExp(
    `<${TAG_PREFIX}${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${TAG_PREFIX}${name}\\s*>`,
    "gi",
  );
  return Array.from(xml.matchAll(re), (match) => match[1]!);
}

function elementContent(xml: string, name: string): string | undefined {
  return elementContents(xml, name)[0];
}

function elementText(xml: string, name: string): string | undefined {
  const content = elementContent(xml, name);
  return content === undefined ? undefined : decodeXml(content.replace(/<[^>]+>/g, "").trim());
}

function stripElements(xml: string, name: string): string {
  return xml.replace(
    new RegExp(`<${TAG_PREFIX}${name}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${TAG_PREFIX}${name}\\s*>`, "gi"),
    "",
  );
}

function parseStatus(value: string | undefined): number | undefined {
  const match = /HTTP\/\d\.\d\s+(\d{3})/.exec(value ?? "");
  return match ? Number(match[1]) : undefined;
}

function normalizeHref(baseUrl: string, value: string): string {
  const url = new URL(value, baseUrl);
  return `${url.pathname}${url.search}`;
}

type DavProps = {
  displayName?: string;
  resourceType?: string;
  ctag?: string;
  etag?: string;
  currentUserPrincipal?: string;
  addressbookHomeSet?: string;
};

type DavResponse = { href: string; status?: number; props: DavProps };

function parseProps(propXml: string, requestUrl: string): DavProps {
  const props: DavProps = {};
  const displayName = elementText(propXml, "displayname");
  if (displayName !== undefined) props.displayName = displayName;
  const resourceType = elementContent(propXml, "resourcetype");
  if (resourceType !== undefined) props.resourceType = resourceType;
  const ctag = elementText(propXml, "getctag");
  if (ctag !== undefined) props.ctag = ctag;
  const etag = elementText(propXml, "getetag");
  if (etag !== undefined) props.etag = etag;
  const principal = elementContent(propXml, "current-user-principal");
  if (principal !== undefined) {
    const href = elementText(principal, "href");
    if (href) props.currentUserPrincipal = normalizeHref(requestUrl, href);
  }
  const home = elementContent(propXml, "addressbook-home-set");
  if (home !== undefined) {
    const href = elementText(home, "href");
    if (href) props.addressbookHomeSet = normalizeHref(requestUrl, href);
  }
  return props;
}

function parseMultistatus(xml: string, requestUrl: string): DavResponse[] {
  return elementContents(xml, "response").map((block) => {
    const hrefRaw = elementText(block, "href");
    if (!hrefRaw) throw new CardDavError("CardDAV response is missing an href");
    const props: DavProps = {};
    for (const propstat of elementContents(block, "propstat")) {
      const status = parseStatus(elementText(propstat, "status")) ?? 200;
      if (status < 200 || status >= 300) continue;
      const propXml = elementContent(propstat, "prop");
      if (propXml) Object.assign(props, parseProps(propXml, requestUrl));
    }
    const status = parseStatus(elementText(stripElements(block, "propstat"), "status"));
    return { href: normalizeHref(requestUrl, hrefRaw), status, props };
  });
}

type HttpResult = { status: number; headers: Headers; text: string };

function errorDetail(xml: string): string | undefined {
  const message = elementText(xml, "message");
  return message ? message.slice(0, 200) : undefined;
}

/** Opens a CardDAV session and discovers the principal and address book home. */
export async function openCardConnector(config: CardConnectionConfig): Promise<CardConnector> {
  const root = new URL(config.serverUrl);
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  const base = root.href;
  const authorization = `Basic ${Buffer.from(
    `${config.auth.user}:${config.auth.pass}`,
    "utf8",
  ).toString("base64")}`;

  async function request(
    method: string,
    href: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<HttpResult> {
    let url = new URL(href, base);
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await fetch(url, {
        method,
        headers: { Authorization: authorization, ...options.headers },
        body: options.body,
        redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          throw new CardDavError(
            `CardDAV redirect without Location (HTTP ${response.status})`,
            response.status,
          );
        }
        const next = new URL(location, url);
        if (next.origin !== root.origin) {
          throw new CardDavError("CardDAV refused a cross-origin redirect");
        }
        url = next;
        continue;
      }
      if (response.status === 401) throw new CardDavAuthError(401);
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    }
    throw new CardDavError("CardDAV server redirected too many times");
  }

  function assertStatus(result: HttpResult, allowed: number[], action: string): void {
    if (allowed.includes(result.status)) return;
    const detail = errorDetail(result.text);
    throw new CardDavError(
      `${action} failed with HTTP ${result.status}${detail ? `: ${detail}` : ""}`,
      result.status,
    );
  }

  async function propfind(href: string, depth: "0" | "1", props: string): Promise<DavResponse[]> {
    const result = await request("PROPFIND", href, {
      headers: { Depth: depth, "Content-Type": "application/xml; charset=utf-8" },
      body: `${XML_HEADER}<d:propfind${PROPFIND_NS}><d:prop>${props}</d:prop></d:propfind>`,
    });
    assertStatus(result, [200, 207], "CardDAV PROPFIND");
    return parseMultistatus(result.text, new URL(href, base).href);
  }

  const principalResponses = await propfind(base, "0", "<d:current-user-principal/>");
  const principalHref = principalResponses[0]?.props.currentUserPrincipal;
  if (!principalHref) {
    throw new CardDavError("CardDAV server did not return a current-user-principal");
  }

  const principalResponses2 = await propfind(principalHref, "0", "<d:addressbook-home-set/>");
  const homeSetHref = principalResponses2[0]?.props.addressbookHomeSet;
  if (!homeSetHref) {
    throw new CardDavError("CardDAV server did not return an addressbook-home-set");
  }

  async function fetchContact(href: string): Promise<ContactCard | null> {
    const normalized = normalizeHref(base, href);
    const result = await request("GET", normalized, {
      headers: { Accept: "text/vcard, text/x-vcard" },
    });
    if (result.status === 404 || result.status === 410) return null;
    assertStatus(result, [200], "Fetching a contact");
    const vcard = result.text;
    return {
      ...parseVCard(vcard),
      href: normalized,
      etag: result.headers.get("etag") ?? undefined,
      vcard,
    };
  }

  async function syncReport(
    addressBookHref: string,
    syncToken: string | null,
  ): Promise<HttpResult> {
    const body = `${XML_HEADER}<d:sync-collection xmlns:d="DAV:"><d:sync-token>${
      syncToken === null ? "" : escapeXml(syncToken)
    }</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
    return request("REPORT", addressBookHref, {
      headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
      body,
    });
  }

  async function putContact(
    href: string,
    vcard: string,
    extraHeaders: Record<string, string>,
  ): Promise<ContactCard> {
    const normalized = normalizeHref(base, href);
    const result = await request("PUT", normalized, {
      headers: { "Content-Type": "text/vcard; charset=utf-8", ...extraHeaders },
      body: vcard,
    });
    assertStatus(result, [200, 201, 204], "Saving a contact");
    return {
      ...parseVCard(vcard),
      href: normalized,
      etag: result.headers.get("etag") ?? undefined,
      vcard,
    };
  }

  return {
    async listAddressBooks() {
      const responses = await propfind(
        homeSetHref,
        "1",
        "<d:resourcetype/><d:displayname/><cs:getctag/>",
      );
      const books: AddressBook[] = [];
      const addressbookTag = new RegExp(`<${TAG_PREFIX}addressbook(?:\\s|/|>)`, "i");
      for (const response of responses) {
        if (response.status !== undefined && (response.status < 200 || response.status >= 300)) {
          continue;
        }
        if (!response.props.resourceType || !addressbookTag.test(response.props.resourceType)) {
          continue;
        }
        const book: AddressBook = {
          href: response.href,
          name: response.props.displayName?.trim() || response.href,
        };
        if (response.props.ctag) book.ctag = response.props.ctag;
        books.push(book);
      }
      return books;
    },

    async fetchChanges(addressBookHref, syncToken) {
      let reset = syncToken === null;
      let result = await syncReport(addressBookHref, syncToken);
      if (result.status === 403 && syncToken !== null && /valid-sync-token/i.test(result.text)) {
        reset = true;
        result = await syncReport(addressBookHref, null);
      }
      assertStatus(result, [207], "Fetching contact changes");
      const requestUrl = new URL(addressBookHref, base).href;
      const responses = parseMultistatus(result.text, requestUrl);
      const newToken = elementText(stripElements(result.text, "response"), "sync-token");
      if (!newToken) throw new CardDavError("CardDAV sync response did not include a sync-token");
      const changes: CardChange[] = [];
      for (const response of responses) {
        const status = response.status;
        if (status === 404 || status === 410) {
          changes.push({ type: "delete", href: response.href });
          continue;
        }
        if (status !== undefined && (status < 200 || status >= 300)) continue;
        const contact = await fetchContact(response.href);
        if (!contact) {
          changes.push({ type: "delete", href: response.href });
          continue;
        }
        const etag = response.props.etag ?? contact.etag;
        if (etag) contact.etag = etag;
        changes.push({ type: "put", href: response.href, etag, contact });
      }
      return { changes, syncToken: newToken, reset };
    },

    fetchContact,

    async createContact(addressBookHref, draft, uid) {
      const normalizedBook = normalizeHref(base, addressBookHref);
      const contactUid = uid ?? draft.uid ?? crypto.randomUUID();
      const prefix = normalizedBook.endsWith("/") ? normalizedBook : `${normalizedBook}/`;
      const href = `${prefix}${encodeURIComponent(contactUid)}.vcf`;
      return putContact(href, toVCard(draft, contactUid), { "If-None-Match": "*" });
    },

    async updateContact(href, draft, etag) {
      const normalized = normalizeHref(base, href);
      let uid = draft.uid;
      if (!uid) {
        const existing = await fetchContact(normalized);
        if (!existing) throw new CardDavError("Contact not found", 404);
        uid = existing.uid ?? crypto.randomUUID();
      }
      const headers: Record<string, string> = {};
      if (etag) headers["If-Match"] = etag;
      return putContact(normalized, toVCard(draft, uid), headers);
    },

    async deleteContact(href, etag) {
      const normalized = normalizeHref(base, href);
      const headers: Record<string, string> = {};
      if (etag) headers["If-Match"] = etag;
      const result = await request("DELETE", normalized, { headers });
      if (result.status === 404 || result.status === 410) return;
      assertStatus(result, [200, 204], "Deleting a contact");
    },

    async close() {},
  };
}
