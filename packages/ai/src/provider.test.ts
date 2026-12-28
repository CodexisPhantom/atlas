import { afterEach, describe, expect, mock, test } from "bun:test";

import { createEmbedder, createProvider, embed, type ProviderName, type StreamEvent } from "./provider";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces fetch with one that answers an SSE stream (split mid-line) and records the request. */
function mockFetch(response: () => Response) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(init?.body as string),
    });
    return response();
  }) as unknown as typeof fetch;
  return calls;
}

function sse(events: unknown[]): Response {
  const text = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  const encoder = new TextEncoder();
  const middle = Math.floor(text.length / 2);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text.slice(0, middle)));
      controller.enqueue(encoder.encode(text.slice(middle)));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function collect(provider: ProviderName, baseUrl = "https://ai.test/v1") {
  const ai = createProvider({
    AI_PROVIDER: provider,
    AI_MODEL: "test-model",
    AI_API_KEY: "secret-key",
    AI_BASE_URL: baseUrl,
  });
  const events: StreamEvent[] = [];
  for await (const event of ai.streamChat(
    [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Weather in Bern?" },
    ],
    [{ name: "weather", description: "Get weather", parameters: { type: "object" } }],
    "chat-session-1",
  )) {
    events.push(event);
  }
  return events;
}

const expected: StreamEvent[] = [
  { type: "text", delta: "Hel" },
  { type: "text", delta: "lo" },
  { type: "tool_call", call: { id: "call_1", name: "weather", arguments: { city: "Bern" } } },
];

describe("createProvider", () => {
  const base = { AI_PROVIDER: "openai" as const, AI_MODEL: "m", AI_API_KEY: "k" };

  test("throws when AI_MODEL is empty", () => {
    expect(() => createProvider({ ...base, AI_MODEL: "" })).toThrow("AI_MODEL is required");
  });

  test("throws when AI_API_KEY is empty", () => {
    expect(() => createProvider({ ...base, AI_API_KEY: undefined })).toThrow(
      "AI_API_KEY is required",
    );
  });

  test("defaults the OpenAI base URL", () => {
    expect(createProvider(base).config.baseUrl).toBe("https://api.openai.com/v1");
  });
});

describe("session header", () => {
  test("every wire format sends x-opencode-session, even without a conversation", async () => {
    for (const provider of ["openai", "anthropic", "google"] as const) {
      const calls = mockFetch(() => sse([]));
      const ai = createProvider({ AI_PROVIDER: provider, AI_MODEL: "m", AI_API_KEY: "k" });
      for await (const _ of ai.streamChat([{ role: "user", content: "hi" }])) {
        // drain
      }
      expect(calls[0]?.headers["x-opencode-session"]).toBeTruthy();
    }
  });
});

describe("openai-compatible", () => {
  test("streams text deltas and assembles fragmented tool calls", async () => {
    const calls = mockFetch(() =>
      sse([
        { choices: [{ delta: { content: "Hel" } }] },
        { choices: [{ delta: { content: "lo" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", function: { name: "weather", arguments: '{"ci' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Bern"}' } }] } },
          ],
        },
        "[DONE]",
      ]),
    );

    expect(await collect("openai")).toEqual(expected);
    expect(calls[0]?.url).toBe("https://ai.test/v1/chat/completions");
    expect(calls[0]?.headers.authorization).toBe("Bearer secret-key");
    expect(calls[0]?.headers["x-opencode-session"]).toBe("chat-session-1");
    expect(calls[0]?.headers["user-agent"]).toBe("atlas/0.1.0");
    const body = calls[0]?.body;
    expect(body).toMatchObject({ model: "test-model", stream: true });
    expect(body.tools[0].function.name).toBe("weather");
  });

  test("reports invalid tool arguments", async () => {
    mockFetch(() =>
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "c", function: { name: "weather", arguments: "{bad" } },
                ],
              },
            },
          ],
        },
      ]),
    );
    expect(await collect("openai")).toEqual([
      { type: "error", message: 'AI request failed: invalid arguments for tool "weather"' },
    ]);
  });
});

describe("anthropic", () => {
  test("streams text deltas and tool_use blocks", async () => {
    const calls = mockFetch(() =>
      sse([
        { type: "message_start", message: {} },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "call_1", name: "weather", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"city":' },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '"Bern"}' },
        },
        { type: "content_block_stop", index: 1 },
        { type: "message_stop" },
      ]),
    );

    expect(await collect("anthropic")).toEqual(expected);
    expect(calls[0]?.url).toBe("https://ai.test/v1/messages");
    expect(calls[0]?.headers["x-api-key"]).toBe("secret-key");
    expect(calls[0]?.headers["x-opencode-session"]).toBe("chat-session-1");
    const body = calls[0]?.body;
    expect(body.system).toBe("Be brief.");
    expect(body.messages).toEqual([{ role: "user", content: "Weather in Bern?" }]);
    expect(body.tools[0].input_schema).toEqual({ type: "object" });
  });

  test("surfaces a mid-stream error event", async () => {
    mockFetch(() =>
      sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]),
    );
    expect(await collect("anthropic")).toEqual([
      { type: "error", message: "AI request failed: Overloaded" },
    ]);
  });
});

describe("google", () => {
  test("streams text parts and function calls", async () => {
    const calls = mockFetch(() =>
      sse([
        { candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: "lo" }] } }] },
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "weather", args: { city: "Bern" } } }],
              },
            },
          ],
        },
      ]),
    );

    expect(await collect("google")).toEqual(expected);
    expect(calls[0]?.url).toBe(
      "https://ai.test/v1/models/test-model:streamGenerateContent?alt=sse",
    );
    expect(calls[0]?.headers["x-goog-api-key"]).toBe("secret-key");
    expect(calls[0]?.headers["x-opencode-session"]).toBe("chat-session-1");
    const body = calls[0]?.body;
    expect(body.systemInstruction).toEqual({ parts: [{ text: "Be brief." }] });
    expect(body.tools[0].functionDeclarations[0].name).toBe("weather");
  });
});

describe("usage", () => {
  const cases = {
    openai: [{ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }],
    anthropic: [
      { type: "message_start", message: { usage: { input_tokens: 5, cache_read_input_tokens: 2 } } },
      { type: "message_delta", usage: { output_tokens: 3 } },
    ],
    google: [{ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 1 } }],
  };

  for (const [provider, events] of Object.entries(cases)) {
    test(`${provider} reports the billed tokens once`, async () => {
      mockFetch(() => sse(events));
      expect(await collect(provider as ProviderName)).toEqual([
        { type: "usage", inputTokens: 7, outputTokens: 3 },
      ]);
    });
  }
});

describe("error paths", () => {
  const providers: ProviderName[] = ["openai", "anthropic", "google"];

  for (const provider of providers) {
    test(`${provider}: HTTP error becomes a readable message`, async () => {
      mockFetch(() => Response.json({ error: { message: "Invalid API key" } }, { status: 401 }));
      expect(await collect(provider)).toEqual([
        { type: "error", message: "AI request failed: provider returned 401: Invalid API key" },
      ]);
    });

    test(`${provider}: network failure becomes a readable message`, async () => {
      globalThis.fetch = mock(async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch;
      expect(await collect(provider)).toEqual([
        {
          type: "error",
          message: "AI request failed: could not reach the provider (fetch failed)",
        },
      ]);
    });

    test(`${provider}: malformed chunk becomes a readable message`, async () => {
      mockFetch(() => sse(["{not json"]));
      expect(await collect(provider)).toEqual([
        { type: "error", message: "AI request failed: malformed stream chunk" },
      ]);
    });
  }

  test("non-JSON error body falls back to raw text", async () => {
    mockFetch(() => new Response("Bad Gateway", { status: 502 }));
    expect(await collect("openai")).toEqual([
      { type: "error", message: "AI request failed: provider returned 502: Bad Gateway" },
    ]);
  });
});

describe("embed", () => {
  test("posts the batch, sorts by index, sends the key only when set", async () => {
    const calls = mockFetch(() =>
      Response.json({
        data: [
          { index: 1, embedding: [3, 4] },
          { index: 0, embedding: [1, 2] },
        ],
      }),
    );
    const embedder = createEmbedder({ EMBEDDING_MODEL: "m", EMBEDDING_BASE_URL: "http://x/v1/" })!;
    expect(await embedder.embed(["a", "b"])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(calls[0]!.url).toBe("http://x/v1/embeddings");
    expect(calls[0]!.body).toEqual({ model: "m", input: ["a", "b"] });
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.headers["x-opencode-session"]).toBeTruthy();
  });

  test("unset model disables; HTTP errors are readable", async () => {
    expect(createEmbedder({})).toBeNull();
    mockFetch(() => Response.json({ error: { message: "bad model" } }, { status: 404 }));
    await expect(embed(["a"], { model: "m", baseUrl: "http://x" })).rejects.toThrow("404: bad model");
  });
});
