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
  /** Persists one assistant turn and the tool calls it made. */
  saveAssistant(content: string, toolResults: ToolResult[]): Promise<void>;
  maxSteps?: number;
};

/**
 * Streams model turns until the model answers without calling a tool. Each tool result is
 * fed back as a `tool` message before the next turn.
 */
export async function* runToolLoop(options: ToolLoopOptions): AsyncGenerator<ChatEvent> {
  const { streamChat, tools, saveAssistant, maxSteps = 5 } = options;
  const messages = [...options.history];
  const definitions = tools.map((tool) => tool.definition);

  for (let step = 0; step < maxSteps; step++) {
    let content = "";
    const calls: ToolCall[] = [];

    for await (const event of streamChat(messages, definitions)) {
      if (event.type === "error") {
        if (content) await saveAssistant(content, []);
        yield event;
        return;
      }
      if (event.type === "text") {
        content += event.delta;
        yield event;
      } else if (event.type === "tool_call") {
        calls.push(event.call);
      }
    }

    const toolResults: ToolResult[] = [];
    for (const call of calls) {
      const result = await runTool(tools, call);
      toolResults.push({ call, result });
      yield { type: "tool_call", call, result };
    }
    await saveAssistant(content, toolResults);
    if (calls.length === 0) return;

    messages.push({ role: "assistant", content, toolCalls: calls });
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
