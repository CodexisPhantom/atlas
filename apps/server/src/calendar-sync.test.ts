import { expect, test } from "bun:test";

import { startCalendarSync } from "./calendar-sync";

test("a tick still running blocks the next one", async () => {
  let calls = 0;
  let release = () => {};
  const sync = () =>
    new Promise<[]>((resolve) => {
      calls++;
      release = () => resolve([]);
    });
  const stop = startCalendarSync({} as never, new Uint8Array(), 5, sync as never);
  await Bun.sleep(40);
  expect(calls).toBe(1);
  release();
  await Bun.sleep(12);
  expect(calls).toBe(2);
  stop();
});
