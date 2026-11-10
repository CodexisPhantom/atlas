import type { Context as ApiContext } from "@atlas/api/context";
import type { Context as HonoContext } from "hono";

import { encryptionKey } from "./encryption";
import { mailPrivacy } from "./privacy";
import { ai, auth, db, embedder } from "./services";

const key = encryptionKey();

export type CreateContextOptions = {
  context: HonoContext;
};

export async function createContext({ context }: CreateContextOptions): Promise<ApiContext> {
  const session = await auth.api.getSession({
    headers: context.req.raw.headers,
  });
  return {
    db,
    session,
    ai,
    embedder,
    encryptionKey: key,
    mailPrivacy,
    client: {
      ip:
        context.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
        context.req.header("x-real-ip"),
      userAgent: context.req.header("user-agent"),
    },
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
