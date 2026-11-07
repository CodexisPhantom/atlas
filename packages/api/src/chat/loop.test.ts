import type { ChatMessage, StreamEvent } from "@atlas/ai";
import { describe, expect, test } from "bun:test";

import { runToolLoop, type ChatEvent, type ToolResult } from "./loop";
import type { Tool } from "./tools";

const chatTools: Tool[] = [
  {
    definition: { name: "create_proposal", description: "", parameters: {} },
    run: async (args, call) => ({ proposal: { ...args, callId: call.id }, status: "pending" }),
  },
];

/** Fake model: answers each turn with the next scripted list of events, recording its input. */
function scripted(turns: StreamEvent[][]) {
  const seen: ChatMessage[][] = [];
  async function* streamChat(messages: ChatMessage[]) {
    seen.push([...messages]);
    yield* turns.shift() ?? [];
  }
  return { streamChat, seen };
}

async function run(turns: StreamEvent[][], maxSteps?: number) {
  const model = scripted(turns);
  const saved: { content: string; toolResults: ToolResult[] }[] = [];
  const events: ChatEvent[] = [];
  for await (const event of runToolLoop({
    history: [{ role: "user", content: "Remind Marie about Friday" }],
    streamChat: model.streamChat,
    tools: chatTools,
    saveAssistant: async (content, toolResults) => {
      saved.push({ content, toolResults });
    },
    maxSteps,
  })) {
    events.push(event);
  }
  return { events, saved, seen: model.seen };
}

const proposalCall = {
  id: "call_1",
  name: "create_proposal",
  arguments: { actionType: "send_email", summary: "Email Marie about Friday" },
};

describe("runToolLoop", () => {
  test("streams a plain answer and saves it once", async () => {
    const { events, saved } = await run([
      [
        { type: "text", delta: "Hi" },
        { type: "text", delta: "!" },
      ],
    ]);
    expect(events).toEqual([
      { type: "text", delta: "Hi" },
      { type: "text", delta: "!" },
    ]);
    expect(saved).toEqual([{ content: "Hi!", toolResults: [] }]);
  });

  test("runs a tool, feeds the result back, and continues", async () => {
    const { events, saved, seen } = await run([
      [{ type: "tool_call", call: proposalCall }],
      [{ type: "text", delta: "Proposal created." }],
    ]);

    const result = {
      proposal: { ...proposalCall.arguments, callId: "call_1" },
      status: "pending",
    };
    expect(events).toEqual([
      { type: "tool_call", call: proposalCall, result },
      { type: "text", delta: "Proposal created." },
    ]);
    expect(saved).toEqual([
      { content: "", toolResults: [{ call: proposalCall, result }] },
      { content: "Proposal created.", toolResults: [] },
    ]);
    expect(seen[1]!.slice(1)).toEqual([
      { role: "assistant", content: "", toolCalls: [proposalCall] },
      { role: "tool", toolCallId: "call_1", content: JSON.stringify(result) },
    ]);
  });

  test("an unknown tool returns an error result instead of throwing", async () => {
    const call = { id: "c", name: "send_now", arguments: {} };
    const { events } = await run([[{ type: "tool_call", call }], []]);
    expect(events[0]).toEqual({
      type: "tool_call",
      call,
      result: { error: 'Unknown tool "send_now"' },
    });
  });

  test("a provider error ends the turn and keeps partial text", async () => {
    const { events, saved } = await run([
      [
        { type: "text", delta: "Par" },
        { type: "error", message: "AI request failed: provider returned 500: boom" },
      ],
    ]);
    expect(events.at(-1)).toEqual({
      type: "error",
      message: "AI request failed: provider returned 500: boom",
    });
    expect(saved).toEqual([{ content: "Par", toolResults: [] }]);
  });

  test("stops after maxSteps tool rounds", async () => {
    const turn: StreamEvent[] = [{ type: "tool_call", call: proposalCall }];
    const { events, saved } = await run([turn, turn, turn], 2);
    expect(saved).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "error", message: "Stopped after 2 tool rounds" });
  });
});
