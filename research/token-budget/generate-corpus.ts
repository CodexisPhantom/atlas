import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Party = { name: string; address: string };
type Message = {
  id: string;
  subject: string;
  from: Party[];
  to: Party[];
  cc: Party[];
  date: string;
  flags: string[];
  labels: string[];
  bodyText: string;
  snippet: string;
};
type Thread = {
  id: string;
  subject: string;
  lastMessageAt: string;
  messages: Message[];
};

const seed = 20261228;
let state = seed >>> 0;
function rand(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function pick<T>(items: T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}
function int(min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

const people: Party[] = [
  { name: "Ada Moreau", address: "ada@example.com" },
  { name: "Mira Chen", address: "mira.chen@example.com" },
  { name: "Luca Ferrari", address: "luca.ferrari@example.com" },
  { name: "Priya Nair", address: "priya.nair@example.com" },
  { name: "Sofia Almeida", address: "sofia.almeida@example.com" },
  { name: "Jonas Weber", address: "jonas.weber@example.ch" },
  { name: "Elif Kaya", address: "elif.kaya@example.com" },
  { name: "Noah Dubois", address: "noah.dubois@example.fr" },
];
const vendors: Party[] = [
  { name: "Nordwind Energie", address: "billing@nordwind-energie.example" },
  { name: "Hotel Bellevue Lisbon", address: "reservations@bellevue-lisbon.example" },
  { name: "Papeterie Leman", address: "orders@papeterie-leman.example" },
  { name: "CloudHost", address: "billing@cloudhost.example" },
  { name: "Rail Europe", address: "tickets@raileurope.example" },
  { name: "Bistro du Parc", address: "events@bistro-du-parc.example" },
  { name: "Swisscom Business", address: "invoices@swisscom-business.example" },
  { name: "Library Press", address: "newsletter@librarypress.example" },
];
const subjects = [
  "Weekly project sync notes",
  "Invoice available",
  "Your monthly statement",
  "Meeting notes and follow-ups",
  "Delivery update",
  "Newsletter: what we read this month",
  "Travel confirmation",
  "Expense report reminder",
  "Server maintenance window",
  "Contract renewal questions",
  "Welcome to the community",
  "Quarterly report draft",
  "Catering quote",
  "Parking permit renewal",
  "Research reading list",
];
const paragraphs = [
  "We reviewed the current timeline and agreed to keep the next milestone in place. The team will share updates in the shared document before Friday.",
  "Please find the summary attached. Nothing needs your approval right now, but a short reply would help us close the loop.",
  "The totals look consistent with last month. We noted a small difference in the travel line and will check the receipts again.",
  "Thanks for sending this over. I added a few comments about wording and deadlines, and I removed the outdated section at the end.",
  "The building manager confirmed the room booking. Access badges will be available at the front desk on the morning of the event.",
  "This is a reminder that the subscription renews automatically. You can change the plan or cancel at any time from the account page.",
  "The delivery window is Tuesday afternoon. If nobody is at the office, the courier will leave the parcel with reception.",
  "We compared two options and picked the quieter one. The price is slightly higher, but it includes setup and support for the first year.",
  "Your feedback from the last session was useful. We will shorten the introduction and leave more time for questions.",
  "The updated figures are in the spreadsheet. Please check the tax row before we send the final version to the client.",
  "No action is needed for this message. It is an automated notification for your records.",
  "Could you confirm the headcount before Thursday so the kitchen can order the right amount of food?",
];

function pad(value: number, size = 2): string {
  return String(value).padStart(size, "0");
}

function dateIso(dayOffset: number, hour = 9, minute = 15): string {
  const base = new Date(Date.UTC(2026, 7, 1, hour, minute, 0));
  base.setUTCDate(base.getUTCDate() + dayOffset);
  return base.toISOString();
}

function snippetOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

function makeMessage(
  threadIndex: number,
  messageIndex: number,
  subject: string,
  from: Party,
  to: Party[],
  date: string,
  bodyText: string,
  labels: string[],
): Message {
  return {
    id: `m-${pad(threadIndex, 3)}-${pad(messageIndex, 2)}`,
    subject,
    from: [from],
    to,
    cc: [],
    date,
    flags: labels.includes("\\Inbox") ? [] : ["\\Seen"],
    labels,
    bodyText,
    snippet: snippetOf(bodyText),
  };
}

const threads: Thread[] = [];
const ada: Party = { name: "Ada Moreau", address: "ada@example.com" };

// Target thread 1: hotel reservation.
{
  const subject = "Hotel Bellevue Lisbon booking confirmation";
  const body =
    "Dear Ada, your reservation at Hotel Bellevue Lisbon is confirmed under reservation code BLV-4827. " +
    "The stay covers 12 to 15 June 2027 in a double room with breakfast included. " +
    "Check-in starts at 15:00 and the hotel holds the room until 18:00 on the arrival day. " +
    "Please reply if you need an airport transfer or a late checkout.";
  threads.push({
    id: "t-001",
    subject,
    lastMessageAt: dateIso(2, 10, 5),
    messages: [
      makeMessage(1, 1, subject, vendors[1]!, [ada], dateIso(2, 10, 5), body, ["\\Inbox", "\\Important"]),
    ],
  });
}

// Target thread 2: unpaid invoice.
{
  const subject = "Nordwind Energie invoice reminder";
  const body =
    "Hello Ada, our records show that invoice NW-2027-0312 remains unpaid. " +
    "The unpaid balance is 419.60 EUR and the payment deadline is 30 April 2027. " +
    "If you already initiated the bank transfer, you can ignore this reminder. " +
    "For questions about the meter reading, reply to this message.";
  threads.push({
    id: "t-002",
    subject,
    lastMessageAt: dateIso(4, 14, 20),
    messages: [
      makeMessage(2, 1, subject, vendors[0]!, [ada], dateIso(4, 14, 20), body, ["\\Inbox", "\\Important"]),
    ],
  });
}

// Target thread 3: planning meeting logistics.
{
  const subject = "Quarterly planning meeting logistics";
  const body =
    "The quarterly planning meeting starts at 09:30 on 14 March 2027 in room B204. " +
    "Mira Chen will bring the projector and the spare HDMI cable. " +
    "Please add any agenda items to the shared note before Friday noon.";
  threads.push({
    id: "t-003",
    subject,
    lastMessageAt: dateIso(6, 8, 45),
    messages: [
      makeMessage(3, 1, subject, people[1]!, [ada, people[3]!], dateIso(6, 8, 45), body, ["\\Inbox"]),
    ],
  });
}

// Distractor threads with overlapping vocabulary.
{
  const distractors = [
    {
      subject: "Hotel options in Porto",
      body: "We compared three hotels in Porto for the autumn workshop. None is booked yet, and the prices range from 110 to 160 EUR per night.",
    },
    {
      subject: "Energie statement for the office",
      body: "The quarterly statement from our electricity provider is attached for accounting. It does not contain an unpaid invoice reminder.",
    },
    {
      subject: "Projector quote",
      body: "The audiovisual shop sent a quote for a portable projector and a replacement lamp. We have not ordered anything yet.",
    },
    {
      subject: "Lisbon flight schedule",
      body: "The direct flight to Lisbon leaves at 07:10 and returns at 19:40. Luggage is included in the fare.",
    },
    {
      subject: "Planning meeting room change?",
      body: "Somebody asked whether the planning meeting room could change, but the booking for room B204 is still provisional until next week.",
    },
  ];
  for (const [index, item] of distractors.entries()) {
    const from = index % 2 === 0 ? people[index % people.length]! : vendors[(index + 2) % vendors.length]!;
    threads.push({
      id: `t-${pad(4 + index, 3)}`,
      subject: item.subject,
      lastMessageAt: dateIso(7 + index, 11, 30),
      messages: [
        makeMessage(4 + index, 1, item.subject, from, [ada], dateIso(7 + index, 11, 30), item.body, ["\\Inbox"]),
      ],
    });
  }
}

// Filler mailbox history.
const nextThread = threads.length + 1;
const threadCount = 76;
for (let i = 0; i < threadCount; i += 1) {
  const threadIndex = nextThread + i;
  const subjectBase = pick(subjects);
  const from = rand() < 0.55 ? pick(vendors) : pick(people);
  const subject = `${subjectBase} ${int(100, 999)}`;
  const messageCount = int(1, 4);
  const messages: Message[] = [];
  let lastDate = dateIso(int(-50, 20), int(7, 18), int(0, 59));
  for (let m = 0; m < messageCount; m += 1) {
    const sentenceCount = int(2, 4);
    const bodyParts = [`Hello Ada,`];
    for (let s = 0; s < sentenceCount; s += 1) bodyParts.push(pick(paragraphs));
    if (rand() < 0.35) bodyParts.push(`Reference number ${int(10000, 99999)} for our internal tracking.`);
    const body = bodyParts.join(" ");
    messages.push(
      makeMessage(
        threadIndex,
        m + 1,
        subject,
        m === 0 ? from : rand() < 0.5 ? ada : from,
        m === 0 ? [ada] : [from],
        lastDate,
        body,
        m === 0 ? ["\\Inbox"] : ["\\Sent"],
      ),
    );
    lastDate = dateIso(int(-5, 40), int(7, 18), int(0, 59));
  }
  const sorted = messages.sort((a, b) => a.date.localeCompare(b.date));
  threads.push({
    id: `t-${pad(threadIndex, 3)}`,
    subject,
    lastMessageAt: sorted.at(-1)!.date,
    messages: sorted,
  });
}

threads.sort((a, b) => a.id.localeCompare(b.id));
const output = {
  seed,
  description:
    "Synthetic mailbox for the token-budget experiment. All names, addresses and facts are fictional.",
  account: { id: "acc-1", userId: "u1", email: "ada@example.com" },
  threads,
};
const outFile = join(import.meta.dir, "mailbox.json");
writeFileSync(outFile, `${JSON.stringify(output, null, 2)}\n`, "utf8");
const messageCount = threads.reduce((total, thread) => total + thread.messages.length, 0);
console.log(`wrote ${threads.length} threads, ${messageCount} messages, ${JSON.stringify(output).length} bytes to ${outFile}`);
