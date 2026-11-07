import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { auditOnly, signed, type DrainFn } from "evlog";
import { createFsDrain } from "evlog/fs";

/**
 * Tamper-evident audit journal: only audit events, hash-chained (each `prevHash` is the
 * previous event's `hash`), written as NDJSON under `dir`. The chain head is stored in
 * `dir/head` so the chain continues across restarts. Single process only.
 */
export function createAuditSink(dir: string): DrainFn {
  const head = join(dir, "head");
  return auditOnly(
    signed(createFsDrain({ dir }), {
      strategy: "hash-chain",
      state: {
        load: () => (existsSync(head) ? readFileSync(head, "utf8").trim() || null : null),
        save: (hash) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(head, hash);
        },
      },
    }),
    { await: true },
  );
}
