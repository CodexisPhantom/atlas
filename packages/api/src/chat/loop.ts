import type { ChatMessage, StreamEvent, ToolCall, ToolDefinition } from "@atlas/ai";

import type { Tool } from "./tools";

export type ToolResult = { call: ToolCall; result: unknown };

export type ChatEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; call: ToolCall; result: unknown }
  | { type: "error"; message: string };

export type ToolLoopOptions = {
  history: ChatMessage[];
  streamChat(messages: ChatMessage[], tools: ToolDefinition[]): AsyncGenerator<StreamEvent>;
  tools: Tool[];
  /** Persists one assistant turn and the tool calls it made. `rawContent` is the masked model text. */
  saveAssistant(content: string, toolResults: ToolResult[], rawContent?: string): Promise<void>;
  maxSteps?: number;
};

type Restorer = (text: string) => string;

/** Buffers a partial placeholder at the end of a chunk so restoration works across deltas. */
function createRestoreStream(restore: Restorer) {
  let pending = "";
  let lastOpener = -1;

  const incomplete = (tail: string) => {
    if (tail.length > 80) return false;
    if (tail.startsWith("&")) {
      if (tail.length < 4) return "&lt;".startsWith(tail.toLowerCase());
      if (!/^&lt;/i.test(tail)) return false;
      return !/&gt;/i.test(tail.slice(4));
    }
    const escaped = tail[0] === "\\";
    const rest = escaped ? tail.slice(1) : tail;
    if (!rest) return true;
    if (rest.startsWith("&")) {
      if (rest.length < 4) return "&lt;".startsWith(rest.toLowerCase());
      if (!/^&lt;/i.test(rest)) return false;
      return !/&gt;/i.test(rest.slice(4));
    }
    const close = rest[0] === "<" ? ">" : rest[0] === "[" ? "]" : rest[0] === "{" ? "}" : "";
    if (!close) return false;
    return !rest.includes(close);
  };

  return {
    push(delta: string): string {
      pending += delta;
      lastOpener = -1;
      for (const match of pending.matchAll(/[<[{\\&]/g)) lastOpener = match.index!;
      if (lastOpener >= 0 && incomplete(pending.slice(lastOpener))) {
        const safe = pending.slice(0, lastOpener);
        pending = pending.slice(lastOpener);
        return safe ? restore(safe) : "";
      }
      const out = restore(pending);
      pending = "";
      return out;
    },
    flush(): string {
      if (!pending) return "";
      const out = restore(pending);
      pending = "";
      return out;
    },
  };
}

/**
 * Streams model turns until the model answers without calling a tool. Each tool result is
 * fed back as a `tool` message before the next turn. Masked values in the answer are restored
 * for the user, while provider history keeps the masked text.
 */
export async function* runToolLoop(options: ToolLoopOptions): AsyncGenerator<ChatEvent> {
  const { streamChat, tools, saveAssistant, maxSteps = 5 } = options;
  const messages = [...options.history];
  const definitions = tools.map((tool) => tool.definition);
  const restorers = [
    ...new Set(tools.flatMap((tool) => (tool.restoreText ? [tool.restoreText] : []))),
  ];
  const restore: Restorer | undefined = restorers.length
    ? (text) => restorers.reduce((value, fn) => fn(value), text)
    : undefined;

  for (let step = 0; step < maxSteps; step++) {
    let content = "";
    let rawContent = "";
    const calls: ToolCall[] = [];
    const stream = restore ? createRestoreStream(restore) : null;

    for await (const event of streamChat(messages, definitions)) {
      if (event.type === "error") {
        if (stream) {
          const tail = stream.flush();
          if (tail) {
            content += tail;
            yield { type: "text", delta: tail };
          }
        }
        if (content) await saveAssistant(content, [], rawContent);
        yield event;
        return;
      }
      if (event.type === "text") {
        rawContent += event.delta;
        if (!stream) {
          content += event.delta;
          yield event;
        } else {
          const out = stream.push(event.delta);
          if (out) {
            content += out;
            yield { type: "text", delta: out };
          }
        }
      } else if (event.type === "tool_call") {
        calls.push(event.call);
      }
    }

    if (stream) {
      const tail = stream.flush();
      if (tail) {
        content += tail;
        yield { type: "text", delta: tail };
      }
    }

    const toolResults: ToolResult[] = [];
    for (const call of calls) {
      const result = await runTool(tools, call);
      toolResults.push({ call, result });
      yield { type: "tool_call", call, result };
    }
    await saveAssistant(content, toolResults, rawContent);
    if (calls.length === 0) return;

    messages.push({ role: "assistant", content: rawContent, toolCalls: calls });
    for (const { call, result } of toolResults) {
      messages.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(result) });
    }
  }
  yield { type: "error", message: `Stopped after ${maxSteps} tool rounds` };
}

async function runTool(tools: Tool[], call: ToolCall): Promise<unknown> {
  const tool = tools.find((candidate) => candidate.definition.name === call.name);
  if (!tool) return { error: `Unknown tool "${call.name}"` };
  try {
    return await tool.run(call.arguments, call);
  } catch (error) {
    return { error: (error as Error).message };
  }
}
