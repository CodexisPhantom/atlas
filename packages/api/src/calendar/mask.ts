import { parseName, pseudonymize, type PseudonymizeOptions, type Vault } from "@atlas/privacy";

import type { ContactMasker } from "../contacts/manage";
import { HEADERS_ONLY, type MailPrivacyConfig } from "../mail/privacy-config";
import { maskOptions } from "../mail/triage";

export type CalendarMaskContext = { options: PseudonymizeOptions; vault: Vault };

export function createCalendarMaskContext(
  vault: Vault,
  privacy: MailPrivacyConfig = HEADERS_ONLY,
): CalendarMaskContext {
  return {
    options: {
      ...maskOptions(privacy),
      clean: false,
      entities: { ...privacy.entities, EMAIL: true },
    },
    vault,
  };
}

export async function maskText(text: string, ctx: CalendarMaskContext): Promise<string> {
  if (!text) return text;
  return (await pseudonymize({ body: text }, ctx.vault, ctx.options)).text;
}

export async function maskNullable(
  text: string | null,
  ctx: CalendarMaskContext,
): Promise<string | null> {
  return text === null ? null : maskText(text, ctx);
}

export function maskPerson(text: string, ctx: CalendarMaskContext): string {
  if (!text) return text;
  const person = parseName(text);
  return person ? ctx.vault.registerPerson(person) : ctx.vault.placeholderFor("PERSON", text);
}

export function maskEmail(text: string, ctx: CalendarMaskContext): string {
  if (!text) return text;
  return ctx.vault.placeholderFor("EMAIL", text);
}

export function registerAttendeeNames(value: unknown, ctx: CalendarMaskContext): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) maskPerson(name.trim(), ctx);
  }
}

export function createCalendarMasker(ctx: CalendarMaskContext): ContactMasker {
  return {
    item: (item) => ({
      ...item,
      displayName: maskPerson(item.displayName, ctx),
      organization: item.organization === null ? null : maskPerson(item.organization, ctx),
      emails: item.emails.map((email) => maskEmail(email, ctx)),
      phones: item.phones.map((phone) => ({
        ...phone,
        value: ctx.vault.placeholderFor("PHONE", phone.value),
      })),
    }),
    text: (text) => {
      if (!text) return text;
      if (text.includes("@")) return maskEmail(text, ctx);
      if (/^[+\d][\d\s().-]{5,}$/.test(text)) return ctx.vault.placeholderFor("PHONE", text);
      return maskPerson(text, ctx);
    },
  };
}
