import type { Session } from "@atlas/auth";
import type { Database } from "@atlas/db";

export type Context = {
  session: Session | null;
  db: Database;
};
