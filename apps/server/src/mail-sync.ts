import type { Database } from "@atlas/db";
import { syncDueMailAccounts } from "@atlas/api/mail/sync";
import { triagePendingThreads } from "@atlas/api/mail/triage";
import { embedPending } from "@atlas/api/mail/search";
import type { AIProvider, Embedder } from "@atlas/ai";
import { HEADERS_ONLY, type MailPrivacyConfig } from "@atlas/api/mail/privacy-config";

/** Threads triaged per tick. Bounds model cost; a backlog drains over several ticks. */
const TRIAGE_PER_TICK = 10;
/** Messages embedded per tick, for semantic search. */
const EMBED_PER_TICK = 200;

/**
 * Runs the due mail syncs every interval, then triages pending threads when a model is
 * configured, then embeds new messages when an embedder is configured. A tick that is still running blocks the next one.
 */
export function startMailSync(
  db: Database,
  key: Uint8Array,
  intervalMs = 2 * 60_000,
  ai: AIProvider | null = null,
  privacy: MailPrivacyConfig = HEADERS_ONLY,
  sync: typeof syncDueMailAccounts = syncDueMailAccounts,
  triage: typeof triagePendingThreads = triagePendingThreads,
  embedder: Embedder | null = null,
): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sync(db, key);
      if (ai) await triage(db, ai, { limit: TRIAGE_PER_TICK, privacy, key });
      if (embedder) await embedPending(db, embedder, undefined, EMBED_PER_TICK);
    } catch (error) {
      console.error("Mail sync tick failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
