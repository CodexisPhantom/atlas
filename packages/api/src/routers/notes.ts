import { z } from "zod";

import { protectedProcedure } from "../index";
import { listNotes, searchNotes } from "../notes/service";

export const notesRouter = {
  /** Full-text search over the caller's notes, best match first. */
  search: protectedProcedure
    .input(
      z.object({
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .handler(({ context, input }) =>
      searchNotes(context.db, context.session.user.id, input),
    ),

  /** The caller's notes, optionally narrowed to one message, event or contact link. */
  list: protectedProcedure
    .input(
      z
        .object({
          messageId: z.string().optional(),
          eventId: z.string().optional(),
          contactId: z.string().optional(),
          limit: z.number().int().min(1).max(100).default(50),
        })
        .optional(),
    )
    .handler(({ context, input }) =>
      listNotes(context.db, context.session.user.id, input ?? {}),
    ),
};
