import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { createTestDb } from "./test-db";

test("committed migrations enable the pgvector type", async () => {
  const db = await createTestDb("u1");
  const { rows } = (await db.execute(sql`select '[1,2,3]'::vector <-> '[1,2,4]'::vector as d`)) as unknown as {
    rows: { d: number }[];
  };
  expect(rows[0]?.d).toBe(1);
});
