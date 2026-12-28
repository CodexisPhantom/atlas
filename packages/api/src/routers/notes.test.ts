import type { Database } from "@atlas/db";
import { user } from "@atlas/db/schema/auth";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";

import type { Context } from "../context";
import { createNote } from "../notes/service";
import { createTestDb } from "../test-db";
import { notesRouter } from "./notes";

let db: Database;
beforeAll(async () => {
  db = await createTestDb("u1");
  await db.insert(user).values({ id: "u2", name: "Bob", email: "u2@test.dev" });
});

const contextFor = (id: string) =>
  ({
    session: { user: { id } },
    db,
    client: { ip: "127.0.0.1" },
  }) as unknown as Context;

describe("notes router", () => {
  test("search and list only return the caller's notes", async () => {
    const mine = await createNote(db, "u1", { content: "Renew the passport in March" });
    await createNote(db, "u2", { content: "Renew the passport too" });

    const hits = await call(
      notesRouter.search,
      { query: "passport", limit: 10 },
      { context: contextFor("u1") },
    );
    expect(hits.map((note) => note.id)).toEqual([mine.id]);
    expect(hits[0]!.highlight).toContain("«passport»");

    const listed = await call(notesRouter.list, { limit: 10 }, { context: contextFor("u2") });
    expect(listed.map((note) => note.content)).toEqual(["Renew the passport too"]);
  });
});
