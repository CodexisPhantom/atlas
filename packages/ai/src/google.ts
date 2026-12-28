import {
  aiError,
  postSSE,
  sessionHeader,
  type ChatMessage,
  type ProviderConfig,
  type StreamEvent,
  type ToolDefinition,
} from "./shared";

type Part = {
  text?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
};

/** Gemini `streamGenerateContent` format. */
export async function* streamGoogle(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  config: ProviderConfig,
): AsyncGenerator<StreamEvent> {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");

  const body = {
    contents: toWire(messages),
    ...(system && { systemInstruction: { parts: [{ text: system }] } }),
    // parametersJsonSchema takes full JSON Schema; the legacy `parameters` field takes a subset.
    ...(tools.length > 0 && {
      tools: [
        {
          functionDeclarations: tools.map(({ name, description, parameters }) => ({
            name,
            description,
            parametersJsonSchema: parameters,
          })),
        },
      ],
    }),
  };

  let callCount = 0;
  // Repeated on every chunk with running totals; the last one wins.
  let usage:
    | { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number }
    | undefined;

  for await (const data of postSSE(
    `${config.baseUrl}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`,
    { "x-goog-api-key": config.apiKey, ...sessionHeader(config) },
    body,
  )) {
    if (typeof data !== "string") {
      yield data;
      return;
    }

    let chunk: {
      candidates?: { content?: { parts?: Part[] } }[];
      usageMetadata?: typeof usage;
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

    usage = chunk.usageMetadata ?? usage;

    // Gemini sends each function call whole, in a single part.
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) yield { type: "text", delta: part.text };
      if (part.functionCall) {
        callCount += 1;
        yield {
          type: "tool_call",
          call: {
            id: part.functionCall.id ?? `call_${callCount}`,
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          },
        };
      }
    }
  }

  if (usage) {
    yield {
      type: "usage",
      inputTokens: usage.promptTokenCount ?? 0,
      outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    };
  }
}

/** Gemini matches function responses by name, so look it up from the assistant's call. */
function toWire(messages: ChatMessage[]) {
  const names = new Map<string, string>();
  const contents: { role: "user" | "model"; parts: Record<string, unknown>[] }[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content }] });
    } else if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        names.set(call.id, call.name);
        parts.push({ functionCall: { name: call.name, args: call.arguments } });
      }
      contents.push({ role: "model", parts });
    } else {
      const part = {
        functionResponse: {
          name: names.get(message.toolCallId) ?? message.toolCallId,
          response: { content: message.content },
        },
      };
      const last = contents.at(-1);
      if (last?.role === "user" && last.parts.every((p) => "functionResponse" in p))
        last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
    }
  }
  return contents;
}
