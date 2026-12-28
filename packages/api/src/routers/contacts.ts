import { cardProviders } from "@atlas/db/schema/contacts";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import {
  CardAccountDisabledError,
  CardAccountNotFoundError,
  checkCardAccount,
  createCardAccount,
  deleteCardAccount,
  listCardAccounts,
  setCardEnabled,
  setCardPassword,
} from "../contacts/accounts";
import { cardErrorMessage } from "../contacts/connector";
import { ContactNotFoundError, getContact, listContacts } from "../contacts/directory";
import { syncCardAccount } from "../contacts/sync";
import { protectedProcedure } from "../index";

const id = z.object({ id: z.string().trim().min(1) });
const username = z
  .string()
  .trim()
  .min(1)
  .max(320)
  .refine((value) => !value.includes(":"), { message: "Username cannot contain a colon" });
const password = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim().length > 0, { message: "Password cannot be blank" });

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CardAccountNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof CardAccountDisabledError) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    if (error instanceof ContactNotFoundError) {
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    throw error;
  }
}

export const contactsRouter = {
  accounts: protectedProcedure.handler(({ context }) =>
    listCardAccounts(context.db, context.session.user.id),
  ),

  /** One merged list from the address-book mirror and the mail mirror. */
  list: protectedProcedure
    .input(
      z.object({
        query: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.number().int().min(0).optional(),
      }),
    )
    .handler(({ context, input }) => listContacts(context.db, context.session.user.id, input)),

  /** One contact with details, threads, events and last interaction. */
  get: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => getContact(context.db, context.session.user.id, input.id)),
    ),

  /** Stores the account with its encrypted app password, then checks the login. */
  addAccount: protectedProcedure
    .input(
      z.object({
        provider: z.enum(cardProviders),
        username,
        password,
      }),
    )
    .handler(async ({ context, input }) => {
      const account = await createCardAccount(context.db, context.encryptionKey, {
        ...input,
        userId: context.session.user.id,
      });
      return checkCardAccount(
        context.db,
        context.encryptionKey,
        account.id,
        context.session.user.id,
      );
    }),

  setPassword: protectedProcedure.input(id.extend({ password })).handler(({ context, input }) =>
    guard(async () => {
      await setCardPassword(
        context.db,
        context.encryptionKey,
        input.id,
        context.session.user.id,
        input.password,
      );
      return checkCardAccount(context.db, context.encryptionKey, input.id, context.session.user.id);
    }),
  ),

  setEnabled: protectedProcedure
    .input(id.extend({ enabled: z.boolean() }))
    .handler(({ context, input }) =>
      guard(() => setCardEnabled(context.db, input.id, context.session.user.id, input.enabled)),
    ),

  check: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() =>
        checkCardAccount(context.db, context.encryptionKey, input.id, context.session.user.id),
      ),
    ),

  sync: protectedProcedure.input(id).handler(({ context, input }) =>
    guard(async () => {
      try {
        const stats = await syncCardAccount(
          context.db,
          context.encryptionKey,
          input.id,
          context.session.user.id,
        );
        return { stats, error: null };
      } catch (error) {
        if (
          error instanceof CardAccountNotFoundError ||
          error instanceof CardAccountDisabledError
        ) {
          throw error;
        }
        return { stats: null, error: cardErrorMessage(error) };
      }
    }),
  ),

  removeAccount: protectedProcedure
    .input(id)
    .handler(({ context, input }) =>
      guard(() => deleteCardAccount(context.db, input.id, context.session.user.id)),
    ),
};
