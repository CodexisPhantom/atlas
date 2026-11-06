import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { DatabaseConfig } from "./config";
import { relations } from "./relations";

export type Database = NodePgDatabase<typeof relations>;

export function createDb(env: DatabaseConfig): Database {
  return drizzle(env.DATABASE_URL, { relations });
}
