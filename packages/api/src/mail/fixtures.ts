/**
 * Scripted IMAP and SMTP servers replaying Gmail and Infomaniak (Dovecot) responses:
 * their greetings, capabilities, folder lists, and FETCH shapes such as Gmail's X-GM-*
 * attributes. Plain TCP on localhost. Tests only.
 */
import type { MailProvider } from "@atlas/db/schema/mail";
import type { Socket, TCPSocketListener } from "bun";

export type FixtureMessage = {
  uid: number;
  modseq: number;
  flags: string[];
  labels?: string[];
  threadId?: string;
  emailId?: string;
  date: string;
  subject: string;
  from: [name: string, address: string];
  to: [name: string, address: string];
  messageId: string;
  inReplyTo?: string;
  attachments?: { filename: string; contentType: [type: string, subtype: string]; size: number }[];
  body: string;
};

export type ImapFixture = {
  greeting: string;
  capabilities: string;
  folders: { flags: string; delimiter: string; path: string }[];
  uidValidity: number;
  messages: FixtureMessage[];
};

const message = (m: Omit<FixtureMessage, "body">): FixtureMessage => ({
  ...m,
  body: [
    `From: "${m.from[0]}" <${m.from[1]}>`,
    `To: "${m.to[0]}" <${m.to[1]}>`,
    `Subject: ${m.subject}`,
    `Date: ${new Date(m.date).toUTCString()}`,
    `Message-ID: ${m.messageId}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body of ${m.subject}`,
    "",
  ].join("\r\n"),
});

export const imapFixtures: Record<MailProvider, ImapFixture> = {
  gmail: {
    greeting: "* OK Gimap ready for requests from 127.0.0.1 a1mb12345",
    capabilities:
      "IMAP4rev1 UNSELECT IDLE NAMESPACE QUOTA ID XLIST CHILDREN X-GM-EXT-1 UIDPLUS ENABLE MOVE CONDSTORE ESEARCH UTF8=ACCEPT LITERAL- SPECIAL-USE AUTH=PLAIN SASL-IR",
    folders: [
      { flags: "\\HasNoChildren", delimiter: "/", path: "INBOX" },
      { flags: "\\HasChildren \\Noselect", delimiter: "/", path: "[Gmail]" },
      { flags: "\\All \\HasNoChildren", delimiter: "/", path: "[Gmail]/All Mail" },
      { flags: "\\HasNoChildren \\Sent", delimiter: "/", path: "[Gmail]/Sent Mail" },
      { flags: "\\HasNoChildren \\Trash", delimiter: "/", path: "[Gmail]/Trash" },
    ],
    uidValidity: 627,
    messages: [
      message({
        uid: 4101,
        modseq: 900,
        flags: ["\\Seen"],
        labels: ["\\Inbox", "\\Important"],
        threadId: "1790000000000000001",
        emailId: "1790000000000000001",
        date: "2026-11-02T08:15:00Z",
        subject: "Flight LX318 confirmed",
        from: ["SWISS", "noreply@swiss.com"],
        to: ["Ada", "ada@gmail.com"],
        messageId: "<lx318@swiss.com>",
        attachments: [
          { filename: "boarding-pass.pdf", contentType: ["APPLICATION", "PDF"], size: 48213 },
        ],
      }),
      message({
        uid: 4102,
        modseq: 905,
        flags: [],
        labels: ["\\Inbox"],
        threadId: "1790000000000000002",
        emailId: "1790000000000000002",
        date: "2026-11-03T17:40:00Z",
        subject: "Dinner Friday?",
        from: ["Grace", "grace@example.com"],
        to: ["Ada", "ada@gmail.com"],
        messageId: "<dinner@example.com>",
      }),
    ],
  },
  infomaniak: {
    greeting:
      "* OK [CAPABILITY IMAP4rev1 SASL-IR LOGIN-REFERRALS ID ENABLE IDLE LITERAL+ AUTH=PLAIN] Dovecot ready.",
    capabilities:
      "IMAP4rev1 SASL-IR LOGIN-REFERRALS ID ENABLE IDLE SORT THREAD=REFERENCES MULTIAPPEND UNSELECT CHILDREN NAMESPACE UIDPLUS CONDSTORE ESEARCH LITERAL+ MOVE SPECIAL-USE AUTH=PLAIN",
    folders: [
      { flags: "\\HasNoChildren", delimiter: ".", path: "INBOX" },
      { flags: "\\HasNoChildren \\Sent", delimiter: ".", path: "Sent" },
      { flags: "\\HasNoChildren \\Drafts", delimiter: ".", path: "Drafts" },
      { flags: "\\HasNoChildren \\Trash", delimiter: ".", path: "Trash" },
    ],
    uidValidity: 1700000000,
    messages: [
      message({
        uid: 12,
        modseq: 40,
        flags: ["\\Seen", "\\Answered"],
        date: "2026-11-01T09:00:00Z",
        subject: "Facture novembre",
        from: ["Infomaniak", "billing@infomaniak.com"],
        to: ["Ada", "ada@ik.me"],
        messageId: "<invoice-11@infomaniak.com>",
        attachments: [
          { filename: "facture-11.pdf", contentType: ["APPLICATION", "PDF"], size: 20511 },
        ],
      }),
      message({
        uid: 13,
        modseq: 44,
        flags: [],
        date: "2026-11-04T12:30:00Z",
        subject: "Réunion lundi",
        from: ["Linus", "linus@example.ch"],
        to: ["Ada", "ada@ik.me"],
        messageId: "<meeting@example.ch>",
      }),
    ],
  },
};

const quote = (value: string) => `"${value.replace(/(["\\])/g, "\\$1")}"`;
const address = ([name, addr]: [string, string]) => {
  const [mailbox, host] = addr.split("@") as [string, string];
  return `((${quote(name)} NIL ${quote(mailbox)} ${quote(host)}))`;
};

function envelope(m: FixtureMessage): string {
  const from = address(m.from);
  const inReplyTo = m.inReplyTo ? quote(m.inReplyTo) : "NIL";
  return `(${quote(new Date(m.date).toUTCString())} ${quote(m.subject)} ${from} ${from} ${from} ${address(m.to)} NIL NIL ${inReplyTo} ${quote(m.messageId)})`;
}

/** BODYSTRUCTURE: one text part, or multipart/mixed with the attachments after it. */
function bodyStructure(m: FixtureMessage): string {
  const text = `("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" ${Buffer.byteLength(m.body)} 1 NIL NIL NIL)`;
  if (!m.attachments?.length) return text;
  const parts = m.attachments.map(
    (a) =>
      `(${quote(a.contentType[0])} ${quote(a.contentType[1])} ("NAME" ${quote(a.filename)}) NIL NIL "BASE64" ${a.size} NIL ("ATTACHMENT" ("FILENAME" ${quote(a.filename)})) NIL)`,
  );
  return `(${text}${parts.join("")} "MIXED" ("BOUNDARY" "fixture") NIL NIL)`;
}

/** Parses "1:*", "5", "3:7" or comma lists against the folder's UIDs. */
function inRange(set: string, uid: number, maxUid: number): boolean {
  return set.split(",").some((part) => {
    const [a, b = a] = part.split(":") as [string, string?];
    const value = (v: string) => (v === "*" ? maxUid : Number(v));
    // "N:*" with N past the newest message still matches the newest (RFC 3501 6.4.8).
    const lo = Math.min(value(a), value(b!));
    const hi = Math.max(value(a), value(b!));
    return uid >= Math.min(lo, maxUid) && uid <= hi;
  });
}

type ImapState = {
  buffer: string;
  selected: boolean;
  pendingAuth?: string;
  /** An APPEND waiting for its literal of `size` bytes. */
  append?: { tag: string; folder: string; flags: string[]; size: number };
};

export type AppendedMessage = { folder: string; flags: string[]; data: string };

export type FakeServer = { port: number; stop(): void };

export type FakeImap = FakeServer & { appended: AppendedMessage[] };

/** A deep copy, so a test can mutate its messages without touching the shared fixture. */
export const cloneFixture = (provider: MailProvider): ImapFixture =>
  structuredClone(imapFixtures[provider]);

/**
 * Accepts `user`/`pass`, rejects anything else with AUTHENTICATIONFAILED like both providers.
 * Reads `fixture.messages` on every command, so a test can add, re-flag (bump `modseq`) or
 * remove a message between syncs.
 */
export function startFakeImap(
  fixture: ImapFixture,
  credentials: { user: string; pass: string },
): FakeImap {
  const appended: AppendedMessage[] = [];
  const maxUid = () => Math.max(0, ...fixture.messages.map((m) => m.uid));
  const highestModseq = () => Math.max(0, ...fixture.messages.map((m) => m.modseq));

  const authOk = (b64: string) => {
    const [, user, pass] = Buffer.from(b64, "base64").toString("utf8").split("\0");
    return user === credentials.user && pass === credentials.pass;
  };

  function fetchLine(m: FixtureMessage, items: string): string {
    const parts = [`UID ${m.uid}`, `MODSEQ (${m.modseq})`];
    if (/FLAGS/.test(items)) parts.push(`FLAGS (${m.flags.join(" ")})`);
    if (/INTERNALDATE/.test(items)) parts.push(`INTERNALDATE ${quote(m.date)}`);
    if (/RFC822\.SIZE/.test(items)) parts.push(`RFC822.SIZE ${Buffer.byteLength(m.body)}`);
    if (/ENVELOPE/.test(items)) parts.push(`ENVELOPE ${envelope(m)}`);
    if (/BODYSTRUCTURE/.test(items)) parts.push(`BODYSTRUCTURE ${bodyStructure(m)}`);
    if (m.threadId && /X-GM-THRID/.test(items)) parts.push(`X-GM-THRID ${m.threadId}`);
    if (m.emailId && /X-GM-MSGID/.test(items)) parts.push(`X-GM-MSGID ${m.emailId}`);
    if (m.labels && /X-GM-LABELS/.test(items)) {
      parts.push(`X-GM-LABELS (${m.labels.map((l) => quote(l)).join(" ")})`);
    }
    if (/BODY(\.PEEK)?\[\]/.test(items)) {
      parts.push(`BODY[] {${Buffer.byteLength(m.body)}}\r\n${m.body}`);
    }
    const seq = fixture.messages.indexOf(m) + 1;
    return `* ${seq} FETCH (${parts.join(" ")})`;
  }

  function handle(line: string, state: ImapState): string[] {
    if (state.pendingAuth) {
      const tag = state.pendingAuth;
      state.pendingAuth = undefined;
      return authOk(line)
        ? [`${tag} OK [CAPABILITY ${fixture.capabilities}] Authenticated`]
        : [`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)`];
    }
    const [tag = "*", ...rest] = line.split(" ");
    let command = (rest[0] ?? "").toUpperCase();
    let args = rest.slice(1);
    if (command === "UID") {
      command = `UID ${(args[0] ?? "").toUpperCase()}`;
      args = args.slice(1);
    }
    switch (command) {
      case "CAPABILITY":
        return [`* CAPABILITY ${fixture.capabilities}`, `${tag} OK Success`];
      case "ID":
        return [`* ID ("name" "fixture")`, `${tag} OK Success`];
      case "AUTHENTICATE":
        if (args[1]) {
          state.pendingAuth = tag;
          return handle(args[1], state);
        }
        state.pendingAuth = tag;
        return ["+ "];
      case "LOGIN": {
        const [user, pass] = args.map((a) => a.replace(/^"|"$/g, ""));
        return user === credentials.user && pass === credentials.pass
          ? [`${tag} OK Logged in`]
          : [`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)`];
      }
      case "ENABLE":
        return ["* ENABLED CONDSTORE", `${tag} OK Enabled`];
      case "NAMESPACE": {
        const delimiter = fixture.folders[0]!.delimiter;
        return [`* NAMESPACE (("" ${quote(delimiter)})) NIL NIL`, `${tag} OK Success`];
      }
      case "LIST":
      case "LSUB":
      case "XLIST": {
        // `LIST "" ""` asks only for the hierarchy delimiter.
        if (args[1] === '""') {
          return [
            `* LIST (\\Noselect) ${quote(fixture.folders[0]!.delimiter)} ""`,
            `${tag} OK Success`,
          ];
        }
        const name = command === "XLIST" ? "XLIST" : command;
        return [
          ...fixture.folders.map(
            (f) => `* ${name} (${f.flags}) ${quote(f.delimiter)} ${quote(f.path)}`,
          ),
          `${tag} OK Success`,
        ];
      }
      case "SELECT":
      case "EXAMINE":
        state.selected = true;
        return [
          "* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen)",
          "* OK [PERMANENTFLAGS ()] Flags permitted.",
          `* ${fixture.messages.length} EXISTS`,
          "* 0 RECENT",
          `* OK [UIDVALIDITY ${fixture.uidValidity}] UIDs valid.`,
          `* OK [UIDNEXT ${maxUid() + 1}] Predicted next UID.`,
          `* OK [HIGHESTMODSEQ ${highestModseq()}] Highest`,
          `${tag} OK [READ-ONLY] ${command} completed`,
        ];
      case "UID FETCH": {
        const [set = "", ...itemParts] = args;
        const items = itemParts.join(" ").toUpperCase();
        const since = /CHANGEDSINCE (\d+)/.exec(items);
        const lines = fixture.messages
          .filter((m) => inRange(set, m.uid, maxUid()))
          .filter((m) => !since || m.modseq > Number(since[1]))
          .map((m) => fetchLine(m, items));
        return [...lines, `${tag} OK Success`];
      }
      case "UID SEARCH":
        return [
          `* SEARCH ${fixture.messages.map((m) => m.uid).join(" ")}`.trimEnd(),
          `${tag} OK Success`,
        ];
      case "CLOSE":
      case "UNSELECT":
        state.selected = false;
        return [`${tag} OK Success`];
      case "LOGOUT":
        return ["* BYE LOGOUT Requested", `${tag} OK Success`];
      case "APPEND": {
        // APPEND "Sent" (\Seen) {n} or {n+}: the message follows as a literal.
        const match = /^(\S+|"[^"]*") (?:\(([^)]*)\) )?(?:"[^"]*" )?\{(\d+)(\+?)\}$/.exec(
          args.join(" "),
        );
        if (!match) return [`${tag} BAD Invalid APPEND`];
        const [, folder, flags = "", size, plus] = match;
        state.append = {
          tag,
          folder: folder!.replace(/^"|"$/g, ""),
          flags: flags.split(" ").filter(Boolean),
          size: Number(size),
        };
        return plus ? [] : ["+ Ready for literal data"];
      }
      default:
        return [`${tag} OK Success`];
    }
  }

  const server: TCPSocketListener<ImapState> = Bun.listen<ImapState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buffer: "", selected: false };
        socket.write(`${fixture.greeting}\r\n`);
      },
      data(socket: Socket<ImapState>, chunk) {
        // latin1 keeps one char per byte, so literal sizes count right.
        socket.data.buffer += chunk.toString("latin1");
        let end: number;
        while (true) {
          const pending = socket.data.append;
          if (pending) {
            // The literal, then the CRLF that ends the command.
            if (socket.data.buffer.length < pending.size + 2) break;
            const data = socket.data.buffer.slice(0, pending.size);
            socket.data.buffer = socket.data.buffer.slice(pending.size + 2);
            socket.data.append = undefined;
            appended.push({ folder: pending.folder, flags: pending.flags, data });
            socket.write(
              `${pending.tag} OK [APPENDUID ${fixture.uidValidity} ${appended.length}] Append completed\r\n`,
            );
            continue;
          }
          if ((end = socket.data.buffer.indexOf("\r\n")) === -1) break;
          const line = socket.data.buffer.slice(0, end);
          socket.data.buffer = socket.data.buffer.slice(end + 2);
          const out = handle(line, socket.data);
          socket.write(out.map((l) => `${l}\r\n`).join(""));
          if (/ LOGOUT$/i.test(line)) socket.end();
        }
      },
    },
  });
  return { port: server.port, appended, stop: () => server.stop(true) };
}

export type SmtpSession = { from: string; to: string[]; data: string };

type SmtpState = { buffer: string; inData: boolean; session: SmtpSession; authed: boolean };

/** ESMTP with AUTH PLAIN, recording every accepted message. */
export function startFakeSmtp(
  hostname: string,
  credentials: { user: string; pass: string },
): FakeServer & { sent: SmtpSession[] } {
  const sent: SmtpSession[] = [];
  const blank = (): SmtpSession => ({ from: "", to: [], data: "" });

  function handle(line: string, state: SmtpState): string | null {
    if (state.inData) {
      if (line === ".") {
        state.inData = false;
        sent.push(state.session);
        state.session = blank();
        return "250 2.0.0 OK  1731100000 fixture-queue-id";
      }
      state.session.data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
      return null;
    }
    const verb = line.split(" ")[0]!.toUpperCase();
    switch (verb) {
      case "EHLO":
        return `250-${hostname} at your service\r\n250-SIZE 35882577\r\n250-8BITMIME\r\n250-AUTH PLAIN\r\n250 SMTPUTF8`;
      case "AUTH": {
        const [, user, pass] = Buffer.from(line.split(" ")[2] ?? "", "base64")
          .toString("utf8")
          .split("\0");
        state.authed = user === credentials.user && pass === credentials.pass;
        return state.authed
          ? "235 2.7.0 Accepted"
          : "535 5.7.8 Username and Password not accepted.";
      }
      case "MAIL":
        if (!state.authed) return "530 5.7.0 Authentication Required.";
        state.session.from = /<(.*)>/.exec(line)?.[1] ?? "";
        return "250 2.1.0 OK";
      case "RCPT":
        state.session.to.push(/<(.*)>/.exec(line)?.[1] ?? "");
        return "250 2.1.5 OK";
      case "DATA":
        state.inData = true;
        return "354 Go ahead";
      case "QUIT":
        return "221 2.0.0 closing connection";
      default:
        return "250 OK";
    }
  }

  const server = Bun.listen<SmtpState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buffer: "", inData: false, session: blank(), authed: false };
        socket.write(`220 ${hostname} ESMTP fixture\r\n`);
      },
      data(socket, chunk) {
        socket.data.buffer += chunk.toString();
        let end: number;
        while ((end = socket.data.buffer.indexOf("\r\n")) !== -1) {
          const line = socket.data.buffer.slice(0, end);
          socket.data.buffer = socket.data.buffer.slice(end + 2);
          const reply = handle(line, socket.data);
          if (reply) socket.write(`${reply}\r\n`);
          if (/^QUIT/i.test(line)) socket.end();
        }
      },
    },
  });
  return { port: server.port, sent, stop: () => server.stop(true) };
}
