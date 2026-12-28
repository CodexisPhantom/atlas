import { expect, spyOn, test } from "bun:test";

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

test("logs the Postgres reason instead of the query text", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const error = new Error("Failed query: select * from cal_events", {
      cause: new Error('relation "cal_events" does not exist'),
    });
    const sync = () => Promise.reject(error);
    const stop = startCalendarSync({} as never, new Uint8Array(), 5, sync as never);
    await Bun.sleep(20);
    stop();
    expect(logged).toHaveBeenCalledWith(
      "Calendar sync tick failed:",
      'relation "cal_events" does not exist',
    );
    expect(JSON.stringify(logged.mock.calls)).not.toContain("Failed query");
  } finally {
    logged.mockRestore();
  }
});
