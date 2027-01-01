import type { Database } from "@atlas/db";
import { contacts } from "@atlas/db/schema/contacts";
import { proposals } from "@atlas/db/schema/proposals";
import { Vault } from "@atlas/privacy";
import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { mockAudit } from "evlog";
import { randomBytes } from "node:crypto";

import { decide, executeProposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { createMailAccount } from "../mail/accounts";
import { HEADERS_ONLY, type MailPrivacyConfig } from "../mail/privacy-config";
import { createTestDb } from "../test-db";
import { createCardAccount } from "./accounts";
import { openCardConnector, type CardConnectionConfig } from "./connector";
import { getContact, listContacts } from "./directory";
import { cloneCardFixture, startFakeCardDav, type FakeCardDav, type FakeServer } from "./fixtures";
import { syncCardAccount } from "./sync";

const key = new Uint8Array(randomBytes(32));
const password = "app-password-1234";
const username = "AB12345";

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

const PSEUDO: MailPrivacyConfig = { ...HEADERS_ONLY, content: "pseudonymized" };

async function setup(
  userId = "u1",
  options: { mailPrivacy?: MailPrivacyConfig; vault?: Vault } = {},
) {
  const db = await createTestDb(userId);
  const fixture = cloneCardFixture("infomaniak");
  const server: FakeCardDav = startFakeCardDav(fixture, { user: username, pass: password });
  servers.push(server);
  const account = await createCardAccount(db, key, {
    userId,
    provider: "infomaniak",
    username,
    password,
  });
  const config: CardConnectionConfig = {
    serverUrl: `http://127.0.0.1:${server.port}/`,
    auth: { user: username, pass: password },
  };
  const open = (input: CardConnectionConfig) => openCardConnector({ ...input, ...config });
  const registry: CapabilityRegistry = createCapabilityRegistry({
    db,
    encryptionKey: key,
    cardOpen: open,
    mailPrivacy: options.mailPrivacy,
    vault: options.vault,
  });
  const sync = () => syncCardAccount(db, key, account.id, userId, open);
  return { db, server, fixture, config, account, open, registry, sync };
}

let calls = 0;
function toolMap(
  db: Database,
  registry: CapabilityRegistry,
  userId = "u1",
  options: { mailPrivacy?: MailPrivacyConfig; vault?: Vault } = {},
) {
  const tools = createChatTools({ db, userId, sessionId: "s1", registry, ...options });
  return Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]));
}

function run(tools: Record<string, Tool>, name: string, args: Record<string, unknown>) {
  return tools[name]!.run(args, {
    id: `call-${++calls}`,
    name,
    arguments: args,
  }) as Promise<any>;
}

async function approveAndExecute(
  db: Database,
  registry: CapabilityRegistry,
  id: string,
  userId = "u1",
) {
  await decide(db, id, userId, { event: "approve" });
  return executeProposal(db, id, registry.executors());
}

describe("contact management from chat", () => {
  test("adding Marie Dupont proposes once and creates one provider contact on approval", async () => {
    const { db, server, account, registry } = await setup();
    const tools = toolMap(db, registry);

    const proposal = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    expect(proposal).toMatchObject({
      actionType: "create_contact",
      summary: 'Create contact "Marie Dupont"',
      status: "pending",
      actor: "chat",
      payload: {
        accountId: account.id,
        before: null,
        after: {
          displayName: "Marie Dupont",
          emails: [{ value: "marie@example.com" }],
          phones: [],
          notes: null,
        },
      },
    });
    expect(server.requests.some((request) => request.method === "PUT")).toBe(false);

    const captured = mockAudit();
    let done;
    try {
      done = await approveAndExecute(db, registry, proposal.id);
    } finally {
      captured.restore();
    }
    expect(done).toMatchObject({
      status: "executed",
      result: { displayName: "Marie Dupont", emails: [{ value: "marie@example.com" }] },
    });
    const result = done.result as { id: string; displayName: string };
    expect(result.id).toBeString();

    const executed = captured.assertAudit({
      action: "atlas.PROPOSAL_EXECUTED",
      outcome: "success",
      target: { type: "proposal", id: proposal.id },
    });
    expect(executed.changes?.after).toMatchObject({ result: { id: result.id } });
    expect(JSON.stringify(executed)).not.toContain("Marie Dupont");

    expect(server.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    const mirrored = await db
      .select()
      .from(contacts)
      .where(and(eq(contacts.accountId, account.id), eq(contacts.displayName, "Marie Dupont")));
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({
      firstName: null,
      emails: [{ value: "marie@example.com" }],
      phones: [],
    });

    const retry = await executeProposal(db, proposal.id, registry.executors());
    expect(retry).toMatchObject({ status: "executed", result: done.result });
    expect(server.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    expect(
      await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.accountId, account.id), eq(contacts.displayName, "Marie Dupont"))),
    ).toHaveLength(1);
  });

  test("a replayed chat tool call maps to the same proposal", async () => {
    const { db, registry } = await setup();
    const tools = toolMap(db, registry);
    const call = { id: "same-call", name: "propose_create_contact", arguments: {} };
    const args = { displayName: "Marie Dupont", emails: ["marie@example.com"] };
    const first = (await tools.propose_create_contact!.run(args, call)) as { id: string };
    const second = (await tools.propose_create_contact!.run(args, call)) as { id: string };
    expect(second.id).toBe(first.id);
  });

  test("a create needs one connected address book account when none is named", async () => {
    const db = await createTestDb("u1");
    const registry = createCapabilityRegistry({ db, encryptionKey: key });
    const tools = toolMap(db, registry);
    const noAccount = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    expect(noAccount).toEqual({ error: expect.stringContaining("No address book account") });

    await createCardAccount(db, key, {
      userId: "u1",
      provider: "infomaniak",
      username: "AB12345",
      password,
    });
    const first = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    expect(first.payload.accountId).toBeString();

    await createCardAccount(db, key, {
      userId: "u1",
      provider: "infomaniak",
      username: "CD67890",
      password,
    });
    const several = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    expect(several).toEqual({ error: expect.stringContaining("Several address book accounts") });
    const explicit = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
      accountId: first.payload.accountId,
    });
    expect(explicit.payload.accountId).toBe(first.payload.accountId);
  });

  test("an edit shows old and new values, then writes the provider and mirror", async () => {
    const { db, server, account, registry, sync, config } = await setup();
    await sync();
    const page = await listContacts(db, "u1", { query: "ada@example.ch", limit: 10 });
    const ada = page.items.find((item) => item.fromAddressBook)!;
    const tools = toolMap(db, registry);

    const proposal = await run(tools, "propose_edit_contact", {
      contactId: ada.id,
      organization: "Countess of Lovelace",
      notes: "",
    });
    expect(proposal).toMatchObject({
      actionType: "edit_contact",
      status: "pending",
      payload: {
        before: {
          displayName: "Ada Lovelace",
          organization: "Analytical Engines",
          notes: "First programmer",
        },
        after: {
          displayName: "Ada Lovelace",
          organization: "Countess of Lovelace",
          notes: null,
        },
      },
    });
    expect(registry.preview("edit_contact", proposal.payload)).toContain(
      "Before: Analytical Engines",
    );
    expect(registry.preview("edit_contact", proposal.payload)).toContain(
      "After: Countess of Lovelace",
    );

    const done = await approveAndExecute(db, registry, proposal.id);
    expect(done.status).toBe("executed");
    expect(server.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    const [row] = await db
      .select()
      .from(contacts)
      .where(eq(contacts.accountId, account.id))
      .then((rows) => rows.filter((candidate) => candidate.displayName === "Ada Lovelace"));
    expect(row).toMatchObject({ organization: "Countess of Lovelace", notes: null });

    const connector = await openCardConnector(config);
    try {
      const card = await connector.fetchContact(row!.externalId);
      expect(card?.organization).toBe("Countess of Lovelace");
      expect(card?.notes).toBeUndefined();
    } finally {
      await connector.close();
    }

    const deletion = await run(tools, "propose_delete_contact", { name: "Ada Lovelace" });
    expect(deletion).toMatchObject({
      actionType: "delete_contact",
      payload: { before: { displayName: "Ada Lovelace" }, after: null },
    });
    expect(registry.preview("delete_contact", deletion.payload)).toContain("Delete contact");
    const deleted = await approveAndExecute(db, registry, deletion.id);
    expect(deleted).toMatchObject({
      status: "executed",
      result: { id: row!.id, deleted: true },
    });
    expect(server.requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
    expect(await db.select().from(contacts).where(eq(contacts.id, row!.id))).toHaveLength(0);
    const afterDelete = await openCardConnector(config);
    try {
      expect(await afterDelete.fetchContact(row!.externalId)).toBeNull();
    } finally {
      await afterDelete.close();
    }
  });

  test("a name with several matches asks which contact, and an exact email resolves one", async () => {
    const { db, account, registry } = await setup();
    await db.insert(contacts).values([
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/dup-one.vcf",
        displayName: "Ada Lovelace",
        emails: [{ value: "ada.one@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/dup-two.vcf",
        displayName: "Ada Lovelace",
        emails: [{ value: "ada.two@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
    ]);
    const tools = toolMap(db, registry);

    const ambiguous = await run(tools, "find_contact", { query: "Ada Lovelace" });
    expect(ambiguous).toMatchObject({
      total: 2,
      ambiguous: true,
      question: expect.stringContaining("Ask the user"),
    });

    const edit = await run(tools, "propose_edit_contact", {
      name: "Ada Lovelace",
      organization: "Ambiguous Ltd",
    });
    expect(edit).toEqual({ error: expect.stringContaining("Several contacts match") });

    const exact = await run(tools, "find_contact", { query: "ada.one@example.ch" });
    expect(exact).toMatchObject({ total: 1 });
    expect(exact.ambiguous).toBeUndefined();
    expect(exact.contact).toMatchObject({
      displayName: "Ada Lovelace",
      emails: ["ada.one@example.ch"],
    });

    const deleteAmbiguous = await run(tools, "propose_delete_contact", {
      name: "Ada Lovelace",
    });
    expect(deleteAmbiguous).toEqual({ error: expect.stringContaining("Ask the user") });
  });

  test("another user's contact cannot be changed", async () => {
    const { db, account, registry } = await setup();
    const [row] = await db
      .insert(contacts)
      .values({
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/mine.vcf",
        displayName: "Mine",
        emails: [{ value: "mine@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      })
      .returning();
    const intruder = toolMap(db, registry, "u2");
    const result = await run(intruder, "propose_delete_contact", { contactId: row!.id });
    expect(result).toEqual({ error: "Contact not found." });
    const listed = await run(intruder, "find_contact", { query: "mine" });
    expect(listed).toMatchObject({ contacts: [], total: 0 });

    const own = await run(toolMap(db, registry), "propose_delete_contact", {
      contactId: row!.id,
    });
    expect(own).toMatchObject({ actionType: "delete_contact", status: "pending" });
  });

  test("mail recipients resolve a contact name and report ambiguity", async () => {
    const { db, account, registry } = await setup();
    await db.insert(contacts).values([
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/marie.vcf",
        displayName: "Marie Dupont",
        emails: [{ value: "marie@example.com" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/marie-two.vcf",
        displayName: "Marie Martin",
        emails: [{ value: "marie.martin@example.com" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
    ]);
    await createMailAccount(db, key, {
      userId: "u1",
      provider: "gmail",
      email: "me@example.com",
      password: "pw",
    });
    const tools = toolMap(db, registry);
    const proposal = await run(tools, "create_proposal", {
      actionType: "send_email",
      summary: "Email Marie",
      payload: {
        to: ["Marie Dupont"],
        subject: "Hello",
        text: "See you soon.",
      },
    });
    expect(proposal.status).toBe("pending");
    const [stored] = await db.select().from(proposals).where(eq(proposals.id, proposal.id));
    expect(stored?.payload.to).toEqual(["marie@example.com"]);

    const ambiguous = await run(tools, "create_proposal", {
      actionType: "send_email",
      summary: "Email Marie",
      payload: { to: ["Marie"], subject: "Hello", text: "See you soon." },
    });
    expect(ambiguous).toEqual({
      error: expect.stringContaining("Several contacts match"),
    });
  });

  test("pseudonymized mode masks contact tools, proposals and errors and restores real values", async () => {
    const vault = new Vault();
    const { db, registry, sync } = await setup("u1", { mailPrivacy: PSEUDO, vault });
    await sync();
    const tools = toolMap(db, registry);
    const secrets = [
      "Ada Lovelace",
      "ada@example.ch",
      "+41 79 555 01 01",
      "Analytical Engines",
      "First programmer",
    ];
    const assertMasked = (value: unknown, restored: string[]) => {
      const text = JSON.stringify(value);
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).toMatch(/<PERSON_\d+>/);
      expect(text).toMatch(/<EMAIL_\d+>/);
      const back = tools.find_contact!.restoreText!(text);
      for (const expected of restored) expect(back).toContain(expected);
    };

    const found = await run(tools, "find_contact", { query: "ada@example.ch" });
    assertMasked(found, ["Ada Lovelace", "ada@example.ch"]);
    const detail = await run(tools, "find_contact", { contactId: found.contacts[0].id });
    assertMasked(detail, ["Analytical Engines", "First programmer"]);

    const proposal = await run(tools, "propose_edit_contact", {
      name: "Ada Lovelace",
      organization: "Countess of Lovelace",
    });
    const proposalText = JSON.stringify(proposal);
    for (const secret of secrets) expect(proposalText).not.toContain(secret);
    expect(proposalText).toMatch(/<PERSON_\d+>/);
    expect(proposalText).toMatch(/<EMAIL_\d+>/);
    const restored = tools.find_contact!.restoreText!(proposalText);
    for (const expected of ["Ada Lovelace", "ada@example.ch", "Analytical Engines"]) {
      expect(restored).toContain(expected);
    }

    const [stored] = await db.select().from(proposals).where(eq(proposals.id, proposal.id));
    expect(stored?.payload).toMatchObject({
      before: {
        displayName: "Ada Lovelace",
        organization: "Analytical Engines",
        emails: [{ value: "ada@example.ch", type: "work" }],
        notes: "First programmer",
      },
      after: { organization: "Countess of Lovelace" },
    });

    await db
      .update(proposals)
      .set({
        error: "Failed with Ada Lovelace and ada@example.ch",
        result: { id: "x", displayName: "Ada Lovelace", emails: [{ value: "ada@example.ch" }] },
      })
      .where(eq(proposals.id, proposal.id));
    const fetched = await run(tools, "get_proposal", { id: proposal.id });
    const fetchedText = JSON.stringify(fetched);
    for (const secret of secrets) expect(fetchedText).not.toContain(secret);
    expect(fetchedText).toMatch(/<PERSON_\d+>/);
    expect(fetchedText).toMatch(/<EMAIL_\d+>/);
    expect(fetchedText).toContain("Action failed");

    const listed = await run(tools, "list_proposals", {});
    const listedText = JSON.stringify(listed);
    for (const secret of secrets) expect(listedText).not.toContain(secret);

    const created = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    const createdText = JSON.stringify(created);
    expect(createdText).not.toContain("Marie Dupont");
    expect(createdText).not.toContain("marie@example.com");
    expect(tools.propose_create_contact!.restoreText!(createdText)).toContain("Marie Dupont");

    await db.insert(contacts).values([
      {
        provider: "infomaniak",
        accountId: (await db.select().from(contacts).limit(1))[0]!.accountId,
        addressBook: "/books/1/",
        externalId: "/books/1/jo-one.vcf",
        displayName: "Jo March",
        emails: [{ value: "jo.one@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
      {
        provider: "infomaniak",
        accountId: (await db.select().from(contacts).limit(1))[0]!.accountId,
        addressBook: "/books/1/",
        externalId: "/books/1/jo-two.vcf",
        displayName: "Jo March",
        emails: [{ value: "jo.two@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
    ]);
    const ambiguous = await run(tools, "propose_edit_contact", {
      name: "Jo March",
      organization: "Ambiguous Ltd",
    });
    const ambiguousText = JSON.stringify(ambiguous);
    expect(ambiguousText).not.toContain("Jo March");
    expect(ambiguousText).not.toContain("jo.one@example.ch");
    expect(ambiguousText).toContain("Several contacts match");
    expect(tools.propose_edit_contact!.restoreText!(ambiguousText)).toContain("Jo March");
  });

  test("send_email recipient errors stay masked in pseudonymized mode", async () => {
    const vault = new Vault();
    const { db, account, registry } = await setup("u1", { mailPrivacy: PSEUDO, vault });
    const base = {
      provider: "infomaniak" as const,
      accountId: account.id,
      addressBook: "/books/1/",
      phones: [],
      vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
    };
    await db.insert(contacts).values([
      {
        ...base,
        externalId: "/books/1/jo-one.vcf",
        displayName: "Jo March",
        emails: [{ value: "jo.one@example.ch" }],
      },
      {
        ...base,
        externalId: "/books/1/jo-two.vcf",
        displayName: "Jo March",
        emails: [{ value: "jo.two@example.ch" }],
      },
      {
        ...base,
        externalId: "/books/1/two-emails.vcf",
        displayName: "Two Emails",
        emails: [{ value: "a@example.ch" }, { value: "b@example.ch" }],
      },
      {
        ...base,
        externalId: "/books/1/no-email.vcf",
        displayName: "No Mail",
        emails: [],
      },
    ]);
    await createMailAccount(db, key, {
      userId: "u1",
      provider: "gmail",
      email: "me@example.com",
      password: "pw",
    });
    const tools = toolMap(db, registry, "u1", { mailPrivacy: PSEUDO, vault });
    const send = (to: string[]) =>
      run(tools, "create_proposal", {
        actionType: "send_email",
        summary: "Email",
        payload: { to, subject: "Hello", text: "Hi." },
      });
    const restore = (value: unknown) => tools.find_contact!.restoreText!(JSON.stringify(value));

    const ambiguous = await send(["Jo March"]);
    const ambiguousText = JSON.stringify(ambiguous);
    expect(ambiguous).toEqual({ error: expect.stringContaining("Several contacts match") });
    for (const secret of ["Jo March", "jo.one@example.ch", "jo.two@example.ch"]) {
      expect(ambiguousText).not.toContain(secret);
    }
    expect(restore(ambiguous)).toContain("Jo March");

    const several = await send(["Two Emails"]);
    const severalText = JSON.stringify(several);
    expect(several).toEqual({ error: expect.stringContaining("several email addresses") });
    for (const secret of ["Two Emails", "a@example.ch", "b@example.ch"]) {
      expect(severalText).not.toContain(secret);
    }
    expect(restore(several)).toContain("Two Emails");

    const missing = await send(["No Mail"]);
    expect(missing).toEqual({ error: expect.stringContaining("has no email address") });
    expect(JSON.stringify(missing)).not.toContain("No Mail");
    expect(restore(missing)).toContain("No Mail");

    const unknown = await send(["Unknown Person"]);
    expect(unknown).toEqual({ error: expect.stringContaining("No contact matches") });
    expect(JSON.stringify(unknown)).not.toContain("Unknown Person");
    expect(restore(unknown)).toContain("Unknown Person");
  });

  test("create recovers from a 412 when the proposal contact already exists on the provider", async () => {
    const { db, server, account, registry } = await setup();
    const tools = toolMap(db, registry);
    const proposal = await run(tools, "propose_create_contact", {
      displayName: "Marie Dupont",
      emails: ["marie@example.com"],
    });
    server.addContact(
      "/addressbooks/AB12345/contacts/",
      `/addressbooks/AB12345/contacts/${proposal.id}.vcf`,
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `UID:${proposal.id}`,
        "FN:Marie Dupont",
        "EMAIL:marie@example.com",
        "END:VCARD",
        "",
      ].join("\r\n"),
    );
    const done = await approveAndExecute(db, registry, proposal.id);
    expect(done).toMatchObject({
      status: "executed",
      result: { displayName: "Marie Dupont", emails: [{ value: "marie@example.com" }] },
    });
    expect(server.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    expect(
      await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.accountId, account.id), eq(contacts.displayName, "Marie Dupont"))),
    ).toHaveLength(1);
  });

  test("ETag conflicts on edit and delete fail with a conflict message", async () => {
    for (const action of ["edit", "delete"] as const) {
      const { db, server, registry, sync } = await setup();
      await sync();
      const page = await listContacts(db, "u1", { query: "ada@example.ch", limit: 10 });
      const ada = page.items.find((item) => item.fromAddressBook)!;
      const tools = toolMap(db, registry);
      const proposal =
        action === "edit"
          ? await run(tools, "propose_edit_contact", {
              contactId: ada.id,
              organization: "Countess of Lovelace",
            })
          : await run(tools, "propose_delete_contact", { contactId: ada.id });
      server.updateContact(
        "/addressbooks/AB12345/contacts/",
        "/addressbooks/AB12345/contacts/ada-lovelace.vcf",
        [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "UID:ada-lovelace",
          "FN:Ada Lovelace",
          "N:Lovelace;Ada;;;",
          "EMAIL:ada@example.ch",
          "END:VCARD",
          "",
        ].join("\r\n"),
      );
      const done = await approveAndExecute(db, registry, proposal.id);
      expect(done.status).toBe("failed");
      expect(done.error).toContain("changed on the server");
    }
  });

  test("edit and delete fail when the contact changed after the proposal", async () => {
    for (const action of ["edit", "delete"] as const) {
      const { db, registry, sync } = await setup();
      await sync();
      const page = await listContacts(db, "u1", { query: "ada@example.ch", limit: 10 });
      const ada = page.items.find((item) => item.fromAddressBook)!;
      const cardId = ada.cardIds[0]!;
      const tools = toolMap(db, registry);
      const proposal =
        action === "edit"
          ? await run(tools, "propose_edit_contact", {
              contactId: ada.id,
              organization: "Countess of Lovelace",
            })
          : await run(tools, "propose_delete_contact", { contactId: ada.id });
      await db.update(contacts).set({ notes: "Changed elsewhere" }).where(eq(contacts.id, cardId));
      const done = await approveAndExecute(db, registry, proposal.id);
      expect(done.status).toBe("failed");
      expect(done.error).toContain("changed since this proposal");
    }
  });

  test("preserves a custom display name when first or last name changes", async () => {
    const { db, account, registry } = await setup();
    const [custom, combined] = await db
      .insert(contacts)
      .values([
        {
          provider: "infomaniak",
          accountId: account.id,
          addressBook: "/books/1/",
          externalId: "/books/1/custom.vcf",
          displayName: "The Countess",
          firstName: "Ada",
          lastName: "Lovelace",
          emails: [{ value: "custom@example.ch" }],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
        },
        {
          provider: "infomaniak",
          accountId: account.id,
          addressBook: "/books/1/",
          externalId: "/books/1/combined.vcf",
          displayName: "Ada Lovelace",
          firstName: "Ada",
          lastName: "Lovelace",
          emails: [{ value: "combined@example.ch" }],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
        },
      ])
      .returning();
    const tools = toolMap(db, registry);

    const preserved = await run(tools, "propose_edit_contact", {
      contactId: custom!.id,
      firstName: "Augusta",
    });
    expect(preserved.payload.after).toMatchObject({
      displayName: "The Countess",
      firstName: "Augusta",
    });

    const derived = await run(tools, "propose_edit_contact", {
      contactId: combined!.id,
      firstName: "Augusta",
    });
    expect(derived.payload.after).toMatchObject({ displayName: "Augusta Lovelace" });

    const cleared = await run(tools, "propose_edit_contact", {
      contactId: custom!.id,
      displayName: "",
    });
    expect(cleared.payload.after.displayName).toBe("Ada Lovelace");
  });

  test("a no-op edit is refused", async () => {
    const { db, registry, sync } = await setup();
    await sync();
    const page = await listContacts(db, "u1", { query: "ada@example.ch", limit: 10 });
    const ada = page.items.find((item) => item.fromAddressBook)!;
    const tools = toolMap(db, registry);
    const noop = await run(tools, "propose_edit_contact", {
      contactId: ada.id,
      organization: "Analytical Engines",
    });
    expect(noop).toEqual({ error: "No changes to save." });
  });

  test("a merged contact with several cards stays most-recent first and chat asks which card", async () => {
    const { db, account, registry } = await setup();
    const [older, newer] = await db
      .insert(contacts)
      .values([
        {
          provider: "infomaniak",
          accountId: account.id,
          addressBook: "/books/old/",
          externalId: "/books/old/multi.vcf",
          displayName: "Multi Person",
          emails: [{ value: "multi@example.ch" }],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          provider: "infomaniak",
          accountId: account.id,
          addressBook: "/books/new/",
          externalId: "/books/new/multi.vcf",
          displayName: "Multi Person",
          emails: [{ value: "multi@example.ch" }],
          phones: [],
          vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
          updatedAt: new Date("2026-06-01T00:00:00Z"),
        },
      ])
      .returning();
    const page = await listContacts(db, "u1", { query: "multi@example.ch", limit: 10 });
    expect(page.items[0]!.cardIds).toEqual([newer!.id, older!.id]);
    const detail = await getContact(db, "u1", page.items[0]!.id);
    expect(detail.cards.map((card) => card.id)).toEqual([newer!.id, older!.id]);

    const tools = toolMap(db, registry);
    for (const tool of ["propose_edit_contact", "propose_delete_contact"] as const) {
      const result = await run(tools, tool, {
        name: "Multi Person",
        ...(tool === "propose_edit_contact" ? { organization: "New Org" } : {}),
      });
      expect(result).toEqual({ error: expect.stringContaining("several address book entries") });
      expect(result.error).toContain(older!.id);
      expect(result.error).toContain(newer!.id);
    }
    const explicit = await run(tools, "propose_edit_contact", {
      contactId: older!.id,
      organization: "Old book only",
    });
    expect(explicit.payload).toMatchObject({ cardId: older!.id });
  });

  test("a contact with several email addresses asks which one to use", async () => {
    const { db, account, registry } = await setup();
    await db.insert(contacts).values([
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/two-emails.vcf",
        displayName: "Two Emails",
        emails: [{ value: "a@example.ch" }, { value: "b@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/cc.vcf",
        displayName: "Copy Person",
        emails: [{ value: "copy@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
    ]);
    await createMailAccount(db, key, {
      userId: "u1",
      provider: "gmail",
      email: "me@example.com",
      password: "pw",
    });
    const tools = toolMap(db, registry);
    const several = await run(tools, "create_proposal", {
      actionType: "send_email",
      summary: "Email Two Emails",
      payload: { to: ["Two Emails"], subject: "Hello", text: "Hi." },
    });
    expect(several).toEqual({ error: expect.stringContaining("several email addresses") });

    const copied = await run(tools, "create_proposal", {
      actionType: "send_email",
      summary: "Email Copy Person",
      payload: {
        to: ["other@example.com"],
        cc: ["Copy Person"],
        subject: "Hello",
        text: "Hi.",
      },
    });
    expect(copied.status).toBe("pending");
    const [stored] = await db.select().from(proposals).where(eq(proposals.id, copied.id));
    expect(stored?.payload.cc).toEqual(["copy@example.ch"]);
  });

  test("resolves an exact name across more than 20 matches", async () => {
    const { db, account, registry } = await setup();
    const many = Array.from({ length: 25 }, (_, index) => ({
      provider: "infomaniak" as const,
      accountId: account.id,
      addressBook: "/books/1/",
      externalId: `/books/1/person-${index}.vcf`,
      displayName: `Person ${String(index).padStart(2, "0")}`,
      organization: "Zed Exact",
      emails: [{ value: `person-${index}@example.ch` }],
      phones: [],
      vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
    }));
    await db.insert(contacts).values([
      ...many,
      {
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/zed.vcf",
        displayName: "Zed Exact",
        emails: [{ value: "zed@example.ch" }],
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      },
    ]);
    const tools = toolMap(db, registry);
    const edit = await run(tools, "propose_edit_contact", {
      name: "Zed Exact",
      organization: "Resolved Ltd",
    });
    expect(edit.status).toBe("pending");
    expect(edit.payload.after.displayName).toBe("Zed Exact");
    expect(edit.payload.before.emails).toEqual([{ value: "zed@example.ch" }]);
  });

  test("synced contacts exceeding write limits can still be edited and deleted", async () => {
    const { db, account, registry } = await setup();
    const longName = "Long Name ".repeat(80).trim();
    const longNotes = "N".repeat(10_050);
    const [row] = await db
      .insert(contacts)
      .values({
        provider: "infomaniak",
        accountId: account.id,
        addressBook: "/books/1/",
        externalId: "/books/1/long.vcf",
        displayName: longName,
        notes: longNotes,
        emails: Array.from({ length: 55 }, (_, index) => ({
          value: `person-${index}@example.ch`,
        })),
        phones: [],
        vcard: "BEGIN:VCARD\r\nEND:VCARD\r\n",
      })
      .returning();
    const tools = toolMap(db, registry);
    const edit = await run(tools, "propose_edit_contact", {
      contactId: row!.id,
      organization: "Short Org",
    });
    expect(edit.status).toBe("pending");
    expect(edit.payload.before.displayName).toBe(longName);
    expect(edit.payload.after).toMatchObject({
      displayName: longName,
      organization: "Short Org",
      notes: longNotes,
    });
    expect(edit.payload.after.emails).toHaveLength(55);
    const deletion = await run(tools, "propose_delete_contact", { contactId: row!.id });
    expect(deletion.status).toBe("pending");
  });

  test("keeps same-value email and phone entries with distinct types and rejects invalid types", async () => {
    const { db, registry } = await setup();
    const tools = toolMap(db, registry);
    const kept = await run(tools, "propose_create_contact", {
      displayName: "Typed Person",
      emails: [
        { value: "typed@example.com", type: "work" },
        { value: "typed@example.com", type: "home" },
      ],
      phones: [
        { value: "+41 79 555 01 01", type: "cell" },
        { value: "+41 79 555 01 01", type: "work" },
      ],
    });
    expect(kept.payload.after.emails).toEqual([
      { value: "typed@example.com", type: "work" },
      { value: "typed@example.com", type: "home" },
    ]);
    expect(kept.payload.after.phones).toHaveLength(2);
    const invalid = await run(tools, "propose_create_contact", {
      displayName: "Bad Type",
      emails: [{ value: "bad@example.com", type: "work phone" }],
    });
    expect(invalid).toEqual({ error: expect.stringContaining("letters, numbers and hyphens") });
  });
});
