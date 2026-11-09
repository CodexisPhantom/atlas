import { mailProviders } from "@atlas/db/schema/mail";
import { afterEach, describe, expect, test } from "bun:test";

import {
  isAuthError,
  mailErrorMessage,
  openMailConnector,
  type MailConnectionConfig,
} from "./connector";
import { imapFixtures, startFakeImap, startFakeSmtp, type FakeServer } from "./fixtures";

const credentials = { user: "ada@example.com", pass: "app-password-1234" };

let servers: FakeServer[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

function setup(provider: (typeof mailProviders)[number], pass = credentials.pass) {
  const fixture = imapFixtures[provider];
  const imap = startFakeImap(fixture, credentials);
  const smtp = startFakeSmtp(`smtp.${provider}.test`, credentials);
  servers.push(imap, smtp);
  const config: MailConnectionConfig = {
    imap: { host: "127.0.0.1", port: imap.port, tls: "off" },
    smtp: { host: "127.0.0.1", port: smtp.port, tls: "off" },
    auth: { user: credentials.user, pass },
  };
  return { fixture, smtp, config };
}

for (const provider of mailProviders) {
  describe(`IMAP/SMTP connector against ${provider} fixtures`, () => {
    test("lists folders", async () => {
      const { fixture, config } = setup(provider);
      const connector = await openMailConnector(config);
      try {
        const folders = await connector.listFolders();
        expect(folders.map((f) => f.path).sort()).toEqual(
          fixture.folders.map((f) => f.path).sort(),
        );
        expect(folders.find((f) => f.specialUse === "\\Sent")).toBeDefined();
      } finally {
        await connector.close();
      }
    });

    test("fetches headers, then only changes since the cursor", async () => {
      const { fixture, config } = setup(provider);
      const connector = await openMailConnector(config);
      try {
        const first = await connector.fetchChanges("INBOX", null);
        expect(first.reset).toBe(true);
        expect(first.messages.map((m) => m.uid)).toEqual(fixture.messages.map((m) => m.uid));
        const [oldest, newest] = fixture.messages as [
          (typeof fixture.messages)[0],
          (typeof fixture.messages)[0],
        ];
        expect(first.messages[0]).toMatchObject({
          subject: oldest.subject,
          messageId: oldest.messageId,
          from: [{ name: oldest.from[0], address: oldest.from[1] }],
          flags: oldest.flags,
          date: new Date(oldest.date).toISOString(),
          // Gmail only: X-GM-LABELS and X-GM-THRID.
          labels: oldest.labels ?? [],
          threadId: oldest.threadId,
        });
        expect(first.cursor).toEqual({
          uidValidity: String(fixture.uidValidity),
          lastUid: newest.uid,
          highestModseq: String(newest.modseq),
        });

        // Nothing changed since the cursor.
        const again = await connector.fetchChanges("INBOX", first.cursor);
        expect(again.reset).toBe(false);
        expect(again.messages).toEqual([]);

        // CONDSTORE: only messages modified after the stored modseq.
        const since = await connector.fetchChanges("INBOX", {
          ...first.cursor,
          highestModseq: String(oldest.modseq),
        });
        expect(since.messages.map((m) => m.uid)).toEqual([newest.uid]);

        // Without a modseq, fall back to UIDs above the cursor.
        const byUid = await connector.fetchChanges("INBOX", {
          uidValidity: first.cursor.uidValidity,
          lastUid: oldest.uid,
        });
        expect(byUid.messages.map((m) => m.uid)).toEqual([newest.uid]);

        // A new UIDVALIDITY invalidates the cursor.
        const stale = await connector.fetchChanges("INBOX", { ...first.cursor, uidValidity: "1" });
        expect(stale.reset).toBe(true);
        expect(stale.messages).toHaveLength(fixture.messages.length);
      } finally {
        await connector.close();
      }
    });

    test("fetches a raw body", async () => {
      const { fixture, config } = setup(provider);
      const connector = await openMailConnector(config);
      try {
        const message = fixture.messages[1]!;
        const body = await connector.fetchBody("INBOX", message.uid);
        expect(body?.toString()).toBe(message.body);
      } finally {
        await connector.close();
      }
    });

    test("sends a message over SMTP", async () => {
      const { smtp, config } = setup(provider);
      const connector = await openMailConnector(config);
      try {
        const sent = await connector.send({
          from: credentials.user,
          to: ["grace@example.com"],
          subject: "Re: Dinner Friday?",
          text: "Yes, 19:00.",
          inReplyTo: "<dinner@example.com>",
        });
        expect(sent.accepted).toEqual(["grace@example.com"]);
        expect(sent.messageId).toMatch(/^<.+>$/);
        expect(smtp.sent).toHaveLength(1);
        expect(smtp.sent[0]).toMatchObject({ from: credentials.user, to: ["grace@example.com"] });
        expect(smtp.sent[0]!.data).toContain("In-Reply-To: <dinner@example.com>");
      } finally {
        await connector.close();
      }
    });

    test("a wrong password is an auth error", async () => {
      const { config } = setup(provider, "wrong");
      const error = await openMailConnector(config).catch((e: unknown) => e);
      expect(isAuthError(error)).toBe(true);
      expect(mailErrorMessage(error)).toContain("Invalid credentials");
    });
  });
}

test("a failed query reports the Postgres reason, not the SQL", () => {
  const error = new Error('Failed query: select "id" from "sync_state"', {
    cause: new Error('relation "sync_state" does not exist'),
  });
  expect(mailErrorMessage(error)).toBe('relation "sync_state" does not exist');
});
