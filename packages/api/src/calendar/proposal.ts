import type { Database } from "@atlas/db";
import { calAccounts, calCalendars } from "@atlas/db/schema/calendar";
import { restore, Vault } from "@atlas/privacy";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import type { Proposal } from "../approvals/service";
import type { ProposalType } from "../capabilities/types";
import { resolveRecipientEmail, type ContactMasker } from "../contacts/manage";
import { resolveTimeZone } from "../time";
import { listCalendarAccounts } from "./accounts";
import type { CalDavConnectionConfig, CalDavConnector } from "./connector";
import { parseCalendarEventRange } from "./events";
import {
  createCalendarMaskContext,
  createCalendarMasker,
  maskEmail,
  maskPerson,
  maskText,
  registerAttendeeNames,
  type CalendarMaskContext,
} from "./mask";
import { createCalendarEvent } from "./sync";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const emailSchema = z.string().trim().max(320).pipe(z.email());

export const createEventSchema = z.object({
  accountId: z.string().min(1),
  calendarId: z.string().min(1),
  summary: z.string().trim().min(1).max(500),
  description: z.string().trim().max(4000).optional(),
  location: z.string().trim().max(500).optional(),
  start: z.string().trim().min(1).max(64),
  end: z.string().trim().min(1).max(64),
  allDay: z.boolean().default(false),
  attendees: z
    .array(
      z.object({
        email: emailSchema,
        name: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .max(50)
    .default([]),
});

export type CreateEventPayload = z.infer<typeof createEventSchema>;

export const proposeEventArgsSchema = z.object({
  summary: z.string().trim().max(500).optional(),
  title: z.string().trim().max(500).optional(),
  start: z.string().trim().min(1).max(64),
  end: z.string().trim().min(1).max(64),
  attendees: z.union([z.array(z.unknown()), z.string()]).optional(),
  location: z.string().trim().max(500).optional(),
  description: z.string().trim().max(4000).optional(),
  calendarId: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).optional(),
});

export type CalendarProposalOptions = {
  db: Database;
  encryptionKey: Uint8Array;
  /** Test seam: opens a connector instead of dialing the provider. */
  open?: (config: CalDavConnectionConfig) => Promise<CalDavConnector>;
};

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" "))
    .join("; ");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function cleanText(value: unknown): string | undefined {
  const text = asString(value).trim();
  return text || undefined;
}

const supportsEvents = (calendar: { supportedComponents: string[] }): boolean =>
  calendar.supportedComponents.length === 0 ||
  calendar.supportedComponents.some((component) => component.trim().toUpperCase() === "VEVENT");

async function resolveCalendarTarget(
  db: Database,
  userId: string,
  requested: { accountId?: string; calendarId?: string },
): Promise<{ accountId: string; calendarId: string } | { error: string }> {
  const calendarId = requested.calendarId?.trim();
  if (calendarId) {
    const [row] = await db
      .select({
        id: calCalendars.id,
        accountId: calCalendars.accountId,
        supportedComponents: calCalendars.supportedComponents,
        accountEnabled: calAccounts.enabled,
      })
      .from(calCalendars)
      .innerJoin(calAccounts, eq(calCalendars.accountId, calAccounts.id))
      .where(and(eq(calCalendars.id, calendarId), eq(calAccounts.userId, userId)));
    if (!row) return { error: "Calendar not found." };
    if (requested.accountId && requested.accountId.trim() !== row.accountId) {
      return { error: "calendarId does not belong to accountId." };
    }
    if (!row.accountEnabled) return { error: "Calendar account is disabled." };
    if (!supportsEvents(row)) return { error: "Calendar does not support events." };
    return { accountId: row.accountId, calendarId: row.id };
  }

  const accounts = await listCalendarAccounts(db, userId);
  const enabled = accounts.filter((account) => account.enabled);
  if (accounts.length === 0 || enabled.length === 0) {
    return { error: "No calendar account is connected. Add one in Connectors first." };
  }
  let account = enabled[0]!;
  const accountId = requested.accountId?.trim();
  if (accountId) {
    const found = accounts.find((candidate) => candidate.id === accountId);
    if (!found) return { error: "Calendar account not found." };
    if (!found.enabled) return { error: "Calendar account is disabled." };
    account = found;
  } else if (enabled.length > 1) {
    return {
      error: `Several calendar accounts are connected: ${enabled
        .map((candidate, index) => `account ${index + 1} (${candidate.id})`)
        .join(", ")}. Ask the user which one to use.`,
    };
  }

  const calendars = await db
    .select({
      id: calCalendars.id,
      href: calCalendars.href,
      name: calCalendars.name,
      supportedComponents: calCalendars.supportedComponents,
    })
    .from(calCalendars)
    .where(eq(calCalendars.accountId, account.id))
    .orderBy(asc(calCalendars.name), asc(calCalendars.href));
  const eventCalendars = calendars.filter(supportsEvents);
  if (eventCalendars.length === 0) {
    return { error: "No calendar on this account supports events." };
  }
  const preferred =
    eventCalendars.find((calendar) => calendar.href.endsWith("/primary/")) ??
    eventCalendars.find((calendar) => /^primary$/i.test(calendar.name.trim())) ??
    eventCalendars[0]!;
  return { accountId: account.id, calendarId: preferred.id };
}

type EventSchedule = { start: string; end: string; allDay: boolean };

function parseSchedule(
  rawStart: string,
  rawEnd: string,
  timeZone: string,
): EventSchedule | { error: string } {
  const start = rawStart.trim();
  const end = rawEnd.trim();
  const startDate = DATE_ONLY.test(start);
  const endDate = DATE_ONLY.test(end);
  if (startDate !== endDate) {
    return { error: "start and end must both be dates or both be date-times with a time zone" };
  }
  const range = parseCalendarEventRange(start, end, timeZone);
  if ("error" in range) return range;
  if (startDate) {
    return { start: range.startDate!, end: range.endDate!, allDay: true };
  }
  return { start: range.start.toISOString(), end: range.end.toISOString(), allDay: false };
}

type Attendee = { email: string; name?: string };

function maskedQuery(mask: ContactMasker | undefined, text: string): string {
  return mask ? mask.text(text) : "[name]";
}

async function resolveAttendees(
  db: Database,
  userId: string,
  value: unknown,
  mask?: ContactMasker,
): Promise<Attendee[] | { error: string }> {
  if (value === undefined || value === null) return [];
  let entries: unknown[];
  if (typeof value === "string") {
    if (!value.trim()) return { error: "attendees must be a list of emails or contact names" };
    entries = [value];
  } else if (Array.isArray(value)) {
    entries = value;
  } else {
    return { error: "attendees must be a list of emails or contact names" };
  }
  const resolved: Attendee[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let email: string | undefined;
    let name: string | undefined;
    if (typeof entry === "string") {
      const text = entry.trim();
      if (!text) return { error: "Each attendee must be an email address or contact name." };
      if (text.includes("@")) {
        email = text;
      } else {
        const contact = await resolveRecipientEmail(db, userId, text, mask);
        if (contact && "error" in contact) return contact;
        if (!contact) {
          return {
            error: `No contact matches "${maskedQuery(mask, text)}". Ask the user for the email address.`,
          };
        }
        email = contact.email;
        name = text;
      }
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      name = cleanText(record.name);
      const rawEmail = cleanText(record.email);
      if (!rawEmail && !name) {
        return { error: "Each attendee needs an email address or a contact name." };
      }
      if (rawEmail) {
        if (rawEmail.includes("@")) email = rawEmail;
        else {
          const contact = await resolveRecipientEmail(db, userId, rawEmail, mask);
          if (contact && "error" in contact) return contact;
          if (!contact) {
            return {
              error: `No contact matches "${maskedQuery(mask, rawEmail)}". Ask the user for the email address.`,
            };
          }
          email = contact.email;
          name ??= rawEmail;
        }
      } else if (name) {
        const contact = await resolveRecipientEmail(db, userId, name, mask);
        if (contact && "error" in contact) return contact;
        if (!contact) {
          return {
            error: `No contact matches "${maskedQuery(mask, name)}". Ask the user for the email address.`,
          };
        }
        email = contact.email;
      }
    } else {
      return { error: "Each attendee must be an email address or contact name." };
    }
    if (!email) return { error: "Each attendee needs an email address or a contact name." };
    const checked = emailSchema.safeParse(email);
    if (!checked.success) {
      return { error: "Each attendee needs a valid email address." };
    }
    const key = checked.data.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(name ? { email: checked.data, name } : { email: checked.data });
    if (resolved.length > 50) return { error: "An event can have at most 50 attendees." };
  }
  return resolved;
}

type RestorableValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | RestorableValue[]
  | { [key: string]: RestorableValue };

function restorePayload(value: RestorableValue, vault: Vault, missing: string[]): RestorableValue {
  if (typeof value === "string") {
    const result = restore(value, vault);
    missing.push(...result.unknown);
    return result.text;
  }
  if (Array.isArray(value)) return value.map((entry) => restorePayload(entry, vault, missing));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, restorePayload(entry, vault, missing)]),
    );
  }
  return value;
}

export async function prepareCreateEvent(
  db: Database,
  userId: string,
  raw: Record<string, unknown>,
  options: { timeZone?: string; ctx?: CalendarMaskContext } = {},
): Promise<{ payload: CreateEventPayload } | { error: string }> {
  const ctx = options.ctx ?? createCalendarMaskContext(new Vault());
  const missing: string[] = [];
  const restored = restorePayload(raw as RestorableValue, ctx.vault, missing);
  if (missing.length > 0) {
    return { error: "The event contains a placeholder that is not known in this session." };
  }
  const parsed = proposeEventArgsSchema.safeParse(restored);
  if (!parsed.success) {
    return { error: `Invalid event: ${describeIssues(parsed.error)}` };
  }
  const summary = cleanText(parsed.data.summary) ?? cleanText(parsed.data.title);
  if (!summary) return { error: "Event summary is required." };
  const target = await resolveCalendarTarget(db, userId, {
    accountId: parsed.data.accountId,
    calendarId: parsed.data.calendarId,
  });
  if ("error" in target) return target;
  const timeZone = resolveTimeZone(options.timeZone);
  const schedule = parseSchedule(parsed.data.start, parsed.data.end, timeZone);
  if ("error" in schedule) return schedule;
  const attendees = await resolveAttendees(
    db,
    userId,
    parsed.data.attendees,
    createCalendarMasker(ctx),
  );
  if ("error" in attendees) return attendees;
  const description = cleanText(parsed.data.description);
  const location = cleanText(parsed.data.location);
  const payload: CreateEventPayload = {
    accountId: target.accountId,
    calendarId: target.calendarId,
    summary,
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    start: schedule.start,
    end: schedule.end,
    allDay: schedule.allDay,
    attendees,
  };
  const checked = createEventSchema.safeParse(payload);
  if (!checked.success) return { error: `Invalid event: ${describeIssues(checked.error)}` };
  return { payload: checked.data };
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneLine(text: string, max: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}...` : compact;
}

function attendeeLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) {
      labels.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const record = entry as { email?: unknown; name?: unknown };
      const name = textOf(record.name).trim();
      const email = textOf(record.email).trim();
      if (name && email) labels.push(`${name} <${email}>`);
      else if (email) labels.push(email);
      else if (name) labels.push(name);
    }
  }
  return labels;
}

/** Readable queue preview, tolerant of an edited payload that no longer parses. */
export function previewCreateEvent(payload: Record<string, unknown>): string {
  const lines = [`Summary: ${textOf(payload.summary).trim() || "Untitled event"}`];
  const start = textOf(payload.start).trim();
  const end = textOf(payload.end).trim();
  if (payload.allDay === true) lines.push("All day");
  if (start) lines.push(`Start: ${start}`);
  if (end) lines.push(`End: ${end}`);
  const location = textOf(payload.location).trim();
  if (location) lines.push(`Location: ${oneLine(location, 200)}`);
  const attendees = attendeeLabels(payload.attendees);
  if (attendees.length) lines.push(`Attendees: ${attendees.join(", ")}`);
  const description = textOf(payload.description).trim();
  if (description) lines.push(oneLine(description, 280));
  return lines.join("\n");
}

function parseStoredSchedule(
  data: CreateEventPayload,
): { start: string | Date; end: string | Date } | { error: string } {
  const start = data.start.trim();
  const end = data.end.trim();
  if (data.allDay) {
    if (!DATE_ONLY.test(start) || !DATE_ONLY.test(end)) {
      return { error: "all-day start and end must be dates as YYYY-MM-DD" };
    }
    const range = parseCalendarEventRange(start, end, "UTC");
    if ("error" in range) return range;
    return { start, end };
  }
  if (!DATE_TIME.test(start) || !DATE_TIME.test(end)) {
    return { error: "start and end must be ISO 8601 date-times with a time zone" };
  }
  const range = parseCalendarEventRange(start, end, "UTC");
  if ("error" in range) return range;
  return { start: range.start, end: range.end };
}

export function auditEventResult(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const event = result as {
    id?: unknown;
    uid?: unknown;
    calendarId?: unknown;
    start?: unknown;
    end?: unknown;
    allDay?: unknown;
  };
  if (typeof event.id !== "string") return undefined;
  return {
    id: event.id,
    ...(typeof event.uid === "string" ? { uid: event.uid } : {}),
    ...(typeof event.calendarId === "string" ? { calendarId: event.calendarId } : {}),
    ...(typeof event.start === "string" ? { start: event.start } : {}),
    ...(typeof event.end === "string" ? { end: event.end } : {}),
    ...(typeof event.allDay === "boolean" ? { allDay: event.allDay } : {}),
  };
}

async function maskPayload(payload: Record<string, unknown>, ctx: CalendarMaskContext) {
  const out: Record<string, unknown> = {};
  for (const key of ["accountId", "calendarId", "start", "end"] as const) {
    if (typeof payload[key] === "string") out[key] = payload[key];
  }
  if (typeof payload.allDay === "boolean") out.allDay = payload.allDay;
  if (typeof payload.summary === "string") out.summary = await maskText(payload.summary, ctx);
  if (typeof payload.description === "string") {
    out.description = await maskText(payload.description, ctx);
  }
  if (typeof payload.location === "string") out.location = await maskText(payload.location, ctx);
  if (Array.isArray(payload.attendees)) {
    const masked: Record<string, string>[] = [];
    for (const entry of payload.attendees) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { email?: unknown; name?: unknown };
      const email = textOf(record.email);
      if (!email) continue;
      const name = textOf(record.name);
      masked.push({
        email: maskEmail(email, ctx),
        ...(name ? { name: maskPerson(name, ctx) } : {}),
      });
    }
    out.attendees = masked;
  }
  return out;
}

async function maskResult(result: unknown, ctx: CalendarMaskContext) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const source = result as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["id", "uid", "calendarId", "start", "end"] as const) {
    if (typeof source[key] === "string") out[key] = source[key];
  }
  if (typeof source.allDay === "boolean") out.allDay = source.allDay;
  if (typeof source.summary === "string") out.summary = await maskText(source.summary, ctx);
  return out;
}

export async function createEventProposalView(proposal: Proposal, ctx: CalendarMaskContext) {
  registerAttendeeNames(proposal.payload.attendees, ctx);
  return {
    id: proposal.id,
    actionType: proposal.actionType,
    summary: await maskText(proposal.summary, ctx),
    payload: await maskPayload(proposal.payload, ctx),
    status: proposal.status,
    actor: proposal.actor,
    result: await maskResult(proposal.result, ctx),
    error: proposal.error ? "Action failed. Open the approval queue for details." : null,
    createdAt: proposal.createdAt,
  };
}

export function createEventType(
  options: CalendarProposalOptions,
  ctx: CalendarMaskContext,
): ProposalType {
  const { db, encryptionKey, open } = options;
  return {
    actionType: "create_event",
    schema: createEventSchema,
    preview: previewCreateEvent,
    auditResult: auditEventResult,
    modelView: (proposal) => createEventProposalView(proposal, ctx),
    async prepare(payload, context) {
      return prepareCreateEvent(context.db, context.userId, payload, {
        timeZone: context.timeZone,
        ctx,
      });
    },
    async execute(payload, proposal) {
      const parsed = createEventSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`Invalid event proposal: ${describeIssues(parsed.error)}`);
      }
      const data = parsed.data;
      const schedule = parseStoredSchedule(data);
      if ("error" in schedule) throw new Error(`Invalid event proposal: ${schedule.error}`);
      const target = await resolveCalendarTarget(db, proposal.userId, {
        accountId: data.accountId,
        calendarId: data.calendarId,
      });
      if ("error" in target) throw new Error(target.error);
      const created = await createCalendarEvent(
        db,
        encryptionKey,
        target.accountId,
        proposal.userId,
        target.calendarId,
        {
          uid: `${proposal.id}@atlas`,
          summary: data.summary,
          ...(data.description ? { description: data.description } : {}),
          ...(data.location ? { location: data.location } : {}),
          start: schedule.start,
          end: schedule.end,
          allDay: data.allDay,
          attendees: data.attendees.map((attendee) => ({
            email: attendee.email,
            ...(attendee.name ? { name: attendee.name } : {}),
          })),
        },
        open,
      );
      return {
        id: created.uid,
        uid: created.uid,
        resourceHref: created.resourceHref,
        calendarId: data.calendarId,
        summary: created.event.summary ?? data.summary,
        start: created.event.start,
        end: created.event.end,
        allDay: created.event.allDay,
      };
    },
  };
}
