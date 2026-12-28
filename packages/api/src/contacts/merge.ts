import type { ContactEmail, ContactPhone } from "@atlas/db/schema/contacts";
import { createHash } from "node:crypto";

/** One address-book card projected from the CardDAV mirror. */
export type DirectoryCard = {
  id: string;
  accountId: string;
  addressBook: string;
  externalId: string;
  uid: string | null;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  organization: string | null;
  emails: ContactEmail[];
  phones: ContactPhone[];
  notes: string | null;
  updatedAt: Date;
};

/** One address seen in mail headers, with its latest display name and date. */
export type MailAddress = {
  email: string;
  name: string | null;
  lastAt: Date | null;
};

export type DirectoryPerson = {
  id: string;
  displayName: string;
  firstName: string | null;
  lastName: string | null;
  organization: string | null;
  notes: string | null;
  phones: ContactPhone[];
  emails: string[];
  fromAddressBook: boolean;
  fromMail: boolean;
  lastInteractionAt: Date | null;
  cards: DirectoryCard[];
  matchNames: string[];
};

export type PossibleMatch = {
  id: string;
  displayName: string;
  email: string | null;
};

export const normalizeEmail = (value: string | null | undefined): string =>
  (value ?? "")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();

export const foldName = (value: string | null | undefined): string =>
  (value ?? "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const looksLikeEmail = (value: string): boolean => value.includes("@");

const cleanLabel = (value: string | null | undefined): string | null => {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text || looksLikeEmail(text)) return null;
  return text;
};

const cardEmails = (card: DirectoryCard): string[] => [
  ...new Set(card.emails.map((field) => normalizeEmail(field.value)).filter(Boolean)),
];

const cardLabel = (card: DirectoryCard): string | null =>
  cleanLabel(card.displayName) ??
  cleanLabel([card.firstName, card.lastName].filter(Boolean).join(" "));

const mailPersonId = (email: string): string =>
  `mail-${createHash("sha256").update(email).digest("hex").slice(0, 24)}`;

const mostRecentFirst = (a: DirectoryCard, b: DirectoryCard): number =>
  b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id);

const uniquePhones = (cards: DirectoryCard[]): ContactPhone[] => {
  const seen = new Set<string>();
  const phones: ContactPhone[] = [];
  for (const card of cards) {
    for (const phone of card.phones) {
      const value = phone.value.trim();
      if (!value) continue;
      const key = `${phone.type ?? ""}\u0000${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      phones.push(phone.type ? { value, type: phone.type } : { value });
    }
  }
  return phones;
};

type Cluster = {
  cards: DirectoryCard[];
  emails: Set<string>;
  mailNames: { email: string; name: string; lastAt: Date | null }[];
  lastMailAt: Date | null;
  hasMail: boolean;
};

function addMailToCluster(cluster: Cluster, address: MailAddress, email: string): void {
  cluster.hasMail = true;
  if (address.lastAt && (!cluster.lastMailAt || address.lastAt > cluster.lastMailAt)) {
    cluster.lastMailAt = address.lastAt;
  }
  const name = cleanLabel(address.name);
  if (name) cluster.mailNames.push({ email, name, lastAt: address.lastAt });
}

const bestMailName = (cluster: Cluster): string | null => {
  const sorted = cluster.mailNames.toSorted((a, b) => {
    const byDate = (b.lastAt?.getTime() ?? 0) - (a.lastAt?.getTime() ?? 0);
    return byDate || a.email.localeCompare(b.email);
  });
  return sorted[0]?.name ?? null;
};

const matchNamesOf = (cluster: Cluster, displayName: string): string[] => {
  const names = new Set<string>();
  const add = (value: string | null | undefined) => {
    const folded = foldName(value);
    if (folded && !folded.includes("@")) names.add(folded);
  };
  for (const card of cluster.cards) {
    add(card.displayName);
    add([card.firstName, card.lastName].filter(Boolean).join(" "));
  }
  for (const mail of cluster.mailNames) add(mail.name);
  add(displayName);
  return [...names];
};

/**
 * Picks the canonical display name and details for a cluster. Cards sorted newest
 * first so an edited address-book entry wins over an older duplicate.
 */
function personFromCluster(cluster: Cluster, id: string): DirectoryPerson {
  const cards = cluster.cards.toSorted(mostRecentFirst);
  const cardDisplayName =
    cards.map(cardLabel).find((label): label is string => label !== null) ?? null;
  const emails = [...cluster.emails].toSorted();
  const mailName = bestMailName(cluster);
  const displayName = cardDisplayName ?? mailName ?? emails[0] ?? "Unnamed contact";
  const firstCard = (pick: (card: DirectoryCard) => string | null): string | null => {
    for (const card of cards) {
      const value = pick(card)?.trim();
      if (value) return value;
    }
    return null;
  };
  return {
    id,
    displayName,
    firstName: firstCard((card) => card.firstName),
    lastName: firstCard((card) => card.lastName),
    organization: firstCard((card) => card.organization),
    notes: firstCard((card) => card.notes),
    phones: uniquePhones(cards),
    emails,
    fromAddressBook: cards.length > 0,
    fromMail: cluster.hasMail,
    lastInteractionAt: cluster.lastMailAt,
    cards,
    matchNames: matchNamesOf(cluster, displayName),
  };
}

function normalizeMailAddresses(mail: MailAddress[], own: Set<string>): Map<string, MailAddress> {
  const byEmail = new Map<string, MailAddress>();
  for (const row of mail) {
    const email = normalizeEmail(row.email);
    if (!email || own.has(email)) continue;
    const lastAt = row.lastAt ? new Date(row.lastAt) : null;
    const name = row.name?.replace(/\s+/g, " ").trim() || null;
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, { email, name, lastAt });
      continue;
    }
    const newerName =
      name && (!existing.name || (lastAt?.getTime() ?? 0) >= (existing.lastAt?.getTime() ?? 0))
        ? name
        : existing.name;
    const latest =
      lastAt && (!existing.lastAt || lastAt > existing.lastAt) ? lastAt : existing.lastAt;
    byEmail.set(email, { email, name: newerName, lastAt: latest });
  }
  return byEmail;
}

/**
 * Builds one person per cluster of address-book cards and mail addresses. Emails
 * shared by cards or matching a card address are merged. Names alone never merge.
 * Same-name people with different addresses stay separate for possibleMatches.
 */
export function mergeDirectory(
  cards: DirectoryCard[],
  mail: MailAddress[],
  ownEmails: Iterable<string> = [],
): DirectoryPerson[] {
  const own = new Set([...ownEmails].map(normalizeEmail).filter(Boolean));
  const mailByEmail = normalizeMailAddresses(mail, own);

  const parent = cards.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let current = index;
    while (parent[current] !== current) {
      const next = parent[current]!;
      parent[current] = root;
      current = next;
    }
    return root;
  };
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[Math.max(rootA, rootB)] = Math.min(rootA, rootB);
  };

  const emailCard = new Map<string, number>();
  cards.forEach((card, index) => {
    for (const email of cardEmails(card)) {
      const previous = emailCard.get(email);
      if (previous === undefined) emailCard.set(email, index);
      else union(previous, index);
    }
  });

  const clusters = new Map<number, Cluster>();
  cards.forEach((card, index) => {
    const root = find(index);
    let cluster = clusters.get(root);
    if (!cluster) {
      cluster = { cards: [], emails: new Set(), mailNames: [], lastMailAt: null, hasMail: false };
      clusters.set(root, cluster);
    }
    cluster.cards.push(card);
    for (const email of cardEmails(card)) cluster.emails.add(email);
  });

  const mailOnly = new Map<string, Cluster>();
  for (const [email, address] of mailByEmail) {
    const cardIndex = emailCard.get(email);
    if (cardIndex !== undefined) {
      const cluster = clusters.get(find(cardIndex));
      if (cluster) addMailToCluster(cluster, address, email);
      continue;
    }
    const cluster: Cluster = {
      cards: [],
      emails: new Set([email]),
      mailNames: [],
      lastMailAt: null,
      hasMail: false,
    };
    addMailToCluster(cluster, address, email);
    mailOnly.set(email, cluster);
  }

  const people: DirectoryPerson[] = [];
  for (const cluster of clusters.values()) {
    const anchor = cluster.cards.toSorted((a, b) => a.id.localeCompare(b.id))[0]!;
    people.push(personFromCluster(cluster, `card-${anchor.id}`));
  }
  for (const [email, cluster] of mailOnly) {
    people.push(personFromCluster(cluster, mailPersonId(email)));
  }
  return people;
}

/** Same-name people with disjoint emails: shown as suggestions, never merged. */
export function possibleMatches(people: DirectoryPerson[]): Map<string, PossibleMatch[]> {
  const byName = new Map<string, DirectoryPerson[]>();
  for (const person of people) {
    for (const name of person.matchNames) {
      const bucket = byName.get(name);
      if (bucket) bucket.push(person);
      else byName.set(name, [person]);
    }
  }
  const emailsById = new Map(people.map((person) => [person.id, new Set(person.emails)]));
  const result = new Map<string, PossibleMatch[]>();
  for (const person of people) {
    const ownEmails = emailsById.get(person.id)!;
    const candidates = new Map<string, DirectoryPerson>();
    for (const name of person.matchNames) {
      for (const other of byName.get(name) ?? []) {
        if (other.id === person.id) continue;
        const otherEmails = emailsById.get(other.id)!;
        if ([...otherEmails].some((email) => ownEmails.has(email))) continue;
        candidates.set(other.id, other);
      }
    }
    if (candidates.size === 0) continue;
    result.set(
      person.id,
      [...candidates.values()]
        .toSorted(
          (a, b) =>
            foldName(a.displayName).localeCompare(foldName(b.displayName)) ||
            a.id.localeCompare(b.id),
        )
        .map((other) => ({
          id: other.id,
          displayName: other.displayName,
          email: other.emails[0] ?? null,
        })),
    );
  }
  return result;
}

export function matchesQuery(person: DirectoryPerson, query: string): boolean {
  const tokens = foldName(query).split(" ").filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = foldName(
    [
      person.displayName,
      person.firstName,
      person.lastName,
      person.organization,
      person.notes,
      ...person.emails,
      ...person.phones.map((phone) => phone.value),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return tokens.every((token) => haystack.includes(token));
}
