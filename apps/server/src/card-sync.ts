import type { Database } from "@atlas/db";
import { syncDueCardAccounts } from "@atlas/api/contacts/sync";

/** Runs the due CardDAV syncs every interval. A tick still running blocks the next one. */
export function startCardSync(
  db: Database,
  key: Uint8Array,
  intervalMs = 2 * 60_000,
  sync: typeof syncDueCardAccounts = syncDueCardAccounts,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sync(db, key);
    } catch (error) {
      console.error("CardDAV sync tick failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
