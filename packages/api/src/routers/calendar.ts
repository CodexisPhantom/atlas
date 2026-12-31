import { calProviders } from "@atlas/db/schema/calendar";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import {
  CalendarAccountDisabledError,
  CalendarAccountNotFoundError,
  checkCalendarAccount,
  createCalendarAccount,
  deleteCalendarAccount,
  listCalendarAccounts,
  setCalendarEnabled,
  setCalendarPassword,
} from "../calendar/accounts";
import { calendarErrorMessage } from "../calendar/connector";
import { findCalendarConflicts } from "../calendar/conflicts";
import { listCalendarEvents, parseCalendarEventRange } from "../calendar/events";
import { CalendarNotFoundError, syncCalendarAccount } from "../calendar/sync";
import { protectedProcedure } from "../index";

const id = z.object({ id: z.string() });
const password = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim().length > 0, { message: "App password is required" });

/** Maps service errors to API errors. */
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CalendarAccountNotFoundError || error instanceof CalendarNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof CalendarAccountDisabledError) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    throw error;
  }
}

export const calendarRouter = {
  accounts: protectedProcedure.handler(({ context }) =>
    listCalendarAccounts(context.db, context.session.user.id),
  ),

  /** Events mirrored from the caller's calendars in `[start, end)`, oldest first. */
  events: protectedProcedure
    .input(
      z.object({
        start: z.string().min(1).max(64),
        end: z.string().min(1).max(64),
        timeZone: z.string().max(100).optional(),
      }),
    )
    .handler(({ context, input }) => {
      const range = parseCalendarEventRange(input.start, input.end, input.timeZone);
      if ("error" in range) throw new ORPCError("BAD_REQUEST", { message: range.error });
      return listCalendarEvents(context.db, context.session.user.id, range);
    }),

  /** Events of the caller that overlap a proposed period. Reads the mirror only. */
  conflicts: protectedProcedure
    .input(
      z.object({
        start: z.string().min(1).max(64),
        end: z.string().min(1).max(64),
        timeZone: z.string().max(100).optional(),
      }),
    )
    .handler(({ context, input }) => {
      const range = parseCalendarEventRange(input.start, input.end, input.timeZone);
      if ("error" in range) throw new ORPCError("BAD_REQUEST", { message: range.error });
      return findCalendarConflicts(context.db, context.session.user.id, range);
    }),

  /** Stores the account with its encrypted app password, then checks the login. */
  addAccount: protectedProcedure
    .input(
      z.object({
        provider: z.enum(calProviders),
        email: z.email(),
        username: z.string().trim().min(1).max(320),
        password,
      }),
    )
    .handler(async ({ context, input }) => {
      const account = await createCalendarAccount(context.db, context.encryptionKey, {
        ...input,
        userId: context.session.user.id,
      });
      return checkCalendarAccount(
        context.db,
        context.encryptionKey,
        account.id,
        context.session.user.id,
      );
    }),

  /** Re-auth with a new app password. */
  setPassword: protectedProcedure.input(id.extend({ password })).handler(({ context, input }) =>
    guard(async () => {
      await setCalendarPassword(
        context.db,
        context.encryptionKey,
        input.id,
        context.session.user.id,
        input.password,
      );
      return checkCalendarAccount(
        context.db,
        context.encryptionKey,
        input.id,
        context.session.user.id,
      );
    }),
  ),

  setEnabled: protectedProcedure
    .input(id.extend({ enabled: z.boolean() }))
    .handler(({ context, input }) =>
      guard(() => setCalendarEnabled(context.db, input.id, context.session.user.id, input.enabled)),
    ),

  check: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() =>
        checkCalendarAccount(context.db, context.encryptionKey, input.id, context.session.user.id),
      ),
    ),

  /** Syncs now. A provider failure returns its message; the sync already recorded it on the account. */
  sync: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(async () => {
      try {
        const stats = await syncCalendarAccount(
          context.db,
          context.encryptionKey,
          input.id,
          context.session.user.id,
        );
        return { stats, error: null };
      } catch (error) {
        if (
          error instanceof CalendarAccountNotFoundError ||
          error instanceof CalendarAccountDisabledError
        ) {
          throw error;
        }
        return { stats: null, error: calendarErrorMessage(error) };
      }
    }),
  ),

  removeAccount: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => deleteCalendarAccount(context.db, input.id, context.session.user.id)),
    ),
};
