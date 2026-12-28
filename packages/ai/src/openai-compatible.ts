import {
  aiError,
  parseArguments,
  postSSE,
  sessionHeader,
  type ChatMessage,
  type ProviderConfig,
  type StreamEvent,
  type ToolDefinition,
} from "./shared";

type Delta = {
  content?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
};

/** OpenAI Chat Completions format, served by OpenAI and compatible endpoints. */
export async function* streamOpenAICompatible(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  config: ProviderConfig,
): AsyncGenerator<StreamEvent> {
  const body = {
    model: config.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: messages.map(toWire),
    ...(tools.length > 0 && {
      tools: tools.map((tool) => ({ type: "function", function: tool })),
    }),
  };

  // Tool calls arrive in fragments keyed by index; emit them once the stream ends.
  const pending = new Map<number, { id: string; name: string; args: string }>();

  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;

  for await (const data of postSSE(
    `${config.baseUrl}/chat/completions`,
    {
      authorization: `Bearer ${config.apiKey}`,
      ...sessionHeader(config),
    },
    body,
  )) {
    if (typeof data !== "string") {
      yield data;
      return;
    }
    if (data === "[DONE]") break;

    let chunk: {
      choices?: { delta?: Delta }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
      error?: { message?: string };
    };
    try {
      chunk = JSON.parse(data);
    } catch {
      yield aiError("malformed stream chunk");
      return;
    }
    if (chunk.error) {
      yield aiError(chunk.error.message ?? "unknown provider error");
      return;
    }

    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) yield { type: "text", delta: delta.content };
    for (const part of delta?.tool_calls ?? []) {
      const call = pending.get(part.index) ?? { id: "", name: "", args: "" };
      call.id ||= part.id ?? "";
      call.name += part.function?.name ?? "";
      call.args += part.function?.arguments ?? "";
      pending.set(part.index, call);
    }
  }

  if (usage) {
    yield {
      type: "usage",
      inputTokens: usage.prompt_tokens ?? 0,
      outputTokens: usage.completion_tokens ?? 0,
    };
  }

  for (const call of pending.values()) {
    const args = parseArguments(call.args);
    if (!args) {
      yield aiError(`invalid arguments for tool "${call.name}"`);
      return;
    }
    yield { type: "tool_call", call: { id: call.id, name: call.name, arguments: args } };
  }
}

function toWire(message: ChatMessage) {
  switch (message.role) {
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls?.length && {
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        }),
      };
    default:
      return message;
  }
}
