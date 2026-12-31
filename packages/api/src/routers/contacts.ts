import type { Database } from "@atlas/db";
import { cardProviders } from "@atlas/db/schema/contacts";
import { atlasAudit } from "@atlas/auth/audit";
import { ORPCError } from "@orpc/server";
import { audit } from "evlog";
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
import { createProposal, type Proposal } from "../approvals/service";
import { createCapabilityRegistry, type CapabilityRegistry } from "../capabilities";
import { cardErrorMessage } from "../contacts/connector";
import { ContactNotFoundError, getContact, listContacts } from "../contacts/directory";
import {
  ContactChangeError,
  contactInputSchema,
  prepareCreateContact,
  prepareDeleteContact,
  prepareEditContact,
} from "../contacts/manage";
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

async function guard<T>(
  run: () => Promise<T>,
  denied?: { id: string; userId: string },
): Promise<T> {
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
      if (denied) {
        audit(
          atlasAudit.AUTH_DENIED({
            actor: { type: "user", id: denied.userId },
            target: { id: denied.id, kind: "contact" },
            outcome: "denied",
            reason: "Contact not found or not owned",
          }),
        );
      }
      throw new ORPCError("NOT_FOUND", { message: error.message });
    }
    if (error instanceof ContactChangeError) {
      throw new ORPCError("BAD_REQUEST", { message: error.message });
    }
    throw error;
  }
}

function withPreview(registry: CapabilityRegistry, proposal: Proposal) {
  return { ...proposal, preview: registry.preview(proposal.actionType, proposal.payload) };
}

async function proposeContactChange(
  context: { db: Database; encryptionKey: Uint8Array; session: { user: { id: string } } },
  actionType: string,
  summary: string,
  payload: Record<string, unknown>,
) {
  const registry = createCapabilityRegistry({
    db: context.db,
    encryptionKey: context.encryptionKey,
  });
  const proposal = await createProposal(
    context.db,
    {
      userId: context.session.user.id,
      actor: "user",
      actionType,
      summary,
      payload,
      idempotencyKey: crypto.randomUUID(),
    },
    registry,
  );
  return withPreview(registry, proposal);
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
      guard(() => getContact(context.db, context.session.user.id, input.id), {
        id: input.id,
        userId: context.session.user.id,
      }),
    ),

  /** Creates a pending proposal; the contact is written to the provider on approval. */
  create: protectedProcedure
    .input(
      contactInputSchema.extend({
        accountId: z.string().trim().min(1).optional(),
        addressBook: z.string().trim().min(1).optional(),
      }),
    )
    .handler(({ context, input }) =>
      guard(async () => {
        const { accountId, addressBook, ...fields } = input;
        const prepared = await prepareCreateContact(context.db, context.session.user.id, {
          ...fields,
          accountId,
          addressBook,
        });
        if ("error" in prepared) throw new ContactChangeError(prepared.error);
        return proposeContactChange(
          context,
          "create_contact",
          `Create contact "${prepared.payload.after.displayName}"`,
          prepared.payload,
        );
      }),
    ),

  /** Creates a pending proposal showing the old and new values of one address book card. */
  edit: protectedProcedure
    .input(z.object({ id: z.string().trim().min(1), contact: contactInputSchema }))
    .handler(({ context, input }) =>
      guard(
        async () => {
          const prepared = await prepareEditContact(
            context.db,
            context.session.user.id,
            input.id,
            input.contact,
          );
          if ("error" in prepared) throw new ContactChangeError(prepared.error);
          return proposeContactChange(
            context,
            "edit_contact",
            `Edit contact "${prepared.payload.before.displayName}"`,
            prepared.payload,
          );
        },
        { id: input.id, userId: context.session.user.id },
      ),
    ),

  /** Creates a pending proposal to delete one address book card. */
  delete: protectedProcedure
    .input(z.object({ id: z.string().trim().min(1) }))
    .handler(({ context, input }) =>
      guard(
        async () => {
          const prepared = await prepareDeleteContact(
            context.db,
            context.session.user.id,
            input.id,
          );
          if ("error" in prepared) throw new ContactChangeError(prepared.error);
          return proposeContactChange(
            context,
            "delete_contact",
            `Delete contact "${prepared.payload.before.displayName}"`,
            prepared.payload,
          );
        },
        { id: input.id, userId: context.session.user.id },
      ),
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
