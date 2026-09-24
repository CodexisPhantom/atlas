# P0 — Foundations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Atlas P0 — chat skeleton with streaming + tool dispatch, approval queue (draft+approve) with SSE updates, custom multi-provider AI abstraction, auth-guarded API, evlog audit trail.

**Architecture:** Modular monolith on the existing Better-T-Stack: oRPC procedures in `packages/api` (new chat/approval procedures use `protectedProcedure`), Hono server in `apps/server` injecting `{ db, session, log, ai }` into oRPC context, Drizzle/Postgres tables, in-process event bus for live updates. AI layer is a custom fetch-based abstraction (opencode-go via OpenAI-compatible wire + Anthropic + Google adapters); zero new npm dependencies. Chat tools only ever create `proposals` rows — nothing executes without approval (execution lands in P1+).

**Tech Stack:** Bun 1.4.1, Hono 4.13.9, @orpc/server 1.15.4 (eventIterator SSE procedures), Drizzle ORM 1.0.0-rc.4 + PostgreSQL, Better-Auth 1.7.5, evlog 2.29.0, Zod 4, SvelteKit (web), `bun test`.

**Spec:** `docs/superpowers/specs/2026-09-24-atlas-design.md` (§2 Architecture, §3 Data model, §4 Phase P0 — read before coding)

**P0 epic issues:** CodexisPhantom/atlas#1 (epic), sub-issues #2–#6.

## Global Constraints

- Default autonomy: **draft + approve** — no P0 code path executes a proposal beyond status transitions (no email send, no calendar write).
- All new RPC procedures use `protectedProcedure` from `packages/api/src/index.ts`; only `healthCheck` stays public.
- AI provider abstraction only — no vendor SDKs; adapters use `fetch` against documented wire formats (opencode-go = OpenAI-compatible endpoint selected by `AI_BASE_URL`).
- No new npm/bun dependencies (test runner is built-in `bun test`).
- Env access only through varlock-generated `ENV`; `bunfig.toml` sets `env = false` — never read `process.env` directly in app code (test files excepted for NODE_ENV checks mirroring existing code).
- Formatting: double quotes, semicolons (vite-plus). Verification gates: `bun test`, `bun run check-types`, `bun run lint`.
- Audit vocabulary: catalog prefix `atlas` → `atlas.PROPOSAL_CREATED|APPROVED|REJECTED|EDITED`; auth denials log action `atlas.AUTH_DENIED`, outcome `denied`.
- Platform: Windows / pwsh; commands run from repo root unless stated. DB pre-req: `bun run db:start && bun run db:push`.

## File Structure

**Create:**

| File | Responsibility |
|---|---|
| `packages/api/src/approvals/state.ts` | Pure proposal status transition machine |
| `packages/api/src/approvals/bus.ts` | In-process proposal change bus (sync listeners) |
| `packages/api/src/audit-types.ts` | Shared const arrays (action/status enums) |
| `packages/api/src/audit.ts` | `atlasAudit` evlog catalog |
| `packages/api/src/ai.ts` | `AIProvider`, `AIEvent`, `AIMessage`, `AITool`, `ChatOptions` |
| `packages/api/src/routers/approvals.ts` | `list`, `create`, `approve`, `reject`, `edit`, `subscribe` |
| `packages/api/src/routers/chat.ts` | `createSession`, `listMessages`, `stream` (tool loop) |
| `packages/db/src/schema/app.ts` | `proposals`, `chat_sessions`, `chat_messages`, `chat_tool_calls` |
| `apps/server/src/ai/sse.ts` | SSE byte-stream → `data:` payloads |
| `apps/server/src/ai/openai-compatible.ts` | OpenAI wire adapter (powers opencode-go + OpenAI) |
| `apps/server/src/ai/anthropic.ts` | Anthropic Messages wire adapter |
| `apps/server/src/ai/google.ts` | Gemini wire adapter |
| `apps/server/src/ai/provider.ts` | `createProvider(env)` factory |
| `apps/server/src/test-helpers.ts` | `makeContext()`, `testSession`, fake AI helpers |
| `apps/server/src/ai/adapters.test.ts` | Adapter contract tests (mock `fetch`) |
| `apps/server/src/ai/provider.test.ts` | Factory selection tests |
| `packages/api/src/approvals/state.test.ts` | Transition machine unit tests (no DB) |
| `apps/server/src/auth.test.ts` | Unauthorized + deny-audit tests |
| `apps/server/src/approvals.integration.test.ts` | Approvals CRUD/idempotency/audit (real DB) |
| `apps/server/src/subscribe.integration.test.ts` | Subscribe yield/cleanup (real DB) |
| `apps/server/src/chat.integration.test.ts` | Chat stream + tool dispatch (real DB, fake AI) |
| `apps/web/src/routes/chat/+page.svelte` | Minimal streaming chat page |
| `apps/web/src/routes/approvals/+page.svelte` | Minimal live approval queue page |

**Modify:**

| File | Change |
|---|---|
| `package.json` (root) | script `test: bun test` |
| `packages/api/src/context.ts` | Context += `log`, `ai` |
| `packages/api/src/index.ts` | `requireAuth` audits deny |
| `packages/api/src/routers/index.ts` | Compose `chat`, `approvals` |
| `packages/api/package.json` | deps += `evlog: "catalog:"` |
| `packages/db/src/schema/index.ts` | `export * from "./app"` |
| `apps/server/src/context.ts` | Pass `log` + `ai` through |
| `apps/server/src/services.ts` | Lazy `getAI()` |
| `apps/server/src/index.ts` | Audit drain + `auditEnricher` |
| `apps/server/.env.schema` | `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `AI_BASE_URL` |
| `apps/server/.env` | Same 4 keys, empty values (gitignored) |
| `.gitignore` | `.audit/` |

---
### Task 1: Test runner + proposal state machine

**Files:**
- Create: `packages/api/src/approvals/state.ts`, `packages/api/src/approvals/state.test.ts`
- Modify: `package.json` (root — add `"test": "bun test"`)

**Interfaces:**
- Produces (later tasks import via `@atlas/api/approvals/state`): `type ProposalStatus = "pending" | "approved" | "rejected" | "edited" | "executed" | "failed"`; `type ProposalAction = "approve" | "reject" | "edit" | "execute" | "fail"`; `function transition(current: ProposalStatus, action: ProposalAction): ProposalStatus`; `class TransitionError extends Error`.

- [ ] **Step 1: Write failing tests**

Create `packages/api/src/approvals/state.test.ts`:

```ts
import { describe, expect, it } from "bun:test";

import { TransitionError, transition } from "./state";

describe("proposal transition machine", () => {
  it("pending can be approved, rejected, edited", () => {
    expect(transition("pending", "approve")).toBe("approved");
    expect(transition("pending", "reject")).toBe("rejected");
    expect(transition("pending", "edit")).toBe("edited");
  });
  it("edited can be approved or rejected", () => {
    expect(transition("edited", "approve")).toBe("approved");
    expect(transition("edited", "reject")).toBe("rejected");
  });
  it("approved can execute or fail", () => {
    expect(transition("approved", "execute")).toBe("executed");
    expect(transition("approved", "fail")).toBe("failed");
  });
  it("terminal states reject every action", () => {
    for (const s of ["rejected", "executed", "failed"] as const) {
      for (const a of ["approve", "reject", "edit", "execute", "fail"] as const) {
        expect(() => transition(s, a)).toThrow(TransitionError);
      }
    }
  });
  it("pending cannot execute directly", () => {
    expect(() => transition("pending", "execute")).toThrow(TransitionError);
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test state`
Expected: FAIL — module `./state` not found.

- [ ] **Step 3: Implement state machine**

Create `packages/api/src/approvals/state.ts`:

```ts
export type ProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "edited"
  | "executed"
  | "failed";

export type ProposalAction = "approve" | "reject" | "edit" | "execute" | "fail";

export class TransitionError extends Error {
  constructor(current: ProposalStatus, action: ProposalAction) {
    super(`Invalid proposal transition: ${current} --${action}-->`);
    this.name = "TransitionError";
  }
}

const TABLE: Record<ProposalStatus, Partial<Record<ProposalAction, ProposalStatus>>> = {
  pending: { approve: "approved", reject: "rejected", edit: "edited" },
  edited: { approve: "approved", reject: "rejected" },
  approved: { execute: "executed", fail: "failed" },
  rejected: {},
  executed: {},
  failed: {},
};

export function transition(current: ProposalStatus, action: ProposalAction): ProposalStatus {
  const next = TABLE[current][action];
  if (!next) throw new TransitionError(current, action);
  return next;
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test state`
Expected: PASS (5 tests).

- [ ] **Step 5: Add root test script + commit**

Add to root `package.json` scripts: `"test": "bun test"`.

Run: `bun run test -- state` → PASS.
Run: `git add package.json packages/api/src/approvals && git commit -m "feat(api): proposal status transition machine + bun test runner"`

---

### Task 2: Database schema — proposals + chat tables

**Files:**
- Create: `packages/db/src/schema/app.ts`, `packages/api/src/audit-types.ts`
- Modify: `packages/db/src/schema/index.ts`

**Interfaces:**
- Produces tables (later tasks import from `@atlas/db/schema/app`): `proposals` (`id`, `actionType`, `summary`, `payload`, `status`, `source`, `idempotencyKey` UNIQUE, `createdAt`, `updatedAt`), `chat_sessions` (`id`, `title`, `createdAt`, `updatedAt`), `chat_messages` (`id`, `sessionId` FK cascade, `role` user|assistant, `content`, `createdAt`), `chat_tool_calls` (`id`, `sessionId` FK cascade, `name`, `args`, `result`, `createdAt`).
- Produces (db + routers import): `proposalActionValues`, `proposalStatusValues` const arrays from `@atlas/api/audit-types`.

- [ ] **Step 1: Write shared enum module**

Create `packages/api/src/audit-types.ts` (kept separate from `state.ts` so `@atlas/db` never imports evlog or state logic):

```ts
export const proposalActionValues = [
  "send_email",
  "create_event",
  "modify_event",
  "complete_task",
] as const;

export const proposalStatusValues = [
  "pending",
  "approved",
  "rejected",
  "edited",
  "executed",
  "failed",
] as const;
```

- [ ] **Step 2: Write schema file**

Create `packages/db/src/schema/app.ts`:

```ts
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { proposalActionValues, proposalStatusValues } from "@atlas/api/audit-types";

export const proposals = pgTable(
  "proposals",
  {
    id: text("id").primaryKey(),
    actionType: text("action_type", { enum: proposalActionValues }).notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status", { enum: proposalStatusValues }).default("pending").notNull(),
    source: text("source", { enum: ["chat", "agent", "user"] }).notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("proposals_status_idx").on(table.status, table.createdAt)],
);

export const chatSessions = pgTable("chat_sessions", {
  id: text("id").primaryKey(),
  title: text("title"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("chat_messages_session_idx").on(table.sessionId, table.createdAt)],
);

export const chatToolCalls = pgTable(
  "chat_tool_calls",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("chat_tool_calls_session_idx").on(table.sessionId)],
);
```

Note: `state.ts` string-literal `ProposalStatus` is structurally identical to `proposalStatusValues[number]` — no changes needed there.

- [ ] **Step 3: Export schema + push to database**

`packages/db/src/schema/index.ts` becomes:

```ts
export * from "./app";
export * from "./auth";
export {};
```

Check `packages/db/package.json` depends on `@atlas/api` (workspace); if not, add `"@atlas/api": "workspace:*"` and run `bun install`.

Run: `bun run db:start && bun run db:push`
Expected: drizzle-kit reports creating `proposals`, `chat_sessions`, `chat_messages`, `chat_tool_calls`.

- [ ] **Step 4: Type-check + commit**

Run: `bun run check-types` → PASS.
Run: `git add packages/db/src/schema packages/api/src/audit-types.ts packages/db/package.json && git commit -m "feat(db): proposals and chat tables"`

---
### Task 3: AI types + SSE parser + OpenAI-compatible adapter (opencode-go / OpenAI)

**Files:**
- Create: `packages/api/src/ai.ts`, `apps/server/src/ai/sse.ts`, `apps/server/src/ai/openai-compatible.ts`, `apps/server/src/ai/adapters.test.ts`

**Interfaces:**
- Produces (Tasks 4–6, 10 consume):
  - `AIProvider = { streamChat(opts: ChatOptions): AsyncIterable<AIEvent> }`
  - `ChatOptions = { system?: string; messages: AIMessage[]; tools?: AITool[] }`
  - `AIMessage = { role: "system" | "user" | "assistant" | "tool"; content: string; toolCalls?: { id: string; name: string; args: unknown }[]; toolCallId?: string; name?: string }` (`name` carries the tool name on `role:"tool"` messages — required by Gemini's `functionResponse`)
  - `AITool = { name: string; description: string; parameters: Record<string, unknown> }`
  - `AIEvent = { type: "text-delta"; text: string } | { type: "tool-calls"; calls: { id: string; name: string; args: unknown }[] } | { type: "done"; reason: "stop" | "tool-calls" | "length" }`
  - `openaiCompatible(cfg: { baseUrl: string; apiKey: string; model: string }): AIProvider`
  - `sseData(res: Response): AsyncGenerator<string>`

- [ ] **Step 1: Write failing adapter tests**

Create `apps/server/src/ai/adapters.test.ts`:

```ts
import { describe, expect, it } from "bun:test";

import { openaiCompatible } from "./openai-compatible";

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("openai-compatible adapter", () => {
  it("streams text deltas then done(stop)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse(
        [
          'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
      )) as typeof fetch;
    try {
      const ai = openaiCompatible({ baseUrl: "http://x/v1", apiKey: "k", model: "m" });
      const events = [];
      for await (const ev of ai.streamChat({ messages: [{ role: "user", content: "hi" }] })) events.push(ev);
      expect(events).toEqual([
        { type: "text-delta", text: "Hel" },
        { type: "text-delta", text: "lo" },
        { type: "done", reason: "stop" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("aggregates streamed tool_calls and emits tool-calls event", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse(
        [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"queue_proposal","arguments":"{\\"summary\\""}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"Call Paul\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
      )) as typeof fetch;
    try {
      const ai = openaiCompatible({ baseUrl: "http://x/v1", apiKey: "k", model: "m" });
      const events = [];
      for await (const ev of ai.streamChat({
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "queue_proposal", description: "d", parameters: { type: "object" } }],
      })) events.push(ev);
      expect(events).toEqual([
        { type: "tool-calls", calls: [{ id: "c1", name: "queue_proposal", args: { summary: "Call Paul" } }] },
        { type: "done", reason: "tool-calls" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("throws on non-2xx", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("boom", { status: 401 })) as typeof fetch;
    try {
      const ai = openaiCompatible({ baseUrl: "http://x/v1", apiKey: "k", model: "m" });
      const consume = async () => {
        for await (const _ of ai.streamChat({ messages: [{ role: "user", content: "hi" }] })) {
          // drain
        }
      };
      await expect(consume()).rejects.toThrow("401");
    } finally {
      globalThis.fetch = original;
    }
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test adapters`
Expected: FAIL — `./openai-compatible` not found.

- [ ] **Step 3: Implement AI types, SSE parser, adapter**

Create `packages/api/src/ai.ts`:

```ts
export type AIRole = "system" | "user" | "assistant" | "tool";

export type AIMessage = {
  role: AIRole;
  content: string;
  toolCalls?: { id: string; name: string; args: unknown }[];
  toolCallId?: string;
  name?: string;
};

export type AITool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type AIEvent =
  | { type: "text-delta"; text: string }
  | { type: "tool-calls"; calls: { id: string; name: string; args: unknown }[] }
  | { type: "done"; reason: "stop" | "tool-calls" | "length" };

export type ChatOptions = {
  system?: string;
  messages: AIMessage[];
  tools?: AITool[];
};

export type AIProvider = {
  streamChat(opts: ChatOptions): AsyncIterable<AIEvent>;
};
```

Create `apps/server/src/ai/sse.ts`:

```ts
/** Parse an SSE body into raw `data:` payload strings (event names ignored). */
export async function* sseData(res: Response): AsyncGenerator<string> {
  if (!res.body) throw new Error("sseData: response has no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
    }
  } finally {
    reader.releaseLock();
  }
}
```

Create `apps/server/src/ai/openai-compatible.ts`:

```ts
import type { AIEvent, AIMessage, AIProvider, AITool } from "@atlas/api/ai";

import { sseData } from "./sse";

type WireMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

function toWire(messages: AIMessage[]): WireMessage[] {
  return messages.map((m): WireMessage => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

function toWireTools(tools: AITool[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function openaiCompatible(cfg: { baseUrl: string; apiKey: string; model: string }): AIProvider {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return {
    async *streamChat(opts): AsyncGenerator<AIEvent> {
      const messages = [...(opts.system ? [{ role: "system" as const, content: opts.system }] : []), ...toWire(opts.messages)];
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          stream: true,
          messages,
          ...(opts.tools?.length ? { tools: toWireTools(opts.tools) } : {}),
        }),
      });
      if (!res.ok) throw new Error(`openai-compatible ${res.status}: ${await res.text()}`);

      const toolAcc = new Map<number, { id: string; name: string; args: string }>();
      let finish: string | null = null;

      for await (const data of sseData(res)) {
        if (data === "[DONE]") break;
        const chunk = JSON.parse(data) as {
          choices?: {
            delta?: {
              content?: string;
              tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
            finish_reason?: string | null;
          }[];
        };
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) yield { type: "text-delta", text: choice.delta.content };
        for (const tc of choice?.delta?.tool_calls ?? []) {
          const cur = toolAcc.get(tc.index) ?? { id: "", name: "", args: "" };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name = tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          toolAcc.set(tc.index, cur);
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
      }

      if (toolAcc.size > 0) {
        yield {
          type: "tool-calls",
          calls: [...toolAcc.values()].map((c) => ({
            id: c.id,
            name: c.name,
            args: JSON.parse(c.args || "{}") as unknown,
          })),
        };
      }
      yield {
        type: "done",
        reason:
          toolAcc.size > 0 || finish === "tool_calls"
            ? "tool-calls"
            : finish === "length"
              ? "length"
              : "stop",
      };
    },
  };
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test adapters`
Expected: PASS (3 tests).

- [ ] **Step 5: Type-check + commit**

Run: `bun run check-types` → PASS.
Run: `git add packages/api/src/ai.ts apps/server/src/ai && git commit -m "feat(server): AI provider types + OpenAI-compatible streaming adapter"`

---

### Task 4: Anthropic adapter

**Files:**
- Create: `apps/server/src/ai/anthropic.ts`
- Modify: `apps/server/src/ai/adapters.test.ts`

**Interfaces:**
- Produces: `anthropic(cfg: { apiKey: string; model: string }): AIProvider` (Task 6 factory imports it).
- Consumes: `sseData`, AI types (Task 3).

- [ ] **Step 1: Write failing tests**

Append to `apps/server/src/ai/adapters.test.ts`:

```ts
import { anthropic } from "./anthropic";

describe("anthropic adapter", () => {
  it("streams text deltas and maps stop_reason", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; system?: string };
      expect(body.stream).toBe(true);
      expect(body.system).toBe("sys");
      return sseResponse(
        [
          'event: message_start\ndata: {"type":"message_start"}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop"}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join(""),
      );
    }) as typeof fetch;
    try {
      const ai = anthropic({ apiKey: "k", model: "claude-x" });
      const events = [];
      for await (const ev of ai.streamChat({ system: "sys", messages: [{ role: "user", content: "hi" }] })) {
        events.push(ev);
      }
      expect(events).toEqual([
        { type: "text-delta", text: "Hi" },
        { type: "done", reason: "stop" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("flushes tool_use blocks into tool-calls", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse(
        [
          'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","id":"tu1","name":"queue_proposal"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"summary\\":\\"x\\"}"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop"}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join(""),
      )) as typeof fetch;
    try {
      const ai = anthropic({ apiKey: "k", model: "claude-x" });
      const events = [];
      for await (const ev of ai.streamChat({ messages: [{ role: "user", content: "hi" }] })) events.push(ev);
      expect(events).toEqual([
        { type: "tool-calls", calls: [{ id: "tu1", name: "queue_proposal", args: { summary: "x" } }] },
        { type: "done", reason: "tool-calls" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("maps AIMessage history to Anthropic content blocks", async () => {
    const original = globalThis.fetch;
    let captured: { messages?: unknown[] } | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as { messages?: unknown[] };
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }) as typeof fetch;
    try {
      const ai = anthropic({ apiKey: "k", model: "claude-x" });
      for await (const _ of ai.streamChat({
        messages: [
          { role: "user", content: "do it" },
          {
            role: "assistant",
            content: "on it",
            toolCalls: [{ id: "c1", name: "queue_proposal", args: { summary: "s" } }],
          },
          { role: "tool", toolCallId: "c1", name: "queue_proposal", content: '{"id":"p1"}' },
        ],
      })) {
        // drain
      }
      expect(captured?.messages).toEqual([
        { role: "user", content: "do it" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "on it" },
            { type: "tool_use", id: "c1", name: "queue_proposal", input: { summary: "s" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: '{"id":"p1"}' }] },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test adapters`
Expected: NEW tests FAIL — `./anthropic` not found (3 old tests still pass).

- [ ] **Step 3: Implement Anthropic adapter**

Create `apps/server/src/ai/anthropic.ts`:

```ts
import type { AIEvent, AIMessage, AIProvider } from "@atlas/api/ai";

import { sseData } from "./sse";

function toAnthropicMessages(messages: AIMessage[]) {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") out.push({ role: "user", content: m.content });
    if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: [
          ...(m.content ? [{ type: "text", text: m.content }] : []),
          ...(m.toolCalls?.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args })) ?? []),
        ],
      });
    }
    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content }],
      });
    }
  }
  return out;
}

function mapStopReason(reason: string | null | undefined): "stop" | "tool-calls" | "length" {
  if (reason === "tool_use") return "tool-calls";
  if (reason === "max_tokens") return "length";
  return "stop";
}

export function anthropic(cfg: { apiKey: string; model: string }): AIProvider {
  return {
    async *streamChat(opts): AsyncGenerator<AIEvent> {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 4096,
          stream: true,
          ...(opts.system ? { system: opts.system } : {}),
          messages: toAnthropicMessages(opts.messages),
          ...(opts.tools?.length
            ? {
                tools: opts.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.parameters,
                })),
              }
            : {}),
        }),
      });
      if (!res.ok) throw new Error(`anthropic ${res.status}: ${await res.text()}`);

      const calls: { id: string; name: string; args: unknown }[] = [];
      let cur: { id: string; name: string; json: string } | null = null;
      let stopReason: string | null = null;

      for await (const data of sseData(res)) {
        const evt = JSON.parse(data) as {
          type?: string;
          delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
          content_block?: { type?: string; id?: string; name?: string };
        };
        if (evt.type === "content_block_start" && evt.content_block?.type === "tool_use") {
          cur = { id: evt.content_block.id ?? "", name: evt.content_block.name ?? "", json: "" };
        } else if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta.text) {
          yield { type: "text-delta", text: evt.delta.text };
        } else if (evt.type === "content_block_delta" && evt.delta?.type === "input_json_delta" && cur) {
          cur.json += evt.delta.partial_json ?? "";
        } else if (evt.type === "content_block_stop" && cur) {
          calls.push({ id: cur.id, name: cur.name, args: JSON.parse(cur.json || "{}") as unknown });
          cur = null;
        } else if (evt.type === "message_delta" && evt.delta?.stop_reason) {
          stopReason = evt.delta.stop_reason;
        }
      }

      if (calls.length > 0) yield { type: "tool-calls", calls };
      yield { type: "done", reason: mapStopReason(stopReason) };
    },
  };
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test adapters`
Expected: PASS (6 tests total).

- [ ] **Step 5: Commit**

Run: `bun run check-types` → PASS.
Run: `git add apps/server/src/ai && git commit -m "feat(server): Anthropic streaming adapter"`

---
### Task 5: Google (Gemini) adapter

**Files:**
- Create: `apps/server/src/ai/google.ts`
- Modify: `apps/server/src/ai/adapters.test.ts`

**Interfaces:**
- Produces: `google(cfg: { apiKey: string; model: string }): AIProvider` (Task 6 factory).
- Consumes: `sseData`, AI types (Task 3).

- [ ] **Step 1: Write failing tests**

Append to `apps/server/src/ai/adapters.test.ts`:

```ts
import { google } from "./google";

describe("google adapter", () => {
  it("streams candidate text parts then done(stop)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse(
        [
          'data: {"candidates":[{"content":{"parts":[{"text":"Hey"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":" there"}]},"finishReason":"STOP"}]}\n\n',
        ].join(""),
      )) as typeof fetch;
    try {
      const ai = google({ apiKey: "k", model: "gemini-x" });
      const events = [];
      for await (const ev of ai.streamChat({ messages: [{ role: "user", content: "hi" }] })) events.push(ev);
      expect(events).toEqual([
        { type: "text-delta", text: "Hey" },
        { type: "text-delta", text: " there" },
        { type: "done", reason: "stop" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("collects functionCall parts into tool-calls", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse(
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"queue_proposal","args":{"summary":"y"}}}]},"finishReason":"STOP"}]}\n\n',
      )) as typeof fetch;
    try {
      const ai = google({ apiKey: "k", model: "gemini-x" });
      const events = [];
      for await (const ev of ai.streamChat({ messages: [{ role: "user", content: "hi" }] })) events.push(ev);
      expect(events).toHaveLength(2);
      expect(events[0]?.type).toBe("tool-calls");
      if (events[0]?.type === "tool-calls") {
        expect(events[0].calls[0]?.name).toBe("queue_proposal");
        expect(events[0].calls[0]?.args).toEqual({ summary: "y" });
        expect(events[0].calls[0]?.id).toMatch(/^fn_/);
      }
      expect(events[1]).toEqual({ type: "done", reason: "tool-calls" });
    } finally {
      globalThis.fetch = original;
    }
  });

  it("maps history: assistant toolCalls -> functionCall, tool messages -> functionResponse", async () => {
    const original = globalThis.fetch;
    let captured: { contents?: unknown[] } | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as { contents?: unknown[] };
      return sseResponse('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n');
    }) as typeof fetch;
    try {
      const ai = google({ apiKey: "k", model: "gemini-x" });
      for await (const _ of ai.streamChat({
        messages: [
          { role: "user", content: "do it" },
          {
            role: "assistant",
            content: "sure",
            toolCalls: [{ id: "c1", name: "queue_proposal", args: { summary: "s" } }],
          },
          { role: "tool", toolCallId: "c1", name: "queue_proposal", content: '{"id":"p1"}' },
        ],
      })) {
        // drain
      }
      expect(captured?.contents).toEqual([
        { role: "user", parts: [{ text: "do it" }] },
        {
          role: "model",
          parts: [
            { text: "sure" },
            { functionCall: { name: "queue_proposal", args: { summary: "s" } } },
          ],
        },
        {
          role: "user",
          parts: [{ functionResponse: { name: "queue_proposal", response: { id: "p1" } } }],
        },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("converts JSON Schema parameters to Gemini Schema (uppercase types)", async () => {
    const original = globalThis.fetch;
    let captured:
      | {
          tools?: {
            functionDeclarations?: {
              parameters?: { type?: string; properties?: Record<string, { type?: string }> };
            }[];
          }[];
        }
      | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as typeof captured;
      return sseResponse('data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"STOP"}]}\n\n');
    }) as typeof fetch;
    try {
      const ai = google({ apiKey: "k", model: "gemini-x" });
      for await (const _ of ai.streamChat({
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            name: "queue_proposal",
            description: "Queue",
            parameters: {
              type: "object",
              properties: { summary: { type: "string" } },
              required: ["summary"],
            },
          },
        ],
      })) {
        // drain
      }
      const decl = captured?.tools?.[0]?.functionDeclarations?.[0];
      expect(decl?.parameters?.type).toBe("OBJECT");
      expect(decl?.parameters?.properties?.summary?.type).toBe("STRING");
    } finally {
      globalThis.fetch = original;
    }
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test adapters`
Expected: NEW tests FAIL — `./google` not found (6 old tests still pass).

- [ ] **Step 3: Implement Google adapter**

Create `apps/server/src/ai/google.ts`:

```ts
import type { AIEvent, AIMessage, AIProvider, AITool } from "@atlas/api/ai";

import { sseData } from "./sse";

function geminiType(t: unknown): string {
  if (t === "object") return "OBJECT";
  if (t === "string") return "STRING";
  if (t === "number") return "NUMBER";
  if (t === "boolean") return "BOOLEAN";
  if (t === "array") return "ARRAY";
  return "STRING";
}

function toGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  return {
    type: geminiType(schema.type),
    properties: Object.fromEntries(
      Object.entries(props ?? {}).map(([k, v]) => [
        k,
        v.type === "object"
          ? { type: "OBJECT", ...(v.properties ? { properties: toGeminiSchema(v) } : {}) }
          : v.type === "array"
            ? {
                type: "ARRAY",
                ...(v.items
                  ? { items: toGeminiSchema(v.items as Record<string, unknown>) }
                  : {}),
              }
            : { type: geminiType(v.type), ...(v.enum ? { enum: v.enum } : {}) },
      ]),
    ),
    ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
  };
}

function toGeminiContents(messages: AIMessage[]) {
  return messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      if (m.role === "user") return { role: "user", parts: [{ text: m.content }] };
      if (m.role === "assistant") {
        return {
          role: "model",
          parts: [
            ...(m.content ? [{ text: m.content }] : []),
            ...(m.toolCalls?.map((c) => ({ functionCall: { name: c.name, args: c.args } })) ?? []),
          ],
        };
      }
      let response: unknown;
      try {
        response = JSON.parse(m.content);
      } catch {
        response = { result: m.content };
      }
      return {
        role: "user",
        parts: [{ functionResponse: { name: m.name ?? m.toolCallId ?? "unknown", response } }],
      };
    });
}

export function google(cfg: { apiKey: string; model: string }): AIProvider {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${cfg.model}:streamGenerateContent?alt=sse&key=${cfg.apiKey}`;
  return {
    async *streamChat(opts): AsyncGenerator<AIEvent> {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(opts.system ? { systemInstruction: { parts: [{ text: opts.system }] } } : {}),
          contents: toGeminiContents(opts.messages),
          ...(opts.tools?.length
            ? {
                tools: [
                  {
                    functionDeclarations: opts.tools.map((t: AITool) => ({
                      name: t.name,
                      description: t.description,
                      parameters: toGeminiSchema(t.parameters),
                    })),
                  },
                ],
              }
            : {}),
        }),
      });
      if (!res.ok) throw new Error(`google ${res.status}: ${await res.text()}`);

      const calls: { id: string; name: string; args: unknown }[] = [];

      for await (const data of sseData(res)) {
        const chunk = JSON.parse(data) as {
          candidates?: {
            content?: {
              parts?: { text?: string; functionCall?: { name: string; args: Record<string, unknown> } }[];
            };
          }[];
        };
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          if (part.text) yield { type: "text-delta", text: part.text };
          if (part.functionCall) {
            calls.push({
              id: `fn_${crypto.randomUUID()}`,
              name: part.functionCall.name,
              args: part.functionCall.args,
            });
          }
        }
      }

      if (calls.length > 0) yield { type: "tool-calls", calls };
      yield { type: "done", reason: calls.length > 0 ? "tool-calls" : "stop" };
    },
  };
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test adapters`
Expected: PASS (10 tests total).

- [ ] **Step 5: Commit**

Run: `bun run check-types` → PASS.
Run: `git add apps/server/src/ai && git commit -m "feat(server): Google Gemini streaming adapter"`

---

### Task 6: Env keys + provider factory + services wiring

**Files:**
- Create: `apps/server/src/ai/provider.ts`, `apps/server/src/ai/provider.test.ts`
- Modify: `apps/server/.env.schema`, `apps/server/.env`, `apps/server/src/services.ts`

**Interfaces:**
- Produces: `createProvider(env: ProviderEnv): AIProvider` where `ProviderEnv = { AI_PROVIDER: string; AI_MODEL: string; AI_API_KEY: string; AI_BASE_URL: string }` (all strings, possibly empty); services exports `getAI(): AIProvider` (lazy singleton).
- Consumes: `openaiCompatible` (T3), `anthropic` (T4), `google` (T5), generated `ENV`.

- [ ] **Step 1: Write failing factory tests**

Create `apps/server/src/ai/provider.test.ts`:

```ts
import { describe, expect, it } from "bun:test";

import { createProvider } from "./provider";

const full = { AI_PROVIDER: "x", AI_MODEL: "m", AI_API_KEY: "k", AI_BASE_URL: "http://b/v1" };

describe("createProvider", () => {
  it("selects openai-compatible for opencode-go with required base url", () => {
    expect(createProvider({ ...full, AI_PROVIDER: "opencode-go" })).toHaveProperty("streamChat");
  });
  it("selects openai-compatible for openai (defaults base url)", () => {
    expect(createProvider({ ...full, AI_PROVIDER: "openai" })).toHaveProperty("streamChat");
  });
  it("selects anthropic adapter", () => {
    expect(createProvider({ ...full, AI_PROVIDER: "anthropic" })).toHaveProperty("streamChat");
  });
  it("selects google adapter", () => {
    expect(createProvider({ ...full, AI_PROVIDER: "google" })).toHaveProperty("streamChat");
  });
  it("throws on missing model", () => {
    expect(() => createProvider({ ...full, AI_PROVIDER: "anthropic", AI_MODEL: "" })).toThrow("AI_MODEL");
  });
  it("throws on empty api key", () => {
    expect(() => createProvider({ ...full, AI_PROVIDER: "anthropic", AI_API_KEY: "" })).toThrow("AI_API_KEY");
  });
  it("throws on opencode-go without base url", () => {
    expect(() => createProvider({ ...full, AI_PROVIDER: "opencode-go", AI_BASE_URL: "" })).toThrow(
      "AI_BASE_URL",
    );
  });
  it("throws on unknown provider", () => {
    expect(() => createProvider({ ...full, AI_PROVIDER: "nope" })).toThrow("AI_PROVIDER");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test provider`
Expected: FAIL — `./provider` not found.

- [ ] **Step 3: Implement factory**

Create `apps/server/src/ai/provider.ts`:

```ts
import type { AIProvider } from "@atlas/api/ai";

import { anthropic } from "./anthropic";
import { google } from "./google";
import { openaiCompatible } from "./openai-compatible";

export type ProviderEnv = {
  AI_PROVIDER: string;
  AI_MODEL: string;
  AI_API_KEY: string;
  AI_BASE_URL: string;
};

export function createProvider(env: ProviderEnv): AIProvider {
  const provider = env.AI_PROVIDER.trim();
  const model = env.AI_MODEL.trim();
  const apiKey = env.AI_API_KEY.trim();
  const baseUrl = env.AI_BASE_URL.trim();

  if (!model) throw new Error("AI_MODEL is not set — set it in apps/server/.env");
  if (!apiKey) throw new Error("AI_API_KEY is not set — set it in apps/server/.env");

  if (provider === "opencode-go") {
    if (!baseUrl) throw new Error("AI_BASE_URL is not set — opencode-go requires its API base URL");
    return openaiCompatible({ baseUrl, apiKey, model });
  }
  if (provider === "openai") {
    return openaiCompatible({ baseUrl: baseUrl || "https://api.openai.com/v1", apiKey, model });
  }
  if (provider === "anthropic") return anthropic({ apiKey, model });
  if (provider === "google") return google({ apiKey, model });

  throw new Error(
    `AI_PROVIDER "${provider}" is not one of: opencode-go, openai, anthropic, google`,
  );
}
```

- [ ] **Step 4: Add env keys + regenerate + wire services**

1. Add four keys to `apps/server/.env.schema` (match the file's existing line format — read how `DATABASE_URL` etc. are declared and follow exactly): `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `AI_BASE_URL`.
2. Set the same four keys to empty string values in `apps/server/.env` (gitignored) using EnvSitter `envsitter_set` with `write: true`.
3. Run: `bun run env:generate`
Expected: `apps/server/src/env.ts` now types `ENV.AI_PROVIDER`, `ENV.AI_MODEL`, `ENV.AI_API_KEY`, `ENV.AI_BASE_URL` as strings.

4. Replace `apps/server/src/services.ts`:

```ts
import { createAuth } from "@atlas/auth";
import { createDb } from "@atlas/db";

import { createProvider } from "./ai/provider";
import { ENV, desktopOrigins } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db, desktopOrigins);

// ponytail: provider built from env vars; move to ai_providers table + web config when admin UI lands (spec §3)
let aiSingleton: ReturnType<typeof createProvider> | null = null;
export function getAI(): ReturnType<typeof createProvider> {
  aiSingleton ??= createProvider(ENV);
  return aiSingleton;
}
```

Note: lazy singleton so module import (tests, type-check) never throws on empty AI_* keys — only the live server's first `getAI()` call requires them.

- [ ] **Step 5: Run tests to verify pass + commit**

Run: `bun test provider` → PASS (8 tests).
Run: `bun run check-types` → PASS.
Run: `git add apps/server && git commit -m "feat(server): AI provider factory + env config"` (`.env` is gitignored; only `.env.schema`, `env.ts`, `services.ts` stage).

---
### Task 7: Context extension, auth denial audit, audit drains

**Files:**
- Create: `packages/api/src/audit.ts`, `apps/server/src/test-helpers.ts`, `apps/server/src/auth.test.ts`
- Modify: `packages/api/package.json`, `packages/api/src/context.ts`, `packages/api/src/index.ts`, `apps/server/src/context.ts`, `apps/server/src/index.ts`, `.gitignore`

**Interfaces:**
- Produces:
  - `Context = { session: Session | null; db: Database; log: AuditableLogger; ai: AIProvider }` (from `@atlas/api/context`)
  - `atlasAudit` catalog with `PROPOSAL_CREATED|APPROVED|REJECTED|EDITED` (target `proposal`)
  - `makeContext(opts?: { session?: Session | null; ai?: AIProvider }): Context` and `testSession` (from `apps/server/src/test-helpers`) — later integration tests import these
- Consumes: Tasks 1–6 modules; evlog exports `mockAudit`, `defineAuditCatalog`, `auditEnricher`, `auditOnly`, `signed`, `useLogger` (all verified present).

- [ ] **Step 1: Write failing auth tests**

Create `apps/server/src/auth.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { call } from "@orpc/server";
import { mockAudit } from "evlog";

import { appRouter } from "@atlas/api/routers/index";

import { makeContext, testSession } from "./test-helpers";

describe("auth guard", () => {
  it("rejects protected procedures without a session and audits the denial", async () => {
    const captured = mockAudit();
    try {
      const err = (await call(appRouter.privateData, undefined, {
        context: makeContext({ session: null }),
      }).catch((e: unknown) => e)) as { code?: string };
      expect(err.code).toBe("UNAUTHORIZED");
      expect(captured.toIncludeAuditOf({ action: "atlas.AUTH_DENIED", outcome: "denied" })).toBe(
        true,
      );
    } finally {
      captured.restore();
    }
  });

  it("allows protected procedures with a session", async () => {
    const out = await call(appRouter.privateData, undefined, {
      context: makeContext({ session: testSession }),
    });
    expect(out.user?.id).toBe("u_test");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test auth`
Expected: FAIL — `./test-helpers` not found (or context shape mismatch).

- [ ] **Step 3: Extend Context + requireAuth deny**

1. `packages/api/package.json`: add `"evlog": "catalog:"` to dependencies. Run `bun install`.

2. Replace `packages/api/src/context.ts`:

```ts
import type { Session } from "@atlas/auth";
import type { Database } from "@atlas/db";
import type { AuditableLogger } from "evlog";

import type { AIProvider } from "./ai";

export type Context = {
  session: Session | null;
  db: Database;
  log: AuditableLogger;
  ai: AIProvider;
};
```

3. In `packages/api/src/index.ts`, replace `requireAuth`:

```ts
const requireAuth = o.middleware(async ({ context, next }) => {
  if (!context.session?.user) {
    context.log.audit.deny("No session on protected procedure", {
      action: "atlas.AUTH_DENIED",
      actor: { type: "api", id: "anonymous" },
      target: { type: "rpc", id: "protected" },
    });
    throw new ORPCError("UNAUTHORIZED");
  }
  return next({
    context: {
      session: context.session,
    },
  });
});
```

4. Create `packages/api/src/audit.ts`:

```ts
import { defineAuditCatalog } from "evlog";

export const atlasAudit = defineAuditCatalog("atlas", {
  PROPOSAL_CREATED: { target: "proposal" },
  PROPOSAL_APPROVED: { target: "proposal" },
  PROPOSAL_REJECTED: { target: "proposal" },
  PROPOSAL_EDITED: { target: "proposal" },
});
```

5. Replace `apps/server/src/context.ts`:

```ts
import type { Context as ApiContext } from "@atlas/api/context";
import type { Context as HonoContext } from "hono";

import { auth, db, getAI } from "./services";

export type CreateContextOptions = {
  context: HonoContext;
};

export async function createContext({ context }: CreateContextOptions): Promise<ApiContext> {
  const session = await auth.api.getSession({
    headers: context.req.raw.headers,
  });
  return {
    db,
    session,
    log: context.get("log"),
    ai: getAI(),
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
```

Note: `context.get("log")` needs the `EvlogVariables` Hono app typing — `apps/server/src/index.ts` already declares `new Hono<EvlogVariables>()`. If `HonoContext` here loses that, type the param as `Hono<EvlogVariables>` instead.

⚠️ `getAI()` runs inside `createContext` — it must NOT be called for health checks (publicProcedure doesn't need `ai`, but context creation is global to the RPCHandler). Because `getAI()` throws on empty keys, server boot with unset AI config would break health checks. Fix: make `createContext` lazy-safe — only build `ai` via a Proxy-free approach: accept that P0 server requires AI_* keys at boot (document in README env section of Task 13). If prefered, catch in `createContext` and pass `ai: null!` — **decide: require keys at boot (simpler, documented)**.

6. Create `apps/server/src/test-helpers.ts`:

```ts
import type { AIProvider } from "@atlas/api/ai";
import type { Context } from "@atlas/api/context";
import type { Session } from "@atlas/auth";
import { initLogger } from "evlog";
import { useLogger } from "evlog/hono";

import { db } from "./services";

initLogger({ env: { service: "atlas-test" } });

export const testSession = {
  id: "sess_test",
  userId: "u_test",
  token: "tok_test",
  expiresAt: new Date(Date.now() + 3_600_000),
  createdAt: new Date(),
  updatedAt: new Date(),
  user: {
    id: "u_test",
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
    image: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
} as unknown as Session;

/** Provider that throws if invoked — tests must pass their own fake. */
export function failingAI(): AIProvider {
  return {
    streamChat() {
      throw new Error("failingAI: pass a fake AIProvider to makeContext");
    },
  };
}

export function makeContext(opts: { session?: Session | null; ai?: AIProvider } = {}): Context {
  return {
    db,
    session: opts.session === undefined ? testSession : opts.session,
    log: useLogger(),
    ai: opts.ai ?? failingAI(),
  };
}
```

- [ ] **Step 4: Wire audit drains in server index**

In `apps/server/src/index.ts`:

1. Extend evlog imports:

```ts
import { auditEnricher, auditOnly, initLogger, signed } from "evlog";
```

2. After `initLogger({ env: { service: "atlas-server" } });` add:

```ts
// ponytail: hash-chain state is in-memory (single process, single user); add state.{load,save} if multi-process
const auditSink = auditOnly(
  signed(createFsDrain({ dir: ".audit/" }), { strategy: "hash-chain" }),
  { await: true },
);
const devDrain = process.env.NODE_ENV === "production" ? undefined : createFsDrain();
const drains = [devDrain, auditSink].filter((d): d is NonNullable<typeof d> => Boolean(d));
```

3. Replace the `app.use(evlog({ drain: ... }))` line:

```ts
app.use(
  evlog({
    enrich: (ctx) => auditEnricher()(ctx),
    drain: drains,
  }),
);
```

4. `.gitignore` — add under `# Logs`: `.audit/`

- [ ] **Step 5: Run tests to verify pass + commit**

Run: `bun test auth` → PASS (2 tests).
Run: `bun run check-types` → PASS.
Run: `git add packages/api apps/server/src/context.ts apps/server/src/index.ts apps/server/src/test-helpers.ts apps/server/src/auth.test.ts .gitignore && git commit -m "feat: extend RPC context with log+ai, audit auth denials, wire audit sink"`

---

### Task 8: Approvals procedures (list/create/approve/reject/edit) + integration tests

**Files:**
- Create: `packages/api/src/routers/approvals.ts`, `packages/api/src/approvals/bus.ts`, `apps/server/src/approvals.integration.test.ts`
- Modify: `packages/api/src/routers/index.ts`

**Interfaces:**
- Consumes: `transition`/`TransitionError` (T1), `proposals` table + `proposalActionValues` (T2), `atlasAudit` (T7), `makeContext` (T7).
- Produces (T9, T10, web pages consume):
  - `ProposalJson` = `{ id, actionType, summary, payload, status, source, createdAt, updatedAt }`
  - `approvals.list(): Promise<ProposalJson[]>` (newest first)
  - `approvals.create({ actionType, summary, payload, idempotencyKey, source }): Promise<ProposalJson>` — idempotent on `idempotencyKey`
  - `approvals.approve({ id })` / `approvals.reject({ id })` / `approvals.edit({ id, summary?, payload? })`
  - Invalid transition → ORPCError `CONFLICT`; unknown id → `NOT_FOUND`
  - Bus: `notifyProposalChange(change)`, `subscribeProposalChanges(listener): () => void`, `listenerCount(): number` (T9)
  - Internal helper `pendingRows(ctx)` exported on the router object for T9 reuse

- [ ] **Step 1: Write failing integration tests**

Create `apps/server/src/approvals.integration.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { call } from "@orpc/server";
import { mockAudit } from "evlog";

import { appRouter } from "@atlas/api/routers/index";
import { proposals } from "@atlas/db/schema/app";

import { makeContext } from "./test-helpers";

const ctx = makeContext();
const newKey = () => `test-${crypto.randomUUID()}`;

describe("approvals procedures", () => {
  it("creates, is idempotent on key, lists, approves, audits", async () => {
    const captured = mockAudit();
    try {
      const input = {
        actionType: "complete_task" as const,
        summary: "Call Paul",
        payload: { due: "friday" },
        idempotencyKey: newKey(),
        source: "chat" as const,
      };
      const created = await call(appRouter.approvals.create, input, { context: ctx });
      expect(created.status).toBe("pending");

      const dup = await call(appRouter.approvals.create, input, { context: ctx });
      expect(dup.id).toBe(created.id);

      const list = await call(appRouter.approvals.list, undefined, { context: ctx });
      expect(list.some((p) => p.id === created.id)).toBe(true);

      const approved = await call(
        appRouter.approvals.approve,
        { id: created.id },
        { context: ctx },
      );
      expect(approved.status).toBe("approved");

      expect(
        captured.toIncludeAuditOf({ action: "atlas.PROPOSAL_CREATED", target: { id: created.id } }),
      ).toBe(true);
      expect(
        captured.toIncludeAuditOf({
          action: "atlas.PROPOSAL_APPROVED",
          target: { id: created.id },
          outcome: "success",
        }),
      ).toBe(true);
    } finally {
      captured.restore();
    }
  });

  it("rejects a pending proposal with audit", async () => {
    const captured = mockAudit();
    try {
      const created = await call(
        appRouter.approvals.create,
        {
          actionType: "send_email",
          summary: "nope",
          payload: {},
          idempotencyKey: newKey(),
          source: "chat",
        },
        { context: ctx },
      );
      const rejected = await call(
        appRouter.approvals.reject,
        { id: created.id },
        { context: ctx },
      );
      expect(rejected.status).toBe("rejected");
      expect(
        captured.toIncludeAuditOf({
          action: "atlas.PROPOSAL_REJECTED",
          target: { id: created.id },
        }),
      ).toBe(true);
    } finally {
      captured.restore();
    }
  });

  it("edits a pending proposal (status -> edited) with audit", async () => {
    const captured = mockAudit();
    try {
      const created = await call(
        appRouter.approvals.create,
        {
          actionType: "complete_task",
          summary: "v1",
          payload: { n: 1 },
          idempotencyKey: newKey(),
          source: "chat",
        },
        { context: ctx },
      );
      const edited = await call(
        appRouter.approvals.edit,
        { id: created.id, summary: "v2", payload: { n: 2 } },
        { context: ctx },
      );
      expect(edited.status).toBe("edited");
      expect(edited.summary).toBe("v2");
      expect(
        captured.toIncludeAuditOf({ action: "atlas.PROPOSAL_EDITED", target: { id: created.id } }),
      ).toBe(true);
    } finally {
      captured.restore();
    }
  });

  it("fails double-approve with CONFLICT", async () => {
    const created = await call(
      appRouter.approvals.create,
      {
        actionType: "complete_task",
        summary: "twice",
        payload: {},
        idempotencyKey: newKey(),
        source: "chat",
      },
      { context: ctx },
    );
    await call(appRouter.approvals.approve, { id: created.id }, { context: ctx });
    const err = (await call(appRouter.approvals.approve, { id: created.id }, { context: ctx }).catch(
      (e: unknown) => e,
    )) as { code?: string };
    expect(err.code).toBe("CONFLICT");
  });

  it("returns NOT_FOUND for unknown id", async () => {
    const err = (await call(appRouter.approvals.approve, { id: "nope" }, { context: ctx }).catch(
      (e: unknown) => e,
    )) as { code?: string };
    expect(err.code).toBe("NOT_FOUND");
  });

  it("persists returned status to the row", async () => {
    const created = await call(
      appRouter.approvals.create,
      {
        actionType: "modify_event",
        summary: "move meeting",
        payload: {},
        idempotencyKey: newKey(),
        source: "agent",
      },
      { context: ctx },
    );
    const rows = await ctx.db.select().from(proposals).where(eq(proposals.id, created.id));
    expect(rows[0]?.status).toBe("pending");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test approvals.integration`
Expected: FAIL — `approvals` not on appRouter.
Pre-req: `bun run db:start && bun run db:push` if DB not running.

- [ ] **Step 3: Create the proposal change bus**

Create `packages/api/src/approvals/bus.ts`:

```ts
import type { ProposalStatus } from "./state";

export type ProposalChange = { id: string; status: ProposalStatus };

type Listener = (change: ProposalChange) => void;

const listeners = new Set<Listener>();

export function notifyProposalChange(change: ProposalChange): void {
  for (const l of listeners) l(change);
}

export function subscribeProposalChanges(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function listenerCount(): number {
  return listeners.size;
}
```

- [ ] **Step 4: Implement approvals router**

Create `packages/api/src/routers/approvals.ts`:

```ts
import { desc, eq, inArray } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import type { Database } from "@atlas/db";
import { proposals } from "@atlas/db/schema/app";

import { notifyProposalChange } from "../approvals/bus";
import {
  TransitionError,
  transition,
  type ProposalStatus,
} from "../approvals/state";
import { atlasAudit } from "../audit";
import { proposalActionValues } from "../audit-types";
import { protectedProcedure } from "../index";

const ProposalJson = z.object({
  id: z.string(),
  actionType: z.enum(proposalActionValues),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum([
    "pending",
    "approved",
    "rejected",
    "edited",
    "executed",
    "failed",
  ]),
  source: z.enum(["chat", "agent", "user"]),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type ProposalJson = z.infer<typeof ProposalJson>;

const createInput = z.object({
  actionType: z.enum(proposalActionValues),
  summary: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(1),
  source: z.enum(["chat", "agent", "user"]),
});

function toJson(row: typeof proposals.$inferSelect): ProposalJson {
  return {
    id: row.id,
    actionType: row.actionType,
    summary: row.summary,
    payload: row.payload,
    status: row.status,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function loadOrThrow(db: Database, id: string): Promise<typeof proposals.$inferSelect> {
  const rows = await db.select().from(proposals).where(eq(proposals.id, id));
  const row = rows[0];
  if (!row) throw new ORPCError("NOT_FOUND");
  return row;
}

function statusOrConflict(row: typeof proposals.$inferSelect, action: "approve" | "reject" | "edit"): ProposalStatus {
  try {
    return transition(row.status, action);
  } catch (e) {
    if (e instanceof TransitionError) {
      throw new ORPCError("CONFLICT", { data: { status: row.status } });
    }
    throw e;
  }
}

async function applyTransition(
  ctx: { db: Database; log: import("@atlas/api/context")["log"] },
  id: string,
  action: "approve" | "reject" | "edit",
  audit: (o: { actor: { type: "user"; id: string }; target: { id: string } }) => unknown,
  patch: Partial<typeof proposals.$inferInsert> = {},
): Promise<ProposalJson> {
  const row = await loadOrThrow(ctx.db, id);
  const next = statusOrConflict(row, action);
  const [updated] = await ctx.db
    .update(proposals)
    .set({ ...patch, status: next, updatedAt: new Date() })
    .where(eq(proposals.id, row.id))
    .returning();
  ctx.log.audit(
    audit({
      actor: { type: "user", id: "single-user" },
      target: { id: row.id },
    }),
  );
  notifyProposalChange({ id: row.id, status: next });
  return toJson(updated!);
}

export const approvalsRouter = {
  list: protectedProcedure.handler(async ({ context }) => {
    const rows = await context.db.select().from(proposals).orderBy(desc(proposals.createdAt));
    return rows.map(toJson);
  }),

  create: protectedProcedure.input(createInput).handler(async ({ context, input }) => {
    const [inserted] = await context.db
      .insert(proposals)
      .values({
        id: crypto.randomUUID(),
        actionType: input.actionType,
        summary: input.summary,
        payload: input.payload,
        status: "pending",
        source: input.source,
        idempotencyKey: input.idempotencyKey,
      })
      .onConflictDoNothing({ target: proposals.idempotencyKey })
      .returning();

    const row =
      inserted ??
      (
        await context.db
          .select()
          .from(proposals)
          .where(eq(proposals.idempotencyKey, input.idempotencyKey))
      )[0];

    if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");

    if (inserted) {
      context.log.audit(
        atlasAudit.PROPOSAL_CREATED({
          actor: { type: "user", id: "single-user" },
          target: { id: row.id },
        }),
      );
      notifyProposalChange({ id: row.id, status: row.status });
    }
    return toJson(row);
  }),

  approve: protectedProcedure.input(z.object({ id: z.string() })).handler(({ context, input }) =>
    applyTransition(context, input.id, "approve", atlasAudit.PROPOSAL_APPROVED),
  ),

  reject: protectedProcedure.input(z.object({ id: z.string() })).handler(({ context, input }) =>
    applyTransition(context, input.id, "reject", atlasAudit.PROPOSAL_REJECTED),
  ),

  edit: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        summary: z.string().min(1).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .handler(({ context, input }) =>
      applyTransition(context, input.id, "edit", atlasAudit.PROPOSAL_EDITED, {
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      }),
    ),

  /** Non-terminal rows awaiting action — reused by subscribe (Task 9). */
  async pendingRows(db: Database) {
    return db
      .select()
      .from(proposals)
      .where(inArray(proposals.status, ["pending", "edited"]))
      .orderBy(desc(proposals.createdAt));
  },
};
```

- [ ] **Step 5: Compose router**

Modify `packages/api/src/routers/index.ts`:

```ts
import type { RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { approvalsRouter } from "./approvals";

export const appRouter = {
  healthCheck: publicProcedure.handler(() => {
    return "OK";
  }),
  privateData: protectedProcedure.handler(({ context }) => {
    return {
      message: "This is private",
      user: context.session?.user,
    };
  }),
  approvals: approvalsRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
```

- [ ] **Step 6: Run tests to verify pass + commit**

Run: `bun run db:push && bun test approvals.integration`
Expected: PASS (6 tests).
Run: `bun run check-types` → PASS.
Run: `git add packages/api apps/server/src/approvals.integration.test.ts && git commit -m "feat(api): approval queue procedures with idempotent create + audit"`

---
### Task 9: Approvals subscribe (SSE event procedure)

**Files:**
- Create: `apps/server/src/subscribe.integration.test.ts`
- Modify: `packages/api/src/routers/approvals.ts` (add `subscribe`)

**Interfaces:**
- Consumes: `subscribeProposalChanges` (T8 bus), `approvalsRouter.pendingRows` + `toJson` (T8).
- Produces: `approvals.subscribe(): AsyncIterable<{ proposals: ProposalJson[] }>` — first yield = snapshot of pending/edited rows, then a fresh snapshot after every bus change; unsubscribes (listener removed) when the iterator is returned.

- [ ] **Step 1: Write failing test**

Create `apps/server/src/subscribe.integration.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { call } from "@orpc/server";

import { appRouter } from "@atlas/api/routers/index";
import { listenerCount } from "@atlas/api/approvals/bus";

import { makeContext } from "./test-helpers";

const ctx = makeContext();

describe("approvals.subscribe", () => {
  it("yields initial snapshot, then updates after a change, and cleans up listeners", async () => {
    const before = listenerCount();
    const iter = await call(appRouter.approvals.subscribe, undefined, { context: ctx });

    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(Array.isArray(first.value?.proposals)).toBe(true);

    const trigger = (async () => {
      await new Promise((r) => setTimeout(r, 50));
      return call(
        appRouter.approvals.create,
        {
          actionType: "complete_task",
          summary: "sub",
          payload: {},
          idempotencyKey: `sub-${crypto.randomUUID()}`,
          source: "chat",
        },
        { context: ctx },
      );
    })();

    const second = await iter.next();
    const created = await trigger;
    expect(second.done).toBe(false);
    expect(second.value?.proposals.some((p) => p.id === created.id)).toBe(true);

    await iter.return?.(undefined);
    expect(listenerCount()).toBe(before);
  }, 10_000);
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test subscribe.integration`
Expected: FAIL — `subscribe` missing on approvals router.

- [ ] **Step 3: Implement subscribe**

1. Top of `packages/api/src/routers/approvals.ts`: extend import to `import { ORPCError, eventIterator } from "@orpc/server";` and add `import { subscribeProposalChanges } from "../approvals/bus";` (already imports `notifyProposalChange` — merge into one import).

2. Add a change-stream bridge (module scope, above the router):

```ts
async function* changeStream(): AsyncGenerator<void> {
  const queue: import("../approvals/bus").ProposalChange[] = [];
  let wake: (() => void) | null = null;
  const unsubscribe = subscribeProposalChanges((c) => {
    queue.push(c);
    wake?.();
    wake = null;
  });
  try {
    while (true) {
      if (queue.length > 0) {
        queue.shift();
        yield;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    unsubscribe();
  }
}
```

3. Add to `approvalsRouter`:

```ts
  subscribe: protectedProcedure
    .output(eventIterator(z.object({ proposals: z.array(ProposalJson) })))
    .handler(async function* ({ context }) {
      yield { proposals: (await approvalsRouter.pendingRows(context.db)).map(toJson) };
      for await (const _ of changeStream()) {
        yield { proposals: (await approvalsRouter.pendingRows(context.db)).map(toJson) };
      }
    }),
```

Notes: the `for await` loop propagates iterator.return() to `changeStream`'s `finally` → `unsubscribe()`. The `wake` promise never double-resolves (listener nulls it after each call). If a change lands while a snapshot query is in flight it stays queued — no lost events.

- [ ] **Step 4: Run tests to verify pass + commit**

Run: `bun test subscribe.integration`
Expected: PASS (1 test). If it hangs past 10s, re-check the queue shift/wake pairing.
Run: `bun run check-types` → PASS.
Run: `git add packages/api apps/server/src/subscribe.integration.test.ts && git commit -m "feat(api): approvals live subscribe with listener cleanup"`

---

### Task 10: Chat procedures — sessions, history, streaming tool loop

**Files:**
- Create: `packages/api/src/routers/chat.ts`, `apps/server/src/chat.integration.test.ts`
- Modify: `packages/api/src/routers/index.ts`

**Interfaces:**
- Consumes: `AIProvider`/`AITool` (T3), `atlasAudit` (T7), `notifyProposalChange` (T8), tables `chatSessions|chatMessages|chatToolCalls|proposals` (T2), `proposalActionValues` (T2), `makeContext` (T7).
- Produces (web chat page T11 consumes):
  - `chat.createSession({ title? }): Promise<{ id: string }>`
  - `chat.listMessages({ sessionId }): Promise<{ id, role, content, createdAt }[]>`
  - `chat.stream({ sessionId, content: string.min(1) }): AsyncIterable<ChatStreamEvent>` with `ChatStreamEvent = { type: "text"; text } | { type: "proposal"; id; status } | { type: "error"; message } | { type: "done" }`

- [ ] **Step 1: Write failing integration test**

Create `apps/server/src/chat.integration.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { call } from "@orpc/server";
import { mockAudit } from "evlog";

import type { AIProvider } from "@atlas/api/ai";
import { appRouter } from "@atlas/api/routers/index";
import { chatToolCalls, proposals } from "@atlas/db/schema/app";

import { makeContext } from "./test-helpers";

/** Round 1: text + queue_proposal call. Round 2 (or text-only): plain text, no tools. */
function fakeAI(script: "with-tool" | "text-only"): AIProvider {
  let round = 0;
  return {
    async *streamChat(opts) {
      expect(opts.system).toContain("Atlas");
      if (script === "text-only" || round > 0) {
        round++;
        yield { type: "text-delta" as const, text: "Just chatting." };
        yield { type: "done" as const, reason: "stop" as const };
        return;
      }
      round++;
      yield { type: "text-delta" as const, text: "Queueing " };
      yield {
        type: "tool-calls" as const,
        calls: [
          {
            id: "c1",
            name: "queue_proposal",
            args: { actionType: "complete_task", summary: "Call Paul", payload: { due: "friday" } },
          },
        ],
      };
      yield { type: "done" as const, reason: "tool-calls" as const };
    },
  };
}

type StreamEvent =
  | { type: "text"; text: string }
  | { type: "proposal"; id: string; status: string }
  | { type: "error"; message: string }
  | { type: "done" };

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("chat procedures", () => {
  it("streams text, queues a proposal via tool dispatch, persists history + tool call + audit", async () => {
    const captured = mockAudit();
    try {
      const ctx = makeContext({ ai: fakeAI("with-tool") });
      const { id: sessionId } = await call(
        appRouter.chat.createSession,
        { title: "t" },
        { context: ctx },
      );

      const events = await drain(
        await call(
          appRouter.chat.stream,
          { sessionId, content: "queue a task for friday" },
          { context: ctx },
        ),
      );

      const texts = events
        .filter((e): e is Extract<StreamEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.text)
        .join("");
      expect(texts).toBe("Queueing ");
      const proposalEv = events.find(
        (e): e is Extract<StreamEvent, { type: "proposal" }> => e.type === "proposal",
      );
      expect(proposalEv).toBeDefined();
      expect(events.at(-1)?.type).toBe("done");

      const rows = await ctx.db
        .select()
        .from(proposals)
        .where(eq(proposals.id, proposalEv?.id ?? ""));
      expect(rows[0]?.status).toBe("pending");
      expect(rows[0]?.source).toBe("chat");

      const toolRows = await ctx.db
        .select()
        .from(chatToolCalls)
        .where(eq(chatToolCalls.sessionId, sessionId));
      expect(toolRows).toHaveLength(1);
      expect(toolRows[0]?.name).toBe("queue_proposal");

      const history = await call(appRouter.chat.listMessages, { sessionId }, { context: ctx });
      expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);

      expect(captured.toIncludeAuditOf({ action: "atlas.PROPOSAL_CREATED" })).toBe(true);
    } finally {
      captured.restore();
    }
  });

  it("text-only reply: no proposal events, single done", async () => {
    const ctx = makeContext({ ai: fakeAI("text-only") });
    const { id: sessionId } = await call(appRouter.chat.createSession, {}, { context: ctx });
    const events = await drain(
      await call(appRouter.chat.stream, { sessionId, content: "hello" }, { context: ctx }),
    );
    expect(events.at(-1)?.type).toBe("done");
    expect(events.some((e) => e.type === "proposal")).toBe(false);
  });

  it("empty content rejected by input schema", async () => {
    const ctx = makeContext({ ai: fakeAI("text-only") });
    const { id: sessionId } = await call(appRouter.chat.createSession, {}, { context: ctx });
    const err = (await call(
      appRouter.chat.stream,
      { sessionId, content: "" },
      { context: ctx },
    ).catch((e: unknown) => e)) as { code?: string };
    expect(err.code).toBe("BAD_REQUEST");
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test chat.integration`
Expected: FAIL — `chat` not on appRouter.

- [ ] **Step 3: Implement chat router**

Create `packages/api/src/routers/chat.ts`:

```ts
import { asc, eq } from "drizzle-orm";
import { eventIterator } from "@orpc/server";
import { z } from "zod";

import type { AIMessage, AITool } from "../ai";
import type { Database } from "@atlas/db";
import {
  chatMessages,
  chatSessions,
  chatToolCalls,
  proposals,
} from "@atlas/db/schema/app";

import { notifyProposalChange } from "../approvals/bus";
import { atlasAudit } from "../audit";
import { proposalActionValues } from "../audit-types";
import { protectedProcedure } from "../index";

const SYSTEM_PROMPT = [
  "You are Atlas, a personal assistant.",
  "Answer concisely. To perform an action for the user, call the queue_proposal tool.",
  "Never claim an action is done — proposals wait for explicit user approval.",
].join(" ");

const queueProposalTool: AITool = {
  name: "queue_proposal",
  description:
    "Queue an action for the user to approve. actionType is the kind of action; payload holds its fields; summary is a one-line human description.",
  parameters: {
    type: "object",
    properties: {
      actionType: { type: "string", enum: [...proposalActionValues] },
      summary: { type: "string" },
      payload: { type: "object" },
    },
    required: ["actionType", "summary", "payload"],
  },
};

const toolArgsSchema = z.object({
  actionType: z.enum(proposalActionValues),
  summary: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

const streamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("proposal"), id: z.string(), status: z.string() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("done") }),
]);

const MAX_TOOL_ROUNDS = 4; // ponytail: hard round cap; raise if multi-step tasks need more

async function loadHistory(db: Database, sessionId: string): Promise<AIMessage[]> {
  const rows = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(asc(chatMessages.createdAt));
  return rows.map((r) => ({ role: r.role, content: r.content }));
}

export const chatRouter = {
  createSession: protectedProcedure
    .input(z.object({ title: z.string().optional() }))
    .handler(async ({ context, input }) => {
      const id = crypto.randomUUID();
      await context.db.insert(chatSessions).values({ id, title: input.title });
      return { id };
    }),

  listMessages: protectedProcedure
    .input(z.object({ sessionId: z.string() }))
    .handler(async ({ context, input }) => {
      const rows = await context.db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, input.sessionId))
        .orderBy(asc(chatMessages.createdAt));
      return rows.map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        createdAt: r.createdAt,
      }));
    }),

  stream: protectedProcedure
    .input(z.object({ sessionId: z.string(), content: z.string().min(1) }))
    .output(eventIterator(streamEventSchema))
    .handler(async function* ({ context, input }) {
      await context.db.insert(chatMessages).values({
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "user",
        content: input.content,
      });

      const history = [...(await loadHistory(context.db, input.sessionId))];
      let assistantText = "";

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          let toolCalls: { id: string; name: string; args: unknown }[] = [];

          for await (const ev of context.ai.streamChat({
            system: SYSTEM_PROMPT,
            messages: history,
            tools: [queueProposalTool],
          })) {
            if (ev.type === "text-delta") {
              assistantText += ev.text;
              yield { type: "text", text: ev.text };
            } else if (ev.type === "tool-calls") {
              toolCalls = ev.calls;
            }
            // "done" ignored — toolCalls + rounds drive the loop
          }

          if (toolCalls.length === 0) break;

          history.push({ role: "assistant", content: assistantText, toolCalls });

          for (const c of toolCalls) {
            const toolResult = await runQueueProposal(context, input.sessionId, c);
            if (toolResult.ok) {
              yield { type: "proposal", id: toolResult.id, status: toolResult.status };
            } else {
              yield { type: "error", message: toolResult.error };
            }
            history.push({
              role: "tool",
              toolCallId: c.id,
              name: c.name,
              content: JSON.stringify(toolResult.ok ? { id: toolResult.id, status: toolResult.status } : { error: toolResult.error }),
            });
          }
          // subsequent rounds see only the accumulated text from this request
          assistantText = "";
        }

        await context.db.insert(chatMessages).values({
          id: crypto.randomUUID(),
          sessionId: input.sessionId,
          role: "assistant",
          content: (await loadHistory(context.db, input.sessionId)).length > 1 ? "" : "",
        });
      } finally {
        // persistence of assistant text happens below in runout
      }

      yield { type: "done" };
    }),
};
```

⚠️ The empty assistant-message insert above is a placeholder bug found in self-review — fix it in Step 3a.

- [ ] **Step 3a: Fix assistant persistence (required)**

Replace the stream handler's persistence logic: accumulate the FULL assistant transcript across rounds in `assistantText` (do NOT reset it to `""` after tool rounds; only per-round accumulation local variable), persist once before `yield { type: "done" }`:

```ts
      const fullText: string[] = [];
      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          let roundText = "";
          let toolCalls: { id: string; name: string; args: unknown }[] = [];

          for await (const ev of context.ai.streamChat({
            system: SYSTEM_PROMPT,
            messages: history,
            tools: [queueProposalTool],
          })) {
            if (ev.type === "text-delta") {
              roundText += ev.text;
              yield { type: "text", text: ev.text };
            } else if (ev.type === "tool-calls") {
              toolCalls = ev.calls;
            }
          }

          if (roundText) fullText.push(roundText);
          if (toolCalls.length === 0) break;

          history.push({ role: "assistant", content: roundText, toolCalls });
          for (const c of toolCalls) {
            const toolResult = await runQueueProposal(context, input.sessionId, c);
            if (toolResult.ok) {
              yield { type: "proposal", id: toolResult.id, status: toolResult.status };
            } else {
              yield { type: "error", message: toolResult.error };
            }
            history.push({
              role: "tool",
              toolCallId: c.id,
              name: c.name,
              content: JSON.stringify(
                toolResult.ok ? { id: toolResult.id, status: toolResult.status } : { error: toolResult.error },
              ),
            });
          }
        }
      } catch (err) {
        yield { type: "error", message: err instanceof Error ? err.message : String(err) };
        yield { type: "done" };
        return;
      }

      await context.db.insert(chatMessages).values({
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "assistant",
        content: fullText.join(""),
      });
      yield { type: "done" };
```

And the tool executor helper (module scope):

```ts
type ToolOutcome =
  | { ok: true; id: string; status: string }
  | { ok: false; error: string };

async function runQueueProposal(
  ctx: import("../index").Context,
  sessionId: string,
  c: { id: string; name: string; args: unknown },
): Promise<ToolOutcome> {
  if (c.name !== "queue_proposal") return { ok: false, error: `Unknown tool: ${c.name}` };
  const parsed = toolArgsSchema.safeParse(c.args);
  if (!parsed.success) return { ok: false, error: `Invalid queue_proposal args: ${parsed.error.message}` };

  const idempotencyKey = `chat:${sessionId}:${c.id}`;
  const [inserted] = await ctx.db
    .insert(proposals)
    .values({
      id: crypto.randomUUID(),
      actionType: parsed.data.actionType,
      summary: parsed.data.summary,
      payload: parsed.data.payload,
      status: "pending",
      source: "chat",
      idempotencyKey,
    })
    .onConflictDoNothing({ target: proposals.idempotencyKey })
    .returning();
  const row =
    inserted ??
    (await ctx.db.select().from(proposals).where(eq(proposals.idempotencyKey, idempotencyKey)))[0];
  if (!row) return { ok: false, error: "proposal insert returned no row" };

  await ctx.db.insert(chatToolCalls).values({
    id: crypto.randomUUID(),
    sessionId,
    name: c.name,
    args: parsed.data as unknown as Record<string, unknown>,
    result: { proposalId: row.id, status: row.status },
  });

  if (inserted) {
    ctx.log.audit(
      atlasAudit.PROPOSAL_CREATED({
        actor: { type: "agent", id: "chat" },
        target: { id: row.id },
      }),
    );
    notifyProposalChange({ id: row.id, status: row.status });
  }
  return { ok: true, id: row.id, status: row.status };
}
```

Note: `context.index` type — `ctx` param type is `Context` imported from `../index`? Context lives in `../context`; import `type { Context } from "../context"`.

- [ ] **Step 4: Compose chat router into appRouter**

In `packages/api/src/routers/index.ts`, add `import { chatRouter } from "./chat";` and add `chat: chatRouter,` to `appRouter`.

- [ ] **Step 5: Run tests to verify pass + commit**

Run: `bun test chat.integration`
Expected: PASS (3 tests). Tool round-trip: text → proposal → second-round text → done.
Run: `bun run check-types` → PASS.
Run: `git add packages/api apps/server/src/chat.integration.test.ts && git commit -m "feat(api): chat streaming with tool dispatch to approval queue"`

---
### Task 11: Web chat page (minimal streaming UI)

**Files:**
- Create: `apps/web/src/routes/chat/+page.svelte`
- Modify: none (reuses existing `apps/web/src/lib/orpc.ts` client)

**Interfaces:**
- Consumes: `chat.createSession`, `chat.stream` (T10), existing `orpc` client export.
- Produces: `/chat` route — text input, send, streamed transcript, proposal badges, error display. No design polish (designer pass later); plain semantic markup + existing Tailwind classes if present.

- [ ] **Step 1: Write the page**

Create `apps/web/src/routes/chat/+page.svelte`:

```svelte
<script lang="ts">
  import { orpc } from "$lib/orpc";

  type Entry =
    | { role: "user"; text: string }
    | { role: "assistant"; text: string; proposalIds?: string[] }
    | { role: "error"; text: string };

  let transcript = $state<Entry[]>([]);
  let content = $state("");
  let sessionId = $state<string | null>(null);
  let streaming = $state(false);

  async function send() {
    const text = content.trim();
    if (!text || streaming) return;
    content = "";
    streaming = true;
    transcript = [...transcript, { role: "user", text }];

    let assistantText = "";
    const proposalIds: string[] = [];
    try {
      if (!sessionId) {
        sessionId = (await orpc.chat.createSession({})).id;
      }
      const iter = await orpc.chat.stream({ sessionId, content: text });
      for await (const ev of iter) {
        if (ev.type === "text") {
          assistantText += ev.text;
          // replace last assistant entry or append
          const last = transcript.at(-1);
          if (last?.role === "assistant" && last.proposalIds === undefined && assistantText === last.text + ev.text) {
            transcript = [...transcript.slice(0, -1), { role: "assistant", text: assistantText }];
          } else if (last?.role === "assistant" && last.text === "" ) {
            transcript = [...transcript.slice(0, -1), { role: "assistant", text: assistantText }];
          } else {
            transcript = [...transcript, { role: "assistant", text: assistantText }];
          }
        } else if (ev.type === "proposal") {
          proposalIds.push(ev.id);
          transcript = [...transcript, { role: "assistant", text: assistantText, proposalIds: [...proposalIds] }];
        } else if (ev.type === "error") {
          transcript = [...transcript, { role: "error", text: ev.message }];
        } else if (ev.type === "done") {
          if (assistantText) {
            transcript = [...transcript, { role: "assistant", text: assistantText, ...(proposalIds.length ? { proposalIds } : {}) }];
          }
        }
      }
    } catch (err) {
      transcript = [...transcript, { role: "error", text: err instanceof Error ? err.message : String(err) }];
    } finally {
      streaming = false;
    }
  }
</script>

<h1>Chat</h1>

<div class="transcript">
  {#each transcript as entry, i (i)}
    {#if entry.role === "user"}
      <p class="user"><strong>You:</strong> {entry.text}</p>
    {:else if entry.role === "error"}
      <p class="error">Error: {entry.text}</p>
    {:else}
      <p class="assistant">
        <strong>Atlas:</strong> {entry.text}
        {#if "proposalIds" in entry && entry.proposalIds?.length}
          <span class="badge">proposal queued: {entry.proposalIds.join(", ")} — approve in <a href="/approvals">Approvals</a></span>
        {/if}
      </p>
    {/if}
  {/each}
  {#if streaming}
    <p class="streaming">…</p>
  {/if}
</div>

<form
  onsubmit={(e) => {
    e.preventDefault();
    void send();
  }}
>
  <input bind:value={content} placeholder="Ask Atlas…" disabled={streaming} />
  <button type="submit" disabled={streaming || !content.trim()}>Send</button>
</form>
```

Note: transcript accumulation logic in the `text` branch is fiddly — simplify to a cleaner pattern if it fails manual testing: maintain `let currentAssistant = $state("")` separate from `transcript`, render it live during streaming, and push once on `done`/`proposal`. Prefer the simpler pattern if in doubt.

- [ ] **Step 2: Type-check + smoke**

Run: `bun run check-types` → PASS (svelte-check).
Manual: `bun run dev` → `http://localhost:5173/chat` → send "hello" with a configured provider (or unset keys → expect error entry rendered, not a crash).
Run: `git add apps/web/src/routes/chat && git commit -m "feat(web): minimal streaming chat page"`

---

### Task 12: Web approvals page (live queue + actions)

**Files:**
- Create: `apps/web/src/routes/approvals/+page.svelte`
- Modify: none

**Interfaces:**
- Consumes: `approvals.subscribe`, `approvals.approve`, `approvals.reject` (T8/T9), `orpc` client.
- Produces: `/approvals` route — live list of pending/edited proposals with Approve/Reject buttons; auto-updates via subscribe.

- [ ] **Step 1: Write the page**

Create `apps/web/src/routes/approvals/+page.svelte`:

```svelte
<script lang="ts">
  import { onMount } from "svelte";
  import { orpc } from "$lib/orpc";

  type Proposal = Awaited<ReturnType<typeof orpc.approvals.list>>[number];

  let items = $state<Proposal[]>([]);
  let error = $state<string | null>(null);
  let acting = $state<string | null>(null);

  onMount(() => {
    let cancelled = false;
    (async () => {
      try {
        const iter = await orpc.approvals.subscribe();
        for await (const snap of iter) {
          if (cancelled) break;
          items = snap.proposals;
        }
      } catch (err) {
        if (!cancelled) error = err instanceof Error ? err.message : String(err);
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  async function act(id: string, action: "approve" | "reject") {
    acting = id;
    error = null;
    try {
      if (action === "approve") await orpc.approvals.approve({ id });
      else await orpc.approvals.reject({ id });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      acting = null;
    }
  }
</script>

<h1>Approvals</h1>

{#if error}
  <p class="error">{error}</p>
{/if}

{#if items.length === 0}
  <p>Nothing waiting for approval.</p>
{:else}
  <ul>
    {#each items as p (p.id)}
      <li>
        <strong>{p.actionType}</strong> — {p.summary}
        <em>({p.status})</em>
        <button disabled={acting === p.id} onclick={() => act(p.id, "approve")}>Approve</button>
        <button disabled={acting === p.id} onclick={() => act(p.id, "reject")}>Reject</button>
      </li>
    {/each}
  </ul>
{/if}
```

- [ ] **Step 2: Type-check + smoke**

Run: `bun run check-types` → PASS.
Manual: with dev server, open `/approvals` in one tab, trigger a proposal from `/chat` (or via test) in another → row appears without refresh; Approve → row leaves queue (pending/edited filter).
Run: `git add apps/web/src/routes/approvals && git commit -m "feat(web): live approval queue page"`

---

### Task 13: Final verification + epic close-out

**Files:** none created; verification only + docs touch-ups if needed.

- [ ] **Step 1: Full gates**

Run from repo root:
- `bun run test` → all suites green (state 5, adapters 10, provider 8, auth 2, approvals.integration 6, subscribe 1, chat.integration 3 = 35 tests)
- `bun run check-types` → PASS
- `bun run lint` → PASS
- `bun run build` → PASS (web + server + tui build)

- [ ] **Step 2: End-to-end smoke (manual)**

1. `bun run db:start && bun run db:push && bun run dev`
2. Fill `apps/server/.env` AI_* keys (opencode-go or any provider), restart server.
3. `http://localhost:5173/chat` → "Queue a task to call Paul on Friday" → streamed text + proposal badge appears; `/approvals` shows the row live.
4. Approve it → row disappears from queue; `status = approved` in DB (`bun run db:studio`).
5. Audit evidence: `.evlog/logs/` contains `atlas.PROPOSAL_CREATED` + `atlas.PROPOSAL_APPROVED` entries; `.audit/` contains signed hash-chain audit drain output.
6. Auth: call a protected route in a logged-out browser context → 401 + `atlas.AUTH_DENIED` audit entry.

- [ ] **Step 3: Update README env docs**

Append to the repo README (or `apps/server/README` if present): the four AI_* env keys, their meaning, and that server boot requires them (lazy `getAI()` throws on first context creation if unset).

- [ ] **Step 4: Close P0 epic**

Mark sub-issues #2–#6 and epic #1 as completed in Project #13 (Status = Done):

```bash
gh issue close 1 --repo CodexisPhantom/atlas --comment "P0 implemented per docs/superpowers/plans/2026-09-24-p0-foundations.md — all gates green."
# ... repeat for #2–#6 as each area verified
gh project item-edit 13 --owner CodexisPhantom --field-id <Status field> --project-id <project node id> --name "Done"
```

(Exact `gh project field-edit`/item status-update syntax: look up with `gh project field-list 13 --owner CodexisPhantom` during execution; the fix-2 lane already solved sub-issue linking via GraphQL `addSubIssue` if needed.)

- [ ] **Step 5: Commit any doc changes**

`git add README.md && git commit -m "docs: P0 env setup for AI providers"`

---

## Self-Review Notes (writer's checklist — verify before handoff)

- [ ] Every task has real code + real test code (no placeholders/TODOs).
- [ ] Task 10 Step 3 contains a known placeholder bug explicitly marked for Step 3a fix — **the plan intentionally includes the fix cycle**: implement naive → tests catch empty assistant message → fix persists `fullText`. Confirm test expectations in Step 1 match Step 3a behavior (`history.map(role) == ["user","assistant"]` requires the non-empty persist).
- [ ] Dependency order: T1 → T2 → T3 → T4/T5 (parallel) → T6 → T7 → T8 → T9 → T10 → T11/T12 (parallel) → T13.
- [ ] No task edits files another in-flight task edits (T11/T12 are parallel-safe: separate route files).
- [ ] Contracts: Context gains `log`+`ai` in T7 — T8/T10 handlers assume `context.log.audit` exists ✓; bus `notifyProposalChange` in T8, consumed T9/T10 ✓; `pendingRows` helper on approvalsRouter reused by subscribe ✓.
- [ ] Verified APIs (via @librarian): `call(proc, input, { context })` for tests, `eventIterator` SSE output, `mockAudit().toIncludeAuditOf/restore`, `defineAuditCatalog`, `auditOnly/signed`, `onConflictDoNothing`, Better-Auth `getSession({ headers })`.
- [ ] Ponytail comments mark deliberate ceilings: `MAX_TOOL_ROUNDS = 4`, in-memory hash-chain state, env-based provider config (→ ai_providers table later), sync Set bus (→ persistent queue later if multi-process).






