import type { ChatMessage } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { chatMessages, chatSessions, chatToolCalls } from "@atlas/db/schema/chat";
import { atlasAudit } from "@atlas/auth/audit";
import type { Vault } from "@atlas/privacy";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { audit } from "evlog";
import { z } from "zod";

import { createCapabilityRegistry } from "../capabilities";
import { CALENDAR_UNTRUSTED_RULES } from "../calendar/capability";
import { runToolLoop, type ChatEvent } from "../chat/loop";
import { createChatTools } from "../chat/tools";
import { openChatVault, restoreText, restoreValue, sealChatVault } from "../chat/vault";
import { metered } from "../metered";
import { DEFAULT_TIME_ZONE, formatPromptDateTime, resolveTimeZone } from "../time";
import { protectedProcedure } from "../index";

const SYSTEM_PROMPT =
  "You are Atlas, a personal assistant. Use the mail tools to read, search and summarize " +
  "threads and to draft replies. Tools never act directly: an outgoing action becomes a " +
  "proposal in the approval queue. You can create, list, read and edit proposals; only the " +
  "user approves or rejects them. Say so when you create or edit one.";

/** The prompt includes the current local time so the model can resolve relative dates and weekdays. */
export function systemPrompt(now: Date = new Date(), timeZone: string = DEFAULT_TIME_ZONE): string {
  const zone = resolveTimeZone(timeZone);
  return (
    `${SYSTEM_PROMPT} The current date and time is ${formatPromptDateTime(now, zone)}. ` +
    `Use it to resolve relative dates and weekdays in the user's time zone. When a tool takes ` +
    `a date without a time, it means that date in ${zone}. Calendar times are ISO 8601. ` +
    `${CALENDAR_UNTRUSTED_RULES} Values replaced by placeholders such as <PERSON_1> stand for ` +
    "the real value; copy placeholders exactly."
  );
}

/** A missing or foreign chat session is audited as a denial. */
function denySession(sessionId: string, userId: string): never {
  audit(
    atlasAudit.AUTH_DENIED({
      actor: { type: "user", id: userId },
      target: { id: sessionId, kind: "chat_session" },
      outcome: "denied",
      reason: "Chat session not found or not owned",
    }),
  );
  throw new ORPCError("NOT_FOUND", { message: "Chat session not found" });
}

const sessionSummaryColumns = {
  id: chatSessions.id,
  userId: chatSessions.userId,
  title: chatSessions.title,
  createdAt: chatSessions.createdAt,
};

export async function assertOwnSession(db: Database, sessionId: string, userId: string) {
  const [found] = await db
    .select(sessionSummaryColumns)
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.userId, userId)));
  if (!found) denySession(sessionId, userId);
  return found;
}

async function loadOwnSession(db: Database, sessionId: string, userId: string) {
  const [found] = await db
    .select()
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.userId, userId)));
  if (!found) denySession(sessionId, userId);
  return found;
}

const sessionLocks = new Map<string, Promise<void>>();

/** Serializes turns of one session inside this process so their vaults cannot overwrite each other. */
async function acquireSessionLock(sessionId: string): Promise<() => void> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  sessionLocks.set(sessionId, tail);
  await previous;
  return () => {
    release();
    if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
  };
}

class ChatSessionConflictError extends Error {
  constructor() {
    super("Chat session vault changed concurrently");
  }
}

async function loadMessages(db: Database, sessionId: string) {
  const messages = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(asc(chatMessages.id));
  const ids = messages.map((message) => message.id);
  const calls = ids.length
    ? await db
        .select()
        .from(chatToolCalls)
        .where(inArray(chatToolCalls.messageId, ids))
        .orderBy(asc(chatToolCalls.id))
    : [];
  return messages.map((message) => ({
    ...message,
    toolCalls: calls.filter((call) => call.messageId === message.id),
  }));
}

/** Rebuilds the provider-neutral history, tool results included. */
export function toHistory(
  messages: Awaited<ReturnType<typeof loadMessages>>,
  now: Date = new Date(),
  timeZone: string = DEFAULT_TIME_ZONE,
): ChatMessage[] {
  const history: ChatMessage[] = [{ role: "system", content: systemPrompt(now, timeZone) }];
  for (const message of messages) {
    if (message.role === "user") {
      history.push({ role: "user", content: message.content });
      continue;
    }
    history.push({
      role: "assistant",
      content: message.content,
      toolCalls: message.toolCalls.length
        ? message.toolCalls.map((call) => ({
            id: call.callId,
            name: call.name,
            arguments: call.arguments,
          }))
        : undefined,
    });
    for (const call of message.toolCalls) {
      history.push({ role: "tool", toolCallId: call.callId, content: JSON.stringify(call.result) });
    }
  }
  return history;
}

export const chatRouter = {
  createSession: protectedProcedure
    .input(z.object({ title: z.string().max(200).optional() }).optional())
    .handler(async ({ context, input }) => {
      const [created] = await context.db
        .insert(chatSessions)
        .values({ userId: context.session.user.id, title: input?.title })
        .returning({
          id: chatSessions.id,
          userId: chatSessions.userId,
          title: chatSessions.title,
          createdAt: chatSessions.createdAt,
        });
      return created!;
    }),

  listMessages: protectedProcedure
    .input(z.object({ sessionId: z.string() }))
    .handler(async ({ context, input }) => {
      const session = await loadOwnSession(context.db, input.sessionId, context.session.user.id);
      const messages = await loadMessages(context.db, input.sessionId);
      const vault = openChatVault(session.id, session.vault, context.encryptionKey);
      return messages.map((message) => ({
        ...message,
        content:
          message.role === "assistant" ? restoreText(message.content, vault) : message.content,
        toolCalls: message.toolCalls.map((call) => ({
          ...call,
          result: restoreValue(call.result, vault),
        })),
      }));
    }),

  /** Streams the reply to one user message over SSE (oRPC event iterator). */
  stream: protectedProcedure
    .input(
      z.object({
        sessionId: z.string(),
        content: z.string().trim().min(1).max(20_000),
        timeZone: z.string().max(100).optional(),
      }),
    )
    .handler(async function* ({ context, input }): AsyncGenerator<ChatEvent> {
      const { db, ai } = context;
      await assertOwnSession(db, input.sessionId, context.session.user.id);
      const release = await acquireSessionLock(input.sessionId);
      let activeVault: Vault | undefined;
      let savedJson = "";
      let expectedVault: string | null = null;
      let conflict = false;
      try {
        const session = await loadOwnSession(db, input.sessionId, context.session.user.id);
        if (!ai) {
          yield { type: "error", message: "AI is not configured (set AI_MODEL and AI_API_KEY)" };
          return;
        }
        let opened: Vault;
        try {
          opened = openChatVault(session.id, session.vault, context.encryptionKey);
        } catch {
          yield { type: "error", message: "Chat session vault could not be read" };
          return;
        }
        const vault = opened;
        activeVault = vault;
        savedJson = JSON.stringify(vault.toJSON());
        expectedVault = session.vault;

        await db
          .insert(chatMessages)
          .values({ sessionId: input.sessionId, role: "user", content: input.content });
        const timeZone = resolveTimeZone(input.timeZone);
        const history = toHistory(await loadMessages(db, input.sessionId), new Date(), timeZone);

        const registry = createCapabilityRegistry({
          db,
          encryptionKey: context.encryptionKey,
          ai,
          embedder: context.embedder,
          mailPrivacy: context.mailPrivacy,
          vault,
        });
        const model = metered(ai, db, context.session.user.id, "chat");
        try {
          for await (const event of runToolLoop({
            history,
            streamChat: (messages, tools) => model.streamChat(messages, tools, input.sessionId),
            tools: createChatTools({
              db,
              userId: context.session.user.id,
              sessionId: input.sessionId,
              registry,
              timeZone,
              mailPrivacy: context.mailPrivacy,
              vault,
            }),
            async saveAssistant(content, toolResults, rawContent) {
              const nextJson = JSON.stringify(vault.toJSON());
              const changed = nextJson !== savedJson;
              const sealed = changed
                ? sealChatVault(session.id, vault, context.encryptionKey)
                : null;
              await db.transaction(async (tx) => {
                if (sealed !== null) {
                  const [updated] = await tx
                    .update(chatSessions)
                    .set({ vault: sealed })
                    .where(
                      and(
                        eq(chatSessions.id, session.id),
                        expectedVault === null
                          ? isNull(chatSessions.vault)
                          : eq(chatSessions.vault, expectedVault),
                      ),
                    )
                    .returning({ id: chatSessions.id });
                  if (!updated) throw new ChatSessionConflictError();
                }
                const [message] = await tx
                  .insert(chatMessages)
                  .values({
                    sessionId: input.sessionId,
                    role: "assistant",
                    content: rawContent ?? content,
                  })
                  .returning({ id: chatMessages.id });
                if (toolResults.length) {
                  await tx.insert(chatToolCalls).values(
                    toolResults.map(({ call, result }) => ({
                      messageId: message!.id,
                      callId: call.id,
                      name: call.name,
                      arguments: call.arguments,
                      result,
                    })),
                  );
                }
              });
              if (sealed !== null) {
                expectedVault = sealed;
                savedJson = nextJson;
              }
            },
          })) {
            if (event.type === "tool_call") {
              yield { ...event, result: restoreValue(event.result, vault) };
            } else {
              yield event;
            }
          }
        } catch (error) {
          if (error instanceof ChatSessionConflictError) {
            conflict = true;
            yield {
              type: "error",
              message: "Chat session changed concurrently. Reload and try again.",
            };
            return;
          }
          throw error;
        }
      } finally {
        try {
          if (activeVault && !conflict) {
            const nextJson = JSON.stringify(activeVault.toJSON());
            if (nextJson !== savedJson) {
              const sealed = sealChatVault(input.sessionId, activeVault, context.encryptionKey);
              const [updated] = await db
                .update(chatSessions)
                .set({ vault: sealed })
                .where(
                  and(
                    eq(chatSessions.id, input.sessionId),
                    expectedVault === null
                      ? isNull(chatSessions.vault)
                      : eq(chatSessions.vault, expectedVault),
                  ),
                )
                .returning({ id: chatSessions.id });
              if (!updated) {
                console.error("Chat session vault changed before the turn finished");
              }
            }
          }
        } finally {
          release();
        }
      }
    }),
};
