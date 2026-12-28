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

type WireMessage = { role: "user" | "assistant"; content: string | Record<string, unknown>[] };

type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
};

type Event = {
  type: string;
  message?: { usage?: Usage };
  usage?: Usage;
  index?: number;
  content_block?: { type: string; id?: string; name?: string };
  delta?: { type: string; text?: string; partial_json?: string };
  error?: { message?: string };
};

/** Anthropic Messages API. */
export async function* streamAnthropic(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  config: ProviderConfig,
): AsyncGenerator<StreamEvent> {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");

  const body = {
    model: config.model,
    max_tokens: 4096,
    stream: true,
    ...(system && { system }),
    messages: toWire(messages),
    ...(tools.length > 0 && {
      tools: tools.map(({ name, description, parameters }) => ({
        name,
        description,
        input_schema: parameters,
      })),
    }),
  };

  const blocks = new Map<number, { id: string; name: string; json: string }>();

  // `message_start` carries the input counts, `message_delta` the running output count.
  let usage: Usage | undefined;

  for await (const data of postSSE(
    `${config.baseUrl}/messages`,
    { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", ...sessionHeader(config) },
    body,
  )) {
    if (typeof data !== "string") {
      yield data;
      return;
    }

    let event: Event;
    try {
      event = JSON.parse(data);
    } catch {
      yield aiError("malformed stream chunk");
      return;
    }

    const reported = event.message?.usage ?? event.usage;
    if (reported) usage = { ...usage, ...reported };

    const index = event.index ?? 0;
    switch (event.type) {
      case "error":
        yield aiError(event.error?.message ?? "unknown provider error");
        return;
      case "content_block_start":
        if (event.content_block?.type === "tool_use") {
          blocks.set(index, {
            id: event.content_block.id ?? "",
            name: event.content_block.name ?? "",
            json: "",
          });
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta" && event.delta.text) {
          yield { type: "text", delta: event.delta.text };
        } else if (event.delta?.type === "input_json_delta") {
          const block = blocks.get(index);
          if (block) block.json += event.delta.partial_json ?? "";
        }
        break;
      case "content_block_stop": {
        const block = blocks.get(index);
        if (!block) break;
        blocks.delete(index);
        const args = parseArguments(block.json);
        if (!args) {
          yield aiError(`invalid arguments for tool "${block.name}"`);
          return;
        }
        yield { type: "tool_call", call: { id: block.id, name: block.name, arguments: args } };
        break;
      }
    }
  }

  if (usage) {
    yield {
      type: "usage",
      inputTokens:
        (usage.input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
    };
  }
}

/** Tool results go back as user turns; consecutive results share one turn. */
function toWire(messages: ChatMessage[]): WireMessage[] {
  const wire: WireMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      wire.push({ role: "user", content: message.content });
    } else if (message.role === "assistant") {
      const content: Record<string, unknown>[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
      }
      wire.push({ role: "assistant", content });
    } else {
      const result = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      const last = wire.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) last.content.push(result);
      else wire.push({ role: "user", content: [result] });
    }
  }
  return wire;
}
