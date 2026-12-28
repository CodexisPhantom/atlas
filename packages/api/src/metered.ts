import type { AIProvider } from "@atlas/ai";
import type { Database } from "@atlas/db";
import { aiUsage, type AIFeature } from "@atlas/db/schema/ai";

/**
 * Records one `ai_usage` row per model call and keeps the `usage` event away from the
 * caller. A failed write is logged and never breaks the answer.
 */
export function metered(
  ai: AIProvider,
  db: Database,
  userId: string,
  feature: AIFeature,
): AIProvider {
  return {
    config: ai.config,
    async *streamChat(messages, tools, sessionId) {
      let tokens = { inputTokens: 0, outputTokens: 0 };
      try {
        for await (const event of ai.streamChat(messages, tools, sessionId)) {
          if (event.type === "usage") {
            const { type: _, ...counts } = event;
            tokens = counts;
          } else yield event;
        }
      } finally {
        await db
          .insert(aiUsage)
          .values({ userId, feature, model: ai.config.model ?? "unknown", ...tokens })
          .catch((error) => console.error("AI usage not recorded:", error));
      }
    },
  };
}
