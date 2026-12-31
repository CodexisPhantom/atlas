import type { Database } from "@atlas/db";
import { contacts } from "@atlas/db/schema/contacts";
import { proposals } from "@atlas/db/schema/proposals";
import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { mockAudit } from "evlog";
import { randomBytes } from "node:crypto";

import { decide, executeProposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { createChatTools, type Tool } from "../chat/tools";
import { createMailAccount } from "../mail/accounts";
import { createTestDb } from "../test-db";
import { createCardAccount } from "./accounts";
import { openCardConnector, type CardConnectionConfig } from "./connector";
import { listContacts } from "./directory";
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

async function setup(userId = "u1") {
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
  });
  const sync = () => syncCardAccount(db, key, account.id, userId, open);
  return { db, server, fixture, config, account, open, registry, sync };
}

let calls = 0;
function toolMap(db: Database, registry: CapabilityRegistry, userId = "u1") {
  const tools = createChatTools({ db, userId, sessionId: "s1", registry });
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
    expect(executed.changes?.after).toMatchObject({
      result: { id: result.id, displayName: "Marie Dupont" },
    });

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
    expect(
      await db.select().from(contacts).where(eq(contacts.id, row!.id)),
    ).toHaveLength(0);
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
    const [stored] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.id, proposal.id));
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
});
