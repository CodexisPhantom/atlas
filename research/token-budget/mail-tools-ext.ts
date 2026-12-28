import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SearchResponse = {
  results?: {
    threadId: string;
    messageId: string;
    subject: string | null;
    date: string | null;
    highlight: string | null;
  }[];
  error?: string;
};

export default function (pi: ExtensionAPI) {
  const baseUrl = process.env.MAIL_TOOL_URL;
  if (!baseUrl) throw new Error("MAIL_TOOL_URL is required");
  pi.registerTool({
    name: "search_mail",
    label: "Search mail",
    description:
      "Search the mail archive by keywords. Returns matching threads with the best matching message id, subject, date and a highlighted excerpt. Use short keyword queries, not full sentences.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Short keyword query, for example hotel Lisbon reservation" },
        limit: { type: "number", description: "Maximum number of threads to return, default 3" },
      },
      required: ["query"],
    },
    async execute(_id, params) {
      const query = String((params as { query?: unknown }).query ?? "");
      const limit = Number((params as { limit?: unknown }).limit ?? 3);
      const response = await fetch(
        `${baseUrl}/search?q=${encodeURIComponent(query)}&limit=${Number.isFinite(limit) ? limit : 3}`,
      );
      const text = await response.text();
      let data: SearchResponse;
      try {
        data = JSON.parse(text) as SearchResponse;
      } catch {
        return { content: [{ type: "text", text }], details: {}, isError: !response.ok };
      }
      if (!response.ok) {
        return { content: [{ type: "text", text: data.error ?? text }], details: {}, isError: true };
      }
      const results = data.results ?? [];
      const summary = results.length
        ? results
            .map(
              (hit) =>
                `threadId=${hit.threadId} messageId=${hit.messageId} subject=${JSON.stringify(hit.subject)} date=${hit.date ?? "unknown"} highlight=${JSON.stringify(hit.highlight ?? "")}`,
            )
            .join("\n")
        : "No matching messages.";
      return { content: [{ type: "text", text: summary }], details: { results } };
    },
  });
  pi.registerTool({
    name: "read_message",
    label: "Read message",
    description: "Read one full mail message by threadId and messageId returned by search_mail.",
    parameters: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread id from search_mail output" },
        messageId: { type: "string", description: "Message id from search_mail output" },
      },
      required: ["threadId", "messageId"],
    },
    async execute(_id, params) {
      const threadId = String((params as { threadId?: unknown }).threadId ?? "");
      const messageId = String((params as { messageId?: unknown }).messageId ?? "");
      const response = await fetch(
        `${baseUrl}/message?threadId=${encodeURIComponent(threadId)}&id=${encodeURIComponent(messageId)}`,
      );
      const text = await response.text();
      return { content: [{ type: "text", text }], details: {}, isError: !response.ok };
    },
  });
}
