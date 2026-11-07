import type { Context as ApiContext } from "@atlas/api/context";
import type { Context as HonoContext } from "hono";

import { ai, auth, db } from "./services";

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
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
