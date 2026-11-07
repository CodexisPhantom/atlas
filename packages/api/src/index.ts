import { atlasAudit } from "@atlas/auth/audit";
import { ORPCError, os } from "@orpc/server";
import { audit } from "evlog";

import type { Context } from "./context";

export const o = os.$context<Context>();

export const publicProcedure = o;

const requireAuth = o.middleware(async ({ context, next, path }) => {
  if (!context.session?.user) {
    audit(
      atlasAudit.AUTH_DENIED({
        actor: { type: "user", id: "anonymous" },
        // AuditInput has no context field; the origin rides on the target.
        target: { id: path.join("."), kind: "procedure", ...context.client },
        outcome: "denied",
        reason: "No session",
      }),
    );
    throw new ORPCError("UNAUTHORIZED");
  }
  return next({
    context: {
      session: context.session,
    },
  });
});

export const protectedProcedure = publicProcedure.use(requireAuth);
