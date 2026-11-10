import { mailProviders, triageCategories } from "@atlas/db/schema/mail";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { protectedProcedure } from "../index";
import {
  createMailAccount,
  deleteMailAccount,
  listMailAccounts,
  MailAccountDisabledError,
  MailAccountNotFoundError,
  checkMailAccount,
  setMailEnabled,
  setMailPassword,
} from "../mail/accounts";
import { draftLengths, draftReply, draftTones } from "../mail/draft";
import {
  getThread,
  listThreads,
  MailThreadNotFoundError,
  retriageThread,
  TriageUnavailableError,
} from "../mail/inbox";
import { mailErrorMessage } from "../mail/connector";
import { embedPending, searchMail } from "../mail/search";
import { syncMailAccount } from "../mail/sync";

const id = z.object({ id: z.string() });
const password = z.string().min(1).max(500);

/** Maps service errors to API errors. */
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MailAccountNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof MailAccountDisabledError) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    if (error instanceof MailThreadNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof TriageUnavailableError) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    throw error;
  }
}

export const mailRouter = {
  accounts: protectedProcedure.handler(({ context }) =>
    listMailAccounts(context.db, context.session.user.id),
  ),

  /** Stores the account with its encrypted app password, then checks the login. */
  addAccount: protectedProcedure
    .input(
      z.object({
        provider: z.enum(mailProviders),
        email: z.email(),
        username: z.string().max(320).optional(),
        password,
      }),
    )
    .handler(async ({ context, input }) => {
      const account = await createMailAccount(context.db, context.encryptionKey, {
        ...input,
        userId: context.session.user.id,
      });
      return checkMailAccount(
        context.db,
        context.encryptionKey,
        account.id,
        context.session.user.id,
      );
    }),

  /** Re-auth with a new app password. */
  setPassword: protectedProcedure.input(id.extend({ password })).handler(({ context, input }) =>
    guard(async () => {
      await setMailPassword(
        context.db,
        context.encryptionKey,
        input.id,
        context.session.user.id,
        input.password,
      );
      return checkMailAccount(context.db, context.encryptionKey, input.id, context.session.user.id);
    }),
  ),

  setEnabled: protectedProcedure
    .input(id.extend({ enabled: z.boolean() }))
    .handler(({ context, input }) =>
      guard(() => setMailEnabled(context.db, input.id, context.session.user.id, input.enabled)),
    ),

  check: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() =>
        checkMailAccount(context.db, context.encryptionKey, input.id, context.session.user.id),
      ),
    ),

  /** Syncs now. A provider failure returns its message; the sync already recorded it on the account. */
  sync: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(async () => {
      try {
        const stats = await syncMailAccount(
          context.db,
          context.encryptionKey,
          input.id,
          context.session.user.id,
        );
        if (context.embedder) {
          await embedPending(context.db, context.embedder, context.session.user.id).catch(
            (error) => console.error("mail embedding failed:", error),
          );
        }
        return { stats, error: null };
      } catch (error) {
        if (error instanceof MailAccountNotFoundError || error instanceof MailAccountDisabledError) {
          throw error;
        }
        return { stats: null, error: mailErrorMessage(error) };
      }
    }),
  ),

  /** Inbox from the mirror, newest first. `cursor` is the `nextCursor` of the previous page. */
  threads: protectedProcedure
    .input(
      z.object({
        category: z.enum(triageCategories).optional(),
        accountId: z.string().optional(),
        scope: z.enum(["inbox", "all"]).default("inbox"),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.number().int().min(0).optional(),
      }),
    )
    .handler(({ context, input }) => listThreads(context.db, context.session.user.id, input)),

  /** Full-text plus semantic search over the mirror, one row per thread, best match first. */
  search: protectedProcedure
    .input(
      z.object({
        query: z.string().trim().min(1).max(500),
        accountId: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .handler(({ context, input }) => searchMail(context.db, context.embedder, context.session.user.id, input)),

  /** One thread with all its messages, oldest first. */
  thread: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => getThread(context.db, context.session.user.id, input.id)),
    ),

  /** Runs the model on one thread now. A model failure comes back as `error`; the thread keeps its old verdict. */
  triage: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() =>
        retriageThread(context.db, context.ai, context.session.user.id, input.id, {
          privacy: context.mailPrivacy,
          key: context.encryptionKey,
        }),
      ),
    ),

  /** Drafts a reply with the model and files it as a `send_email` proposal for approval. */
  draftReply: protectedProcedure
    .input(
      z.object({
        threadId: z.string(),
        tone: z.enum(draftTones).default("neutral"),
        length: z.enum(draftLengths).default("medium"),
        instructions: z.string().trim().max(1000).optional(),
      }),
    )
    .handler(({ context, input }) =>
      guard(async () => {
        if (!context.ai) throw new TriageUnavailableError();
        const { threadId, ...options } = input;
        return draftReply(context.db, context.ai, context.session.user.id, threadId, {
          ...options,
          privacy: context.mailPrivacy,
          key: context.encryptionKey,
        });
      }),
    ),

  removeAccount: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => deleteMailAccount(context.db, input.id, context.session.user.id)),
    ),
};
