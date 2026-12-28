import type { Database } from "@atlas/db";
import { call } from "@orpc/server";
import { beforeAll, describe, expect, test } from "bun:test";

import type { Context } from "../context";
import { createTestDb } from "../test-db";
import { approvalsRouter } from "./approvals";

let db: Database;
const userId = "u1";
const key = new Uint8Array(32).fill(5);

beforeAll(async () => {
  db = await createTestDb(userId);
});

function context() {
  return {
    session: { user: { id: userId } },
    db,
    encryptionKey: key,
    client: { ip: "203.0.113.7", userAgent: "test" },
  } as unknown as Context;
}

describe("approvals router", () => {
  test("create refuses an unknown action type with BAD_REQUEST", async () => {
    await expect(
      call(
        approvalsRouter.create,
        { actionType: "missing_type", summary: "Missing", payload: {} },
        { context: context(), path: ["approvals", "create"] },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("create, list, edit and reject return the registry preview", async () => {
    const created = await call(
      approvalsRouter.create,
      { actionType: "send_email", summary: "Email", payload: { to: "m@x.y" } },
      { context: context(), path: ["approvals", "create"] },
    );
    expect(created).toMatchObject({ preview: "To: m@x.y" });

    const listed = await call(approvalsRouter.list, undefined, {
      context: context(),
      path: ["approvals", "list"],
    });
    expect(listed.find((proposal) => proposal.id === created.id)).toMatchObject({
      preview: "To: m@x.y",
    });

    const edited = await call(
      approvalsRouter.edit,
      { id: created.id, payload: { to: "new@x.y", subject: "Hi" } },
      { context: context(), path: ["approvals", "edit"] },
    );
    expect(edited).toMatchObject({ preview: "To: new@x.y\nSubject: Hi" });

    const rejected = await call(
      approvalsRouter.reject,
      { id: created.id },
      { context: context(), path: ["approvals", "reject"] },
    );
    expect(rejected).toMatchObject({ preview: "To: new@x.y\nSubject: Hi" });
  });

  test("approve returns the registry preview", async () => {
    const created = await call(
      approvalsRouter.create,
      { actionType: "send_email", summary: "Bad address", payload: { to: "not-an-email" } },
      { context: context(), path: ["approvals", "create"] },
    );
    const approved = await call(
      approvalsRouter.approve,
      { id: created.id, updatedAt: created.updatedAt },
      { context: context(), path: ["approvals", "approve"] },
    );
    expect(approved).toMatchObject({ status: "failed", preview: "To: not-an-email" });
  });

  test("approve refuses a stale updatedAt after an edit", async () => {
    const created = await call(
      approvalsRouter.create,
      { actionType: "send_email", summary: "Email", payload: { to: "m@x.y" } },
      { context: context(), path: ["approvals", "create"] },
    );
    const edited = await call(
      approvalsRouter.edit,
      { id: created.id, payload: { to: "not-an-email", subject: "Changed" } },
      { context: context(), path: ["approvals", "edit"] },
    );
    await expect(
      call(
        approvalsRouter.approve,
        { id: created.id, updatedAt: created.updatedAt },
        { context: context(), path: ["approvals", "approve"] },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const approved = await call(
      approvalsRouter.approve,
      { id: created.id, updatedAt: edited.updatedAt },
      { context: context(), path: ["approvals", "approve"] },
    );
    expect(approved).toMatchObject({ status: "failed", preview: "To: not-an-email\nSubject: Changed" });
  });

  test("a proposal cannot be approved twice", async () => {
    const created = await call(
      approvalsRouter.create,
      { actionType: "send_email", summary: "Double", payload: { to: "not-an-email" } },
      { context: context(), path: ["approvals", "create"] },
    );
    const approved = await call(
      approvalsRouter.approve,
      { id: created.id, updatedAt: created.updatedAt },
      { context: context(), path: ["approvals", "approve"] },
    );
    expect(approved.status).toBe("failed");
    for (const updatedAt of [created.updatedAt, approved.updatedAt]) {
      await expect(
        call(
          approvalsRouter.approve,
          { id: created.id, updatedAt },
          { context: context(), path: ["approvals", "approve"] },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });
});
