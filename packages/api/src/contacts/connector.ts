import type { CardProvider } from "@atlas/db/schema/contacts";
import { XMLParser } from "fast-xml-parser";

import { mergeVCard, parseVCard, toVCard, type ContactDraft, type ParsedVCard } from "./vcard";

export type CardConnectionConfig = {
  serverUrl: string;
  auth: { user: string; pass: string };
  timeoutMs?: number;
  maxResponseBytes?: number;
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

const XML_HEADER = '<?xml version="1.0" encoding="utf-8"?>';
const PROPFIND_NS =
  ' xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/"';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_XML_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_VCARD_BYTES = 1024 * 1024;
const MAX_SYNC_PAGES = 100;

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

type XmlRecord = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  htmlEntities: true,
  isArray: (_name, path) =>
    path === "multistatus.response" || path === "multistatus.response.propstat",
});

const asArray = <T>(value: T | T[] | undefined | null): T[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

const asRecord = (value: unknown): XmlRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as XmlRecord)
    : {};

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = textOf(item);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  const text = asRecord(value)["#text"];
  if (typeof text === "string" || typeof text === "number") return String(text);
  return undefined;
}

function parseXml(xml: string): XmlRecord {
  try {
    return asRecord(parser.parse(xml) as unknown);
  } catch {
    return {};
  }
}

function parseStatus(value: string | undefined): number | undefined {
  const match = /HTTP\/\d\.\d\s+(\d{3})/.exec(value ?? "");
  return match ? Number(match[1]) : undefined;
}

function normalizeHref(baseUrl: string, value: string): string {
  const base = new URL(baseUrl);
  const url = new URL(value, base);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CardDavError("CardDAV refused a non-HTTP URL");
  }
  if (url.origin !== base.origin) {
    throw new CardDavError("CardDAV refused a cross-origin URL");
  }
  return `${url.pathname}${url.search}`;
}

type DavProps = {
  displayName?: string;
  isAddressBook: boolean;
  ctag?: string;
  etag?: string;
  currentUserPrincipal?: string;
  addressbookHomeSet?: string;
};

type DavResponse = {
  href: string;
  status?: number;
  props: DavProps;
  truncated: boolean;
};

function parseProps(propValue: unknown, requestUrl: string): DavProps {
  const prop = asRecord(propValue);
  const props: DavProps = { isAddressBook: false };
  const displayName = textOf(prop.displayname);
  if (displayName !== undefined) props.displayName = displayName;
  const resourceTypes = asArray(prop.resourcetype).map(asRecord);
  props.isAddressBook = resourceTypes.some((type) => "addressbook" in type);
  const ctag = textOf(prop.getctag);
  if (ctag !== undefined) props.ctag = ctag;
  const etag = textOf(prop.getetag);
  if (etag !== undefined) props.etag = etag;
  const principal = prop["current-user-principal"];
  if (principal !== undefined) {
    const href = textOf(asRecord(principal).href);
    if (href) props.currentUserPrincipal = normalizeHref(requestUrl, href);
  }
  const home = prop["addressbook-home-set"];
  if (home !== undefined) {
    const href = textOf(asRecord(home).href);
    if (href) props.addressbookHomeSet = normalizeHref(requestUrl, href);
  }
  return props;
}

type Multistatus = { responses: DavResponse[]; syncToken?: string };

function parseMultistatus(xml: string, requestUrl: string): Multistatus {
  const multistatus = asRecord(parseXml(xml).multistatus);
  const responses: DavResponse[] = [];
  for (const raw of asArray(multistatus.response)) {
    const response = asRecord(raw);
    const hrefRaw = textOf(response.href);
    if (!hrefRaw) throw new CardDavError("CardDAV response is missing an href");
    const props: DavProps = { isAddressBook: false };
    for (const rawPropstat of asArray(response.propstat)) {
      const propstat = asRecord(rawPropstat);
      const status = parseStatus(textOf(propstat.status)) ?? 200;
      if (status < 200 || status >= 300) continue;
      Object.assign(props, parseProps(propstat.prop, requestUrl));
    }
    const status = parseStatus(textOf(response.status));
    const error = asRecord(response.error);
    const truncated =
      status === 507 || "number-of-matches-within-limits" in error;
    responses.push({
      href: normalizeHref(requestUrl, hrefRaw),
      status,
      props,
      truncated,
    });
  }
  const rawToken = textOf(multistatus["sync-token"]);
  const syncToken = rawToken?.trim() || undefined;
  return { responses, ...(syncToken ? { syncToken } : {}) };
}

type ErrorInfo = { message?: string; validSyncToken: boolean };

function parseError(xml: string): ErrorInfo {
  const error = asRecord(parseXml(xml).error);
  const rawMessage = textOf(error.message);
  const message = rawMessage?.trim();
  return {
    ...(message ? { message: message.slice(0, 200) } : {}),
    validSyncToken: "valid-sync-token" in error,
  };
}

type HttpResult = { status: number; headers: Headers; text: string };

function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const match = /charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? "");
  const charset = match?.[1]?.trim() || "utf-8";
  try {
    return new TextDecoder(charset as ConstructorParameters<typeof TextDecoder>[0]).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new CardDavError(`CardDAV response exceeded ${maxBytes} bytes`);
    }
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new CardDavError(`CardDAV response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeBody(bytes, response.headers.get("content-type"));
}

/** Opens a CardDAV session and discovers the principal and address book home. */
export async function openCardConnector(config: CardConnectionConfig): Promise<CardConnector> {
  const root = new URL(config.serverUrl);
  if (root.protocol !== "https:" && root.protocol !== "http:") {
    throw new CardDavError("CardDAV server URL must use http or https");
  }
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  const base = root.href;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const xmlMaxBytes = config.maxResponseBytes ?? DEFAULT_MAX_XML_BYTES;
  const vcardMaxBytes = config.maxResponseBytes ?? DEFAULT_MAX_VCARD_BYTES;
  const authorization = `Basic ${Buffer.from(
    `${config.auth.user}:${config.auth.pass}`,
    "utf8",
  ).toString("base64")}`;

  async function request(
    method: string,
    href: string,
    options: { body?: string; headers?: Record<string, string>; maxBytes?: number } = {},
  ): Promise<HttpResult> {
    let url = new URL(href, base);
    let requestMethod = method;
    let body = options.body;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await fetch(url, {
        method: requestMethod,
        headers: { Authorization: authorization, ...headers },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          await response.body?.cancel().catch(() => {});
          throw new CardDavError(
            `CardDAV redirect without Location (HTTP ${response.status})`,
            response.status,
          );
        }
        const next = new URL(location, url);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          await response.body?.cancel().catch(() => {});
          throw new CardDavError("CardDAV refused a non-HTTP redirect");
        }
        if (next.origin !== root.origin) {
          await response.body?.cancel().catch(() => {});
          throw new CardDavError("CardDAV refused a cross-origin redirect");
        }
        await response.body?.cancel().catch(() => {});
        if (response.status === 303) {
          requestMethod = "GET";
          body = undefined;
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === "content-type") delete headers[key];
          }
        }
        url = next;
        continue;
      }
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        throw new CardDavAuthError(401);
      }
      const text = await readLimited(response, options.maxBytes ?? xmlMaxBytes);
      return { status: response.status, headers: response.headers, text };
    }
    throw new CardDavError("CardDAV server redirected too many times");
  }

  function assertStatus(result: HttpResult, allowed: number[], action: string): void {
    if (allowed.includes(result.status)) return;
    const detail = parseError(result.text).message;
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
    return parseMultistatus(result.text, new URL(href, base).href).responses;
  }

  const principalResponses = await propfind(base, "0", "<d:current-user-principal/>");
  const principalHref = principalResponses[0]?.props.currentUserPrincipal;
  if (!principalHref) {
    throw new CardDavError("CardDAV server did not return a current-user-principal");
  }

  const homeSetResponses = await propfind(principalHref, "0", "<d:addressbook-home-set/>");
  const homeSetHref = homeSetResponses[0]?.props.addressbookHomeSet;
  if (!homeSetHref) {
    throw new CardDavError("CardDAV server did not return an addressbook-home-set");
  }

  async function fetchContact(href: string): Promise<ContactCard | null> {
    const normalized = normalizeHref(base, href);
    const result = await request("GET", normalized, {
      headers: { Accept: "text/vcard, text/x-vcard" },
      maxBytes: vcardMaxBytes,
    });
    if (result.status === 404 || result.status === 410) return null;
    assertStatus(result, [200], "Fetching a contact");
    const contentType = result.headers.get("content-type");
    if (contentType && !/vcard/i.test(contentType)) {
      throw new CardDavError(
        `CardDAV contact response has unexpected content type ${contentType}`,
        result.status,
      );
    }
    const vcard = result.text;
    let parsed: ParsedVCard;
    try {
      parsed = parseVCard(vcard);
    } catch (error) {
      throw new CardDavError(`CardDAV contact is not a valid vCard: ${cardErrorMessage(error)}`);
    }
    return {
      ...parsed,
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
      for (const response of responses) {
        if (response.status !== undefined && (response.status < 200 || response.status >= 300)) {
          continue;
        }
        if (!response.props.isAddressBook) continue;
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
      const normalizedBook = normalizeHref(base, addressBookHref);
      let reset = syncToken === null;
      let token: string | null = syncToken;
      let result = await syncReport(addressBookHref, token);
      if (result.status === 403 && token !== null && parseError(result.text).validSyncToken) {
        reset = true;
        token = null;
        result = await syncReport(addressBookHref, null);
      }
      assertStatus(result, [207], "Fetching contact changes");
      const requestUrl = new URL(addressBookHref, base).href;
      const bookKey = normalizedBook.replace(/\/+(\?|$)/, "$1");
      const changes: CardChange[] = [];
      let finalToken = "";
      for (let page = 0; ; page++) {
        if (page >= MAX_SYNC_PAGES) {
          throw new CardDavError("CardDAV sync response was truncated too many times");
        }
        const parsed = parseMultistatus(result.text, requestUrl);
        if (!parsed.syncToken) {
          throw new CardDavError("CardDAV sync response did not include a sync-token");
        }
        let truncated = false;
        for (const response of parsed.responses) {
          if (response.truncated) {
            truncated = true;
            continue;
          }
          if (response.href.replace(/\/+(\?|$)/, "$1") === bookKey) continue;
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
          const etag = contact.etag ?? response.props.etag;
          if (etag) contact.etag = etag;
          changes.push({ type: "put", href: response.href, etag, contact });
        }
        finalToken = parsed.syncToken;
        if (!truncated) break;
        if (parsed.syncToken === token) {
          throw new CardDavError("CardDAV sync response was truncated without advancing the token");
        }
        token = parsed.syncToken;
        result = await syncReport(addressBookHref, token);
        assertStatus(result, [207], "Fetching contact changes");
      }
      return { changes, syncToken: finalToken, reset };
    },

    fetchContact,

    async createContact(addressBookHref, draft, uid) {
      const normalizedBook = normalizeHref(base, addressBookHref);
      const contactUid = uid ?? draft.uid ?? crypto.randomUUID();
      const bookUrl = new URL(normalizedBook, base);
      const prefix = bookUrl.pathname.endsWith("/") ? bookUrl.pathname : `${bookUrl.pathname}/`;
      const href = `${prefix}${encodeURIComponent(contactUid)}.vcf${bookUrl.search}`;
      return putContact(href, toVCard(draft, contactUid), { "If-None-Match": "*" });
    },

    async updateContact(href, draft, etag) {
      const normalized = normalizeHref(base, href);
      const existing = await fetchContact(normalized);
      if (!existing) throw new CardDavError("Contact not found", 404);
      const uid = draft.uid ?? existing.uid ?? crypto.randomUUID();
      const precondition = etag ?? existing.etag;
      if (!precondition) {
        throw new CardDavError("CardDAV server did not provide an ETag for the contact");
      }
      return putContact(normalized, mergeVCard(existing.vcard, draft, uid), {
        "If-Match": precondition,
      });
    },

    async deleteContact(href, etag) {
      const normalized = normalizeHref(base, href);
      let precondition = etag;
      if (!precondition) {
        const existing = await fetchContact(normalized);
        if (!existing) return;
        if (!existing.etag) {
          throw new CardDavError("CardDAV server did not provide an ETag for the contact");
        }
        precondition = existing.etag;
      }
      const result = await request("DELETE", normalized, {
        headers: { "If-Match": precondition },
      });
      if (result.status === 404 || result.status === 410) return;
      assertStatus(result, [200, 204], "Deleting a contact");
    },

    async close() {},
  };
}
