import type { Database } from "@atlas/db";
import { calendarErrorMessage } from "@atlas/api/calendar/connector";
import { syncDueCalendarAccounts } from "@atlas/api/calendar/sync";

/**
 * Runs due calendar syncs every interval. A tick that is still running blocks the next one.
 */
export function startCalendarSync(
  db: Database,
  key: Uint8Array,
  intervalMs = 2 * 60_000,
  sync: typeof syncDueCalendarAccounts = syncDueCalendarAccounts,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sync(db, key);
    } catch (error) {
      console.error("Calendar sync tick failed:", calendarErrorMessage(error));
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
