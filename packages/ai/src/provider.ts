import { streamAnthropic } from "./anthropic";
import { streamGoogle } from "./google";
import { streamOpenAICompatible } from "./openai-compatible";
import type {
  ChatMessage,
  ProviderConfig,
  ProviderName,
  StreamEvent,
  ToolDefinition,
} from "./shared";

export { createEmbedder, embed } from "./embeddings";
export type { Embedder, EmbeddingEnv } from "./embeddings";
export type * from "./shared";

const defaultBaseUrls: Record<ProviderName, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

/** Streams one chat turn as text deltas and tool calls. Failures arrive as an `error` event. */
export function streamChat(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  config: ProviderConfig,
): AsyncGenerator<StreamEvent> {
  switch (config.provider) {
    case "anthropic":
      return streamAnthropic(messages, tools, config);
    case "google":
      return streamGoogle(messages, tools, config);
    default:
      return streamOpenAICompatible(messages, tools, config);
  }
}

export type AIEnv = {
  AI_PROVIDER: ProviderName;
  AI_MODEL?: string;
  AI_API_KEY?: string;
  AI_BASE_URL?: string;
};

export type AIProvider = {
  config: ProviderConfig;
  streamChat(
    messages: ChatMessage[],
    tools?: ToolDefinition[],
    sessionId?: string,
  ): AsyncGenerator<StreamEvent>;
};

/** Builds the default provider from env. Throws on missing settings, never logs the key. */
export function createProvider(env: AIEnv): AIProvider {
  const provider = env.AI_PROVIDER;
  if (!(provider in defaultBaseUrls)) throw new Error(`AI_PROVIDER "${provider}" is not supported`);
  if (!env.AI_MODEL) throw new Error("AI_MODEL is required");
  if (!env.AI_API_KEY) throw new Error("AI_API_KEY is required");

  const baseUrl = env.AI_BASE_URL || defaultBaseUrls[provider];

  const config: ProviderConfig = {
    provider,
    model: env.AI_MODEL,
    apiKey: env.AI_API_KEY,
    baseUrl: baseUrl.replace(/\/+$/, ""),
  };
  return {
    config,
    streamChat: (messages, tools = [], sessionId) =>
      streamChat(messages, tools, { ...config, sessionId }),
  };
}
