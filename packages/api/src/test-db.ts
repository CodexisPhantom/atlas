import type { Database } from "@atlas/db";
import { relations } from "@atlas/db/relations";
import { user } from "@atlas/db/schema/auth";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

/** In-memory Postgres running the committed migrations, with one user. Tests only. */
export async function createTestDb(userId: string): Promise<Database> {
  const db = drizzle({ client: new PGlite({ extensions: { vector } }), relations });
  await migrate(db, { migrationsFolder: `${import.meta.dir}/../../db/src/migrations` });
  await db.insert(user).values({ id: userId, name: "Ada", email: `${userId}@test.dev` });
  return db as unknown as Database;
}
