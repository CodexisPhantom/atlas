import type { Database } from "@atlas/db";
import { syncDueMailAccounts } from "@atlas/api/mail/sync";

/** Runs the due mail syncs every interval. A tick that is still running blocks the next one. */
export function startMailSync(
  db: Database,
  key: Uint8Array,
  intervalMs = 2 * 60_000,
  sync: typeof syncDueMailAccounts = syncDueMailAccounts,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sync(db, key);
    } catch (error) {
      console.error("Mail sync tick failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
