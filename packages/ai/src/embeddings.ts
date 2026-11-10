import { errorDetail, sessionHeader, USER_AGENT } from "./shared";

export type EmbeddingEnv = {
  EMBEDDING_MODEL?: string;
  EMBEDDING_API_KEY?: string;
  EMBEDDING_BASE_URL?: string;
};

export type Embedder = {
  model: string;
  /** One vector per text, in order. Throws a readable error on failure. */
  embed(texts: string[]): Promise<number[][]>;
};

/** Any OpenAI-compatible `/embeddings` endpoint: OpenAI, Ollama, LM Studio, vLLM. */
export async function embed(
  texts: string[],
  config: { model: string; apiKey?: string; baseUrl: string },
): Promise<number[][]> {
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        ...sessionHeader(),
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.model, input: texts }),
    });
  } catch (error) {
    throw new Error(`could not reach the embedding endpoint (${(error as Error).message})`);
  }
  if (!response.ok) {
    throw new Error(`embedding endpoint returned ${response.status}: ${await errorDetail(response)}`);
  }
  const { data } = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error("embedding endpoint returned an unexpected response");
  }
  return [...data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

/** Null when EMBEDDING_MODEL is unset: search then uses full text only. */
export function createEmbedder(env: EmbeddingEnv): Embedder | null {
  const model = env.EMBEDDING_MODEL;
  if (!model) return null;
  const config = {
    model,
    apiKey: env.EMBEDDING_API_KEY || undefined,
    baseUrl: (env.EMBEDDING_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
  };
  return { model, embed: (texts) => embed(texts, config) };
}
