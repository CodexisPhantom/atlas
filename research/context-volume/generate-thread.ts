import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Party = { name: string; address: string };
type Message = {
  id: string;
  index: number;
  from: Party;
  to: Party[];
  date: string;
  subject: string;
  bodyText: string;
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

const ada: Party = { name: "Ada Moreau", address: "ada@example.com" };
const miro: Party = { name: "Mira Chen", address: "mira.chen@example.com" };
const luca: Party = { name: "Luca Ferrari", address: "luca.ferrari@example.com" };
const priya: Party = { name: "Priya Nair", address: "priya.nair@example.com" };
const sofia: Party = { name: "Sofia Almeida", address: "sofia.almeida@example.com" };
const jonas: Party = { name: "Jonas Weber", address: "jonas.weber@example.ch" };

const participants = [ada, miro, luca, priya, sofia, jonas];
const subject = "Offsite planning 2027";

const filler = [
  "Thanks for the update. I added a few notes to the shared document and removed the old checklist from the top of the page.",
  "I am available on most afternoons next week. Tuesday morning is the only slot I cannot make because of the school pickup.",
  "The train connection from the main station takes about twenty-five minutes, and there is a direct tram every ten minutes.",
  "We should keep the agenda light. Two working sessions and a short wrap-up worked well last year.",
  "I checked the room capacity again. The large room fits everyone comfortably, and the smaller room is only suitable for breakout groups.",
  "Please remember to bring your laptop and charger. The venue has power strips, but we only have a few adapters.",
  "The vegetarian option was popular last time, so it is worth keeping at least a third of the meals meat-free.",
  "I uploaded the previous year's feedback notes. Most people asked for more time between sessions and fewer slides.",
  "Let us avoid booking anything non-refundable until we have the final numbers.",
  "The train tickets are cheaper if we book as a group, so I will collect names tomorrow.",
  "I will check the accessibility information for the venue and share it in this thread.",
  "Could someone confirm whether the projector is needed for the afternoon session?",
  "The draft schedule has a long lunch break, which gives us room for the group photo and a short walk.",
  "I agree with keeping the morning focused on planning and leaving admin updates for the end of the day.",
  "We still need a backup plan in case the weather is bad for the outdoor activity.",
  "I added a column for dietary restrictions to the sign-up sheet. No one has filled it in yet.",
  "The venue asked for a deposit two weeks before the event. I can pay it with the team card once approved.",
  "I will send a reminder to the team on Monday so everyone completes the survey.",
  "The budget spreadsheet is up to date apart from the travel line, which I am still checking.",
  "A few people asked whether partners are invited to dinner. We did not discuss that yet.",
  "The morning train arrives at 08:50, which gives us time to set up before the first session.",
  "I will bring the printed name badges and the attendance sheet.",
  "The venue has a quiet room we can use for calls if anyone needs to step out.",
];

function dateFor(index: number): string {
  const base = new Date(Date.UTC(2026, 7, 20, 9, 0, 0));
  base.setUTCDate(base.getUTCDate() + Math.floor(index * 0.7));
  base.setUTCMinutes((index * 17) % 60);
  return base.toISOString();
}

const messages: Message[] = [];
function add(from: Party, text: string): void {
  const index = messages.length + 1;
  messages.push({
    id: `th-${String(index).padStart(3, "0")}`,
    index: messages.length,
    from,
    to: [ada],
    date: dateFor(messages.length),
    subject: `Re: ${subject}`,
    bodyText: text,
  });
}

add(miro, "Kickoff for the team offsite. Please use this thread for venue ideas, dates, budget questions and travel notes.");
add(ada, "I can help coordinate. My first suggestion is somewhere reachable by train so nobody has to drive.");
add(luca, "I looked at three places near the lake and one in the old town. I will post details once I hear back about availability.");
add(sofia, "For food, the venue we used last year had good options and handled dietary requests well. I can ask them for a quote.");
add(priya, "Let us keep the agenda practical. I propose two working sessions in the morning and a planning block after lunch.");
add(jonas, "I added the draft agenda to the shared folder. It is only a first outline, so feel free to edit it.");
add(ada, "A gentle reminder to fill in the availability poll before Wednesday.");
add(miro, "The poll closes tomorrow. Right now most people prefer a date in the second half of September.");
add(luca, "The old town option has a nice room but no lift. The lake place has a lift and a covered terrace.");
add(sofia, "I spoke to the caterer at the lake place. They can do vegetarian and vegan meals if we give numbers a week ahead.");
add(priya, "Let us not lock a date until we know the travel estimate. Train fares vary a lot depending on the day.");
add(ada, "I checked the train prices. A group ticket on a weekday morning is cheaper than the weekend fare.");
add(jonas, "The draft agenda has a long lunch break. I think that is fine if we use the time for a short walk.");
add(miro, "Agreed. A short break outside will help everyone stay focused in the afternoon.");
add(luca, "I can bring the portable speaker for the group activity, and Mira offered to bring the projector.");
add(sofia, "The venue asked whether we need a coffee break in the morning. I think yes, and they can include it in the package.");
add(priya, "I will prepare a one-page summary of the cost lines so we can compare options side by side.");
add(ada, "I created a spreadsheet with the draft numbers. Please check the travel and accommodation rows.");
add(jonas, "I noticed the spreadsheet does not include the shuttle from the station. We should add that before comparing totals.");
add(miro, "The final date and venue are confirmed: Kraftwerk Zürich, 18 September 2027, with a per-person budget of CHF 140.");
add(priya, "Great news on the venue. I updated the budget sheet to match the per-person cap.");
add(sofia, "Catering is being run by Sofia Almeida. The headcount deadline is 3 September 2027, so please reply to the sign-up sheet before then.");
add(luca, "I will ask the venue about the accessible entrance and the lift. The website is not clear about the side door.");
add(miro, "Open decisions after today's call: the menu tasting owner is Sofia Almeida, and the shuttle bus owner is Luca Ferrari.");
add(jonas, "I will keep the agenda document updated and move completed items to the archive section.");
add(ada, "I will send a reminder about the sign-up sheet on Monday morning.");
add(priya, "One open decision remains: the budget cap owner is Priya Nair. We still need to decide whether the cap includes travel or only the venue.");
add(sofia, "I will schedule a tasting session for the menu and post two or three time slots in this thread.");
add(luca, "I got a quote for a small shuttle bus from the station. It seats twenty and can make two trips in the morning.");
add(miro, "Thanks. Please add the shuttle quote to the shared folder so we can compare it with the train option.");
add(jonas, "The projector is in the storage room on the second floor. I will label it before the event.");
add(ada, "I have collected the dietary restrictions from everyone who answered so far.");
add(priya, "I will check whether the venue invoice can be paid by bank transfer instead of the team card.");
add(sofia, "The caterer needs a final menu choice by the end of August, so the tasting should happen before then.");
add(luca, "I will confirm the number of shuttle passengers once the final headcount is in.");
add(miro, "Let us review the open decisions again next Tuesday and close anything that does not need more discussion.");
add(jonas, "I added a backup indoor activity to the agenda in case the weather turns bad.");
add(ada, "The sign-up sheet now shows twenty-four people, including two who joined after the last call.");
add(priya, "The current per-person estimate still fits under the cap if we keep the shuttle to two trips and choose the standard lunch.");

for (let i = 0; i < 12; i += 1) {
  add(pick(participants), `${pick(filler)} Reference ${100 + i}.`);
}

// Ensure the thread ends with a planning follow-up, not an unrelated filler line.
add(miro, "Thanks everyone. I will post a short summary of the confirmed items and the remaining open decisions tomorrow.");

const output = {
  seed,
  description:
    "Synthetic email thread for the context-volume experiment. All names, addresses and facts are fictional.",
  subject,
  participants: participants.map((party) => party.address),
  messages,
};
const outFile = join(import.meta.dir, "thread.json");
writeFileSync(outFile, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(`wrote ${messages.length} messages, ${JSON.stringify(output).length} bytes to ${outFile}`);
