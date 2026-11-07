import type { Database } from "@atlas/db";
import * as schema from "@atlas/db/schema/auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { betterAuth } from "better-auth";
import { audit } from "evlog";
import { APIError } from "better-auth/api";

import { atlasAudit } from "./audit";

export type AuthConfig = {
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  CORS_ORIGIN: string;
};

/** Single-user instance: first registration claims it, later ones get 403. */
export async function assertSingleUser(database: Database) {
  const existing = await database.query.user.findFirst({ columns: { id: true } });
  if (existing) {
    audit(
      atlasAudit.AUTH_DENIED({
        actor: { type: "user", id: "anonymous" },
        target: { id: "sign-up" },
        outcome: "denied",
        reason: "Sign-up is closed",
      }),
    );
    throw new APIError("FORBIDDEN", { message: "Sign-up is closed" });
  }
}

export function createAuth(
  env: AuthConfig,
  database: Database,
  desktopOrigins: readonly string[] = [],
) {
  return betterAuth({
    database: drizzleAdapter(database, {
      provider: "pg",
      schema,
    }),
    trustedOrigins: [env.CORS_ORIGIN, ...desktopOrigins],
    emailAndPassword: { enabled: true, revokeSessionsOnPasswordReset: true },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    databaseHooks: {
      user: { create: { before: async () => assertSingleUser(database) } },
    },
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    advanced: {
      // sameSite none: web and Tauri desktop origins differ from the API origin; requires secure.
      defaultCookieAttributes: {
        sameSite: "none",
        secure: true,
        httpOnly: true,
      },
    },
    plugins: [],
  });
}

export type Session = ReturnType<typeof createAuth>["$Infer"]["Session"];
