import type { Database } from "@atlas/db";
import { syncDueMailAccounts } from "@atlas/api/mail/sync";
import { triagePendingThreads } from "@atlas/api/mail/triage";
import type { AIProvider } from "@atlas/ai";
import { HEADERS_ONLY, type MailPrivacyConfig } from "@atlas/api/mail/privacy-config";

/** Threads triaged per tick. Bounds model cost; a backlog drains over several ticks. */
const TRIAGE_PER_TICK = 10;

/**
 * Runs the due mail syncs every interval, then triages pending threads when a model is
 * configured. A tick that is still running blocks the next one.
 */
export function startMailSync(
  db: Database,
  key: Uint8Array,
  intervalMs = 2 * 60_000,
  ai: AIProvider | null = null,
  privacy: MailPrivacyConfig = HEADERS_ONLY,
  sync: typeof syncDueMailAccounts = syncDueMailAccounts,
  triage: typeof triagePendingThreads = triagePendingThreads,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sync(db, key);
      if (ai) await triage(db, ai, { limit: TRIAGE_PER_TICK, privacy, key });
    } catch (error) {
      console.error("Mail sync tick failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
