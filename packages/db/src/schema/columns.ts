import { customType } from "drizzle-orm/pg-core";

/** Postgres full-text search vector, generated from a table's content. */
export const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
