import type { AIProvider, ChatMessage, StreamEvent } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { mailMessages, mailThreads } from "@atlas/db/schema/mail";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mockAudit } from "evlog";

import { decide, executeProposal } from "../approvals/service";
import { CapabilityRegistry } from "../capabilities/registry";
import { createTestDb } from "../test-db";
import { createMailAccount } from "./accounts";
import { createMailCapability } from "./capability";
import { openMailConnector, type MailConnectionConfig, type MailConnector } from "./connector";
import { draftReply } from "./draft";
import { imapFixtures, startFakeImap, startFakeSmtp, type FakeServer } from "./fixtures";
import { MailThreadNotFoundError } from "./inbox";
import { HEADERS_ONLY, type MailPrivacyConfig } from "./privacy-config";

const key = new Uint8Array(32).fill(7);
const PSEUDO: MailPrivacyConfig = { ...HEADERS_ONLY, content: "pseudonymized" };
const credentials = { user: "me@x.com", pass: "pw" };
const BODY = "Hi, call me on +41 79 123 45 67 about the invoice.\nAnn";

/** Fake model: one canned reply, every prompt recorded. */
function model(reply: string) {
  const seen: ChatMessage[][] = [];
  const ai = {
    config: {},
    async *streamChat(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
      seen.push(messages);
      yield { type: "text", delta: reply };
    },
  } as unknown as AIProvider;
  return { ai, prompt: () => seen[0]!.map((m) => m.content).join("\n") };
}

async function seed(provider: "gmail" | "infomaniak" = "gmail") {
  const db = await createTestDb("u1");
  const account = await createMailAccount(db, key, {
    userId: "u1",
    provider,
    email: "me@x.com",
    username: credentials.user,
    password: credentials.pass,
  });
  const [thread] = await db
    .insert(mailThreads)
    .values({
      accountId: account.id,
      externalId: "t",
      subject: "Invoice",
      lastMessageAt: new Date(),
    })
    .returning();
  await db.insert(mailMessages).values({
    accountId: account.id,
    threadId: thread!.id,
    externalId: "m",
    folder: "INBOX",
    uid: 1,
    uidValidity: "1",
    messageId: "<m1@x.com>",
    inReplyTo: "<m0@x.com>",
    subject: "Invoice",
    from: [{ name: "Ann Martin", address: "ann@x.com" }],
    to: [{ address: "me@x.com" }],
    cc: [],
    date: new Date("2026-11-01"),
    flags: [],
    labels: [],
    attachments: [],
    bodyText: BODY,
    snippet: BODY,
  });
  return { db, accountId: account.id, threadId: thread!.id };
}

const opts = { tone: "friendly", length: "short", privacy: HEADERS_ONLY, key } as const;

describe("draftReply", () => {
  test("files a pending send_email proposal addressed to the sender", async () => {
    const { db, accountId, threadId } = await seed();
    const m = model("  Thanks Ann, will pay.  ");
    const p = await draftReply(db, m.ai, "u1", threadId, opts);
    expect(p).toMatchObject({
      actionType: "send_email",
      actor: "user",
      status: "pending",
      summary: "Reply to Ann Martin: Re: Invoice",
    });
    expect(p.idempotencyKey).toStartWith(`send_email:${threadId}:`);
    expect(p.payload).toEqual({
      accountId,
      threadId,
      from: "me@x.com",
      to: ["ann@x.com"],
      cc: [],
      subject: "Re: Invoice",
      text: "Thanks Ann, will pay.",
      inReplyTo: "<m1@x.com>",
      references: ["<m0@x.com>", "<m1@x.com>"],
    });
    expect(m.prompt()).toContain("Tone: friendly");
    expect(m.prompt()).not.toContain("+41 79"); // headers mode: no body
  });

  test("does not double the Re: prefix and rejects a foreign thread", async () => {
    const { db, threadId } = await seed();
    await db
      .update(mailThreads)
      .set({ subject: "RE: Invoice" })
      .where(eq(mailThreads.id, threadId));
    const p = await draftReply(db, model("ok").ai, "u1", threadId, opts);
    expect(p.payload.subject).toBe("RE: Invoice");
    await expect(draftReply(db, model("ok").ai, "u2", threadId, opts)).rejects.toThrow(
      MailThreadNotFoundError,
    );
  });

  test("pseudonymized: the model sees placeholders, the proposal has real values", async () => {
    const { db, threadId } = await seed();
    const first = model("x");
    await draftReply(db, first.ai, "u1", threadId, { ...opts, privacy: PSEUDO });
    const prompt = first.prompt();
    expect(prompt).not.toContain("+41 79 123 45 67");
    expect(prompt).toContain("<PHONE_1>");

    const second = model("I will call <PHONE_1>.");
    const p = await draftReply(db, second.ai, "u1", threadId, { ...opts, privacy: PSEUDO });
    expect(p.payload.text).toBe("I will call +41 79 123 45 67.");
  });

  test("pseudonymized: an unknown placeholder creates no proposal", async () => {
    const { db, threadId } = await seed();
    await expect(
      draftReply(db, model("Call <PHONE_99>.").ai, "u1", threadId, { ...opts, privacy: PSEUDO }),
    ).rejects.toThrow("placeholder");
  });
});

describe("send_email executor", () => {
  let servers: FakeServer[] = [];
  afterEach(() => {
    for (const s of servers) s.stop();
    servers = [];
  });

  function mailExecutors(
    db: Database,
    open: (config: MailConnectionConfig) => Promise<MailConnector>,
  ) {
    return new CapabilityRegistry([
      createMailCapability({ db, encryptionKey: key, open }),
    ]).executors();
  }

  function fakeMail(provider: "gmail" | "infomaniak" = "gmail") {
    const imap = startFakeImap(imapFixtures[provider], credentials);
    const smtp = startFakeSmtp("smtp.test", credentials);
    servers.push(imap, smtp);
    const open = (config: MailConnectionConfig) =>
      openMailConnector({
        ...config,
        imap: { host: "127.0.0.1", port: imap.port, tls: "off" },
        smtp: { host: "127.0.0.1", port: smtp.port, tls: "off" },
      });
    return { imap, smtp, open };
  }

  async function approved(db: Database, threadId: string, edit?: Record<string, unknown>) {
    const p = await draftReply(db, model("Will do.").ai, "u1", threadId, opts);
    if (edit) await decide(db, p.id, "u1", { event: "edit", payload: { ...p.payload, ...edit } });
    await decide(db, p.id, "u1", { event: "approve" });
    return p;
  }

  test("sends once with a deterministic Message-ID, even when executed repeatedly", async () => {
    const { db, threadId } = await seed();
    const { smtp, open } = fakeMail();
    const executors = mailExecutors(db, open);
    const p = await approved(db, threadId);
    const runs = await Promise.all([1, 2, 3].map(() => executeProposal(db, p.id, executors)));
    await executeProposal(db, p.id, executors);
    expect(smtp.sent).toHaveLength(1);
    expect(smtp.sent[0]!.to).toEqual(["ann@x.com"]);
    expect(smtp.sent[0]!.data).toContain(`Message-ID: <${p.id}@x.com>`);
    expect(smtp.sent[0]!.data).toContain("In-Reply-To: <m1@x.com>");
    const done = runs.find((r) => r.status === "executed")!;
    expect(done.result).toEqual({
      messageId: `<${p.id}@x.com>`,
      accepted: ["ann@x.com"],
      rejected: [],
      savedToSent: false,
    });
  });

  test("the executed audit keeps the body and recipients out", async () => {
    const { db, threadId } = await seed();
    const { open } = fakeMail();
    const p = await approved(db, threadId);
    const captured = mockAudit();
    try {
      const done = await executeProposal(db, p.id, mailExecutors(db, open));
      expect(done.status).toBe("executed");
      const executed = captured.assertAudit({
        action: "atlas.PROPOSAL_EXECUTED",
        outcome: "success",
        target: { type: "proposal", id: p.id },
      });
      expect(executed.changes).toBeUndefined();
      const serialized = JSON.stringify(executed);
      expect(serialized).not.toContain("ann@x.com");
      expect(serialized).not.toContain("Will do.");
    } finally {
      captured.restore();
    }
  });

  test("Gmail files its own copy: nothing is appended to Sent", async () => {
    const { db, threadId } = await seed();
    const { imap, open } = fakeMail();
    const p = await approved(db, threadId);
    await executeProposal(db, p.id, mailExecutors(db, open));
    expect(imap.appended).toHaveLength(0);
  });

  test("other providers get the sent message appended to Sent, as sent", async () => {
    const { db, threadId } = await seed("infomaniak");
    const { imap, smtp, open } = fakeMail("infomaniak");
    const p = await approved(db, threadId);
    const done = await executeProposal(db, p.id, mailExecutors(db, open));
    expect(done.result).toMatchObject({ savedToSent: true });
    expect(imap.appended).toHaveLength(1);
    expect(imap.appended[0]).toMatchObject({ folder: "Sent", flags: ["\\Seen"] });
    expect(imap.appended[0]!.data.trimEnd()).toBe(smtp.sent[0]!.data.trimEnd());
    expect(imap.appended[0]!.data).toContain(`Message-ID: <${p.id}@x.com>`);
  });

  test("a failed send marks the proposal failed", async () => {
    const { db, threadId } = await seed();
    const open = async (): Promise<never> => {
      throw new Error("SMTP down");
    };
    const p = await approved(db, threadId);
    const done = await executeProposal(db, p.id, mailExecutors(db, open));
    expect(done).toMatchObject({ status: "failed", error: "SMTP down" });
  });

  test("an edited payload that is invalid sends nothing and fails", async () => {
    const { db, threadId } = await seed();
    const { smtp, open } = fakeMail();
    const p = await approved(db, threadId, { to: ["not-an-email"] });
    const done = await executeProposal(db, p.id, mailExecutors(db, open));
    expect(done.status).toBe("failed");
    expect(smtp.sent).toHaveLength(0);
  });

  test("a payload without an account is sent from the only enabled one", async () => {
    const { db, threadId } = await seed();
    const { smtp, open } = fakeMail();
    const p = await approved(db, threadId, { accountId: undefined, from: undefined });
    const done = await executeProposal(db, p.id, mailExecutors(db, open));
    expect(done.status).toBe("executed");
    expect(smtp.sent).toHaveLength(1);
  });

  test("an account that is not the user's is refused", async () => {
    const { db, threadId } = await seed();
    const { smtp, open } = fakeMail();
    const p = await approved(db, threadId, { accountId: "someone-elses" });
    const done = await executeProposal(db, p.id, mailExecutors(db, open));
    expect(done.status).toBe("failed");
    expect(smtp.sent).toHaveLength(0);
  });
});
