export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export type ToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema of the tool arguments. */
  parameters: Record<string, unknown>;
};

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "error"; message: string }
  /** Tokens billed for one turn, sent once at the end when the provider reports them. */
  | { type: "usage"; inputTokens: number; outputTokens: number };

export type ProviderName = "openai" | "anthropic" | "google";

export type ProviderConfig = {
  provider: ProviderName;
  model: string;
  apiKey: string;
  baseUrl: string;
  /** Stable per conversation. Sent as `x-opencode-session` so opencode Go can route and cache. */
  sessionId?: string;
};

/**
 * opencode Go rejects requests without `x-opencode-session`, whatever the wire format.
 * Every adapter sends it; a call with no conversation gets a one-off id.
 */
export const sessionHeader = (config: { sessionId?: string } = {}) => ({
  "x-opencode-session": config.sessionId || crypto.randomUUID(),
});

/** Providers such as opencode Go reject generic HTTP-library user agents. */
export const USER_AGENT = "atlas/0.1.0";

/**
 * POSTs a streaming request and yields each SSE `data:` payload. Network and HTTP failures
 * become one readable error event; the API key is never part of the message.
 */
export async function* postSSE(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): AsyncGenerator<string | StreamEvent> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": USER_AGENT, ...headers },
      body: JSON.stringify(body),
    });
  } catch (error) {
    yield aiError(`could not reach the provider (${(error as Error).message})`);
    return;
  }

  if (!response.ok || !response.body) {
    yield aiError(`provider returned ${response.status}: ${await errorDetail(response)}`);
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
    }
  } catch (error) {
    yield aiError(`stream interrupted (${(error as Error).message})`);
    return;
  }
  if (buffer.startsWith("data:")) yield buffer.slice(5).trim();
}

export function aiError(detail: string): StreamEvent {
  return { type: "error", message: `AI request failed: ${detail}` };
}

/** Parses tool-call arguments; an empty string means no arguments. */
export function parseArguments(raw: string): Record<string, unknown> | undefined {
  if (raw.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** All three providers report errors as `{ error: { message } }`. */
export async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === "string" && message) return message;
  } catch {
    // not JSON, fall through to the raw text
  }
  return text.slice(0, 200) || response.statusText || "no details";
}
