import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createProvider } from "../../packages/ai/src/provider";
import { createChatTools } from "../../packages/api/src/chat/tools";
import { runToolLoop } from "../../packages/api/src/chat/loop";
import {
  ATLAS_SYSTEM_PROMPT,
  createSeededDatabase,
  readStateFile,
  scoreTask,
  snapshotProposals,
  tasks,
  type ProposalView,
} from "./common";
import {
  MODEL,
  PI_BIN,
  PROVIDER,
  THINKING,
  alternateArms,
  emptyUsage,
  redactDeep,
  roundUsage,
  runPi,
  type PathReplacement,
  type Usage,
} from "../lib/runner";

console.log = (...args: unknown[]) => console.error(...args);

const ROOT = resolve(import.meta.dir, "../..");
const TEMP = join(tmpdir(), "atlas-research-mcp");
const SANDBOX = join(TEMP, "sandbox");
const RAW_DIR = join(import.meta.dir, "raw");
const RESULTS_FILE = join(import.meta.dir, "results.json");
const REDACTIONS: PathReplacement[] = [
  { path: ROOT, label: "<REPO>" },
  { path: SANDBOX, label: "<WORK>" },
  { path: TEMP, label: "<TEMP>" },
];
const OPENCODE_BASE_URL = "https://opencode.ai/inference/go/openai/v1";

type Arm = "hardcoded" | "plugin" | "mcp";

type RunRecord = {
  runId: string;
  task: string;
  arm: Arm;
  model: string;
  provider: string;
  thinking: string | null;
  prompt: string;
  usage: Usage;
  iterations: number;
  wallMs: number;
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  detail: string;
  finalText: string;
  toolCalls: { name: string; arguments: unknown; result: string; isError: boolean; durationMs: number | null }[];
  state: ProposalView[];
  exitCode: number | null;
  error: string | null;
  retries: number;
};

function resetSandbox(): void {
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(join(SANDBOX, ".pi"), { recursive: true });
}

function truncate(text: string, limit = 2000): string {
  return text.length > limit ? `${text.slice(0, limit)}[truncated]` : text;
}

function providerApiKey(): string {
  const result = Bun.spawnSync(
    [PI_BIN, "auth", "print-api-key", "--provider", PROVIDER, "--model", MODEL],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error("pi auth print-api-key failed");
  return result.stdout.toString().trim();
}

async function runHardcoded(taskId: string): Promise<RunRecord> {
  const task = tasks.find((candidate) => candidate.id === taskId)!;
  const apiKey = providerApiKey();
  const db = await createSeededDatabase(taskId);
  const launchedAt = performance.now();
  const provider = createProvider({
    AI_PROVIDER: "openai",
    AI_MODEL: MODEL,
    AI_API_KEY: apiKey,
    AI_BASE_URL: OPENCODE_BASE_URL,
  });
  const usage = emptyUsage();
  const sniffers: Promise<void>[] = [];
  const originalFetch = globalThis.fetch;
  let iterations = 0;
  const sessionId = `research-hardcoded-${taskId}-${crypto.randomUUID()}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://opencode.ai/") || !response.body) return response;
    const [forward, sniff] = response.body.tee();
    sniffers.push(
      (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        const reader = sniff.getReader();
        let responseUsage: Record<string, unknown> | undefined;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            let chunk: Record<string, unknown>;
            try {
              chunk = JSON.parse(payload) as Record<string, unknown>;
            } catch {
              continue;
            }
            const raw = chunk.usage as Record<string, unknown> | undefined;
            if (raw) responseUsage = raw;
          }
        }
        if (!responseUsage) return;
        const prompt = typeof responseUsage.prompt_tokens === "number" ? responseUsage.prompt_tokens : 0;
        const promptDetails = (responseUsage.prompt_tokens_details ?? {}) as Record<string, unknown>;
        const cached =
          typeof promptDetails.cached_tokens === "number" ? promptDetails.cached_tokens : 0;
        const completion =
          typeof responseUsage.completion_tokens === "number" ? responseUsage.completion_tokens : 0;
        const completionDetails = (responseUsage.completion_tokens_details ?? {}) as Record<
          string,
          unknown
        >;
        const opencode = (responseUsage.opencode ?? {}) as Record<string, unknown>;
        usage.input += Math.max(0, prompt - cached);
        usage.cacheRead += cached;
        usage.output += completion;
        usage.reasoning +=
          typeof completionDetails.reasoning_tokens === "number"
            ? completionDetails.reasoning_tokens
            : 0;
        usage.totalTokens +=
          typeof responseUsage.total_tokens === "number"
            ? responseUsage.total_tokens
            : prompt + completion;
        usage.costTotal +=
          typeof opencode.list_cost === "number"
            ? opencode.list_cost
            : typeof responseUsage.cost === "number"
              ? responseUsage.cost
              : 0;
      })(),
    );
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(forward, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }) as typeof fetch;

  const tools = createChatTools({ db, userId: "u1", sessionId });
  let finalText = "";
  let error: string | null = null;
  const toolCalls: RunRecord["toolCalls"] = [];
  try {
    for await (const event of runToolLoop({
      history: [
        { role: "system", content: ATLAS_SYSTEM_PROMPT },
        { role: "user", content: task.prompt },
      ],
      streamChat: (messages, toolDefinitions) => {
        iterations += 1;
        return provider.streamChat(messages, toolDefinitions, sessionId);
      },
      tools,
      saveAssistant: async () => {},
      maxSteps: 10,
    })) {
      if (event.type === "text") finalText += event.delta;
      else if (event.type === "tool_call") {
        toolCalls.push({
          name: event.call.name,
          arguments: event.call.arguments,
          result: truncate(JSON.stringify(event.result)),
          isError:
            !!event.result &&
            typeof event.result === "object" &&
            "error" in (event.result as Record<string, unknown>),
          durationMs: null,
        });
      } else if (event.type === "error") error = event.message;
    }
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.all(sniffers);
  }
  const wallMs = Math.round(performance.now() - launchedAt);
  const state = await snapshotProposals(db);
  const scored = scoreTask(taskId, state, finalText);
  return {
    runId: `${taskId}-hardcoded`,
    task: taskId,
    arm: "hardcoded",
    model: MODEL,
    provider: PROVIDER,
    thinking: null,
    prompt: task.prompt,
    usage: roundUsage(usage),
    iterations,
    wallMs,
    success: scored.success,
    rubric: scored.rubric,
    checks: scored.checks,
    detail: scored.detail,
    finalText,
    toolCalls,
    state,
    exitCode: error ? 1 : 0,
    error,
    retries: 0,
  };
}

async function runPlugin(taskId: string): Promise<RunRecord> {
  resetSandbox();
  const task = tasks.find((candidate) => candidate.id === taskId)!;
  const stateFile = join(TEMP, `${taskId}-plugin-state.json`);
  rmSync(stateFile, { force: true });
  const result = await runPi({
    cwd: SANDBOX,
    prompt: task.prompt,
    systemPrompt: ATLAS_SYSTEM_PROMPT,
    extensions: [join(import.meta.dir, "plugin-ext.ts")],
    tools: ["create_proposal", "list_proposals", "get_proposal", "edit_proposal"],
    env: { ATLAS_TASK_ID: taskId, ATLAS_STATE_FILE: stateFile },
  });
  const state = readStateFile(stateFile);
  const scored = scoreTask(taskId, state, result.finalText);
  return {
    runId: `${taskId}-plugin`,
    task: taskId,
    arm: "plugin",
    model: MODEL,
    provider: PROVIDER,
    thinking: THINKING,
    prompt: task.prompt,
    usage: result.usage,
    iterations: result.iterations,
    wallMs: result.wallMs,
    success: scored.success,
    rubric: scored.rubric,
    checks: scored.checks,
    detail: scored.detail,
    finalText: result.finalText,
    toolCalls: result.toolCalls.map((call) => ({
      name: call.name,
      arguments: call.arguments,
      result: truncate(call.result),
      isError: call.isError,
      durationMs: call.durationMs,
    })),
    state,
    exitCode: result.exitCode,
    error: result.error,
    retries: result.retries,
  };
}

async function runMcp(taskId: string): Promise<RunRecord> {
  resetSandbox();
  const task = tasks.find((candidate) => candidate.id === taskId)!;
  const stateFile = join(TEMP, `${taskId}-mcp-state.json`);
  rmSync(stateFile, { force: true });
  const config = {
    mcpServers: {
      atlas: {
        command: process.execPath,
        args: [join(import.meta.dir, "mcp-server.ts")],
        env: { ATLAS_TASK_ID: taskId, ATLAS_STATE_FILE: stateFile },
        exposure: "direct",
        description: "Atlas proposal queue tools",
      },
    },
  };
  writeFileSync(join(SANDBOX, ".pi", "mcp.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const result = await runPi({
    cwd: SANDBOX,
    prompt: task.prompt,
    systemPrompt: ATLAS_SYSTEM_PROMPT,
    mcp: true,
    approve: true,
    tools: ["mcp__atlas__*"],
  });
  const state = readStateFile(stateFile);
  const scored = scoreTask(taskId, state, result.finalText);
  return {
    runId: `${taskId}-mcp`,
    task: taskId,
    arm: "mcp",
    model: MODEL,
    provider: PROVIDER,
    thinking: THINKING,
    prompt: task.prompt,
    usage: result.usage,
    iterations: result.iterations,
    wallMs: result.wallMs,
    success: scored.success,
    rubric: scored.rubric,
    checks: scored.checks,
    detail: scored.detail,
    finalText: result.finalText,
    toolCalls: result.toolCalls.map((call) => ({
      name: call.name,
      arguments: call.arguments,
      result: truncate(call.result),
      isError: call.isError,
      durationMs: call.durationMs,
    })),
    state,
    exitCode: result.exitCode,
    error: result.error,
    retries: result.retries,
  };
}

async function checkRawMcpClient(): Promise<{ ok: boolean; tools: string[]; detail: string }> {
  const stateFile = join(TEMP, "raw-client-state.json");
  rmSync(stateFile, { force: true });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "mcp-server.ts")], {
    env: {
      ...process.env,
      ATLAS_TASK_ID: "create-one",
      ATLAS_STATE_FILE: stateFile,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw-check", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "create_proposal",
        arguments: { actionType: "send_email", summary: "Raw client check", payload: { to: "raw@example.com" } },
      },
    },
  ];
  for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
  await child.stdin.end();
  const timeout = setTimeout(() => child.kill(), 15_000);
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  await child.exited;
  clearTimeout(timeout);
  const responses = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { id?: number; result?: unknown });
  const list = responses.find((response) => response.id === 2)?.result as
    | { tools?: { name: string }[] }
    | undefined;
  const call = responses.find((response) => response.id === 3)?.result as
    | { isError?: boolean; content?: { text?: string }[] }
    | undefined;
  const state = readStateFile(stateFile);
  const ok =
    responses.some((response) => response.id === 1) &&
    (list?.tools?.length ?? 0) === 4 &&
    call?.isError === false &&
    state.some((proposal) => proposal.summary === "Raw client check" && proposal.status === "pending");
  return {
    ok,
    tools: list?.tools?.map((tool) => tool.name) ?? [],
    detail: `responses=${responses.length} state=${state.length} stderr=${JSON.stringify(stderr.slice(0, 200))}`,
  };
}

function lineCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    rmSync(RAW_DIR, { recursive: true, force: true });
    mkdirSync(RAW_DIR, { recursive: true });
    mkdirSync(TEMP, { recursive: true });
    const records: RunRecord[] = [];
    for (const [taskIndex, task] of tasks.entries()) {
      for (const arm of alternateArms(["hardcoded", "plugin", "mcp"] as const, taskIndex)) {
        const record: RunRecord =
          arm === "hardcoded"
            ? await runHardcoded(task.id)
            : arm === "plugin"
              ? await runPlugin(task.id)
              : await runMcp(task.id);
        const safeRecord = redactDeep(record, REDACTIONS);
        records.push(safeRecord);
        writeFileSync(
          join(RAW_DIR, `${safeRecord.runId}.json`),
          `${JSON.stringify(safeRecord, null, 2)}\n`,
          "utf8",
        );
        console.error(
          `${safeRecord.runId}: tokens=${safeRecord.usage.totalTokens} iters=${safeRecord.iterations} wall=${safeRecord.wallMs}ms retries=${safeRecord.retries} success=${safeRecord.success} rubric=${safeRecord.rubric}${safeRecord.error ? ` error=${safeRecord.error}` : ""}`,
        );
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 2500));
      }
    }
    const secondClient = await checkRawMcpClient();
    const results = redactDeep(
      {
        startedAt,
        finishedAt: new Date().toISOString(),
        conditions: {
          provider: PROVIDER,
          model: MODEL,
          thinking: THINKING,
          hardcodedThinking: "not sent; ProviderConfig has no thinking option",
          armOrder: "alternates hardcoded, plugin and mcp across tasks; recorded run used fixed order hardcoded then plugin then mcp",
          pi: "1.12.0",
          bun: Bun.version,
          hardcoded: "packages/api runToolLoop + createChatTools with @atlas/ai openai-compatible adapter",
          plugin: "pi extension wrapping createChatTools",
          mcp: "stdio MCP server wrapping createChatTools, pi built-in MCP client with direct exposure",
        },
        setupCost: {
          hardcodedProductToolsFile: "packages/api/src/chat/tools.ts",
          hardcodedProductToolsLines: lineCount(join(ROOT, "packages/api/src/chat/tools.ts")),
          pluginAdapterLines: lineCount(join(import.meta.dir, "plugin-ext.ts")),
          mcpServerLines: lineCount(join(import.meta.dir, "mcp-server.ts")),
          mcpClientConfigLines: 16,
          sharedHelperLines: lineCount(join(import.meta.dir, "common.ts")),
        },
        secondClient,
        runs: records,
        summary: summarize(records),
      },
      REDACTIONS,
    );
    writeFileSync(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`, "utf8");
    console.error(JSON.stringify({ summary: results.summary, setupCost: results.setupCost, secondClient }, null, 2));
  } finally {
    rmSync(SANDBOX, { recursive: true, force: true });
    rmSync(TEMP, { recursive: true, force: true });
  }
}

function summarize(records: RunRecord[]) {
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    groups.set(record.arm, [...(groups.get(record.arm) ?? []), record]);
  }
  return [...groups.entries()].map(([arm, runs]) => ({
    arm,
    runs: runs.length,
    meanTokens: Math.round(runs.reduce((n, run) => n + run.usage.totalTokens, 0) / runs.length),
    meanInput: Math.round(runs.reduce((n, run) => n + run.usage.input, 0) / runs.length),
    meanCacheRead: Math.round(runs.reduce((n, run) => n + run.usage.cacheRead, 0) / runs.length),
    meanIterations: Number(
      (runs.reduce((n, run) => n + run.iterations, 0) / runs.length).toFixed(2),
    ),
    meanWallMs: Math.round(runs.reduce((n, run) => n + run.wallMs, 0) / runs.length),
    successRate: Number(
      ((runs.filter((run) => run.success).length / runs.length) * 100).toFixed(1),
    ),
    meanRubric: Number((runs.reduce((n, run) => n + run.rubric, 0) / runs.length).toFixed(2)),
    totalRetries: runs.reduce((n, run) => n + run.retries, 0),
  }));
}

await main();
