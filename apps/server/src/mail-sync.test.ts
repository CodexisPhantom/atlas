import { expect, test } from "bun:test";

import { startMailSync } from "./mail-sync";

test("a tick still running blocks the next one", async () => {
  let calls = 0;
  let release = () => {};
  const sync = () =>
    new Promise<[]>((resolve) => {
      calls++;
      release = () => resolve([]);
    });
  const stop = startMailSync({} as never, new Uint8Array(), 5, null, sync as never);
  await Bun.sleep(40);
  expect(calls).toBe(1);
  release();
  await Bun.sleep(12);
  expect(calls).toBe(2);
  stop();
});

test("a tick triages after syncing, only when a model is configured", async () => {
  const order: string[] = [];
  const sync = async () => (order.push("sync"), []);
  const triage = async () => (order.push("triage"), { triaged: 0, failed: 0 });
  const stopNoAi = startMailSync({} as never, new Uint8Array(), 5, null, sync as never, triage);
  await Bun.sleep(20);
  stopNoAi();
  expect(order.includes("triage")).toBe(false);
  order.length = 0;
  const stop = startMailSync({} as never, new Uint8Array(), 5, {} as never, sync as never, triage);
  await Bun.sleep(20);
  stop();
  expect(order.slice(0, 2)).toEqual(["sync", "triage"]);
});
