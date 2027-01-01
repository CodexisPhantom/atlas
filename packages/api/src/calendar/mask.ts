import { pseudonymize, type PseudonymizeOptions, type Vault } from "@atlas/privacy";

export type CalendarMaskContext = { options: PseudonymizeOptions; vault: Vault };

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
