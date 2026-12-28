import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  costTotal: number;
};

function parseChild(stdout: string): {
  usage: Usage;
  iterations: number;
  finalText: string;
  error: string | null;
  retries: number;
  toolNames: string[];
} {
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
    costTotal: 0,
  };
  let iterations = 0;
  let finalText = "";
  let lastError: string | null = null;
  let retries = 0;
  const toolNames: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "auto_retry_start") {
      retries += 1;
    } else if (event.type === "tool_execution_end") {
      toolNames.push(String(event.toolName ?? ""));
    } else if (event.type === "message_end") {
      const message = event.message as Record<string, unknown> | undefined;
      if (message?.role === "assistant") {
        iterations += 1;
        const rawUsage = message.usage as Record<string, unknown> | undefined;
        if (rawUsage) {
          const num = (key: string) => (typeof rawUsage[key] === "number" ? (rawUsage[key] as number) : 0);
          const cost = rawUsage.cost as Record<string, unknown> | undefined;
          usage.input += num("input");
          usage.output += num("output");
          usage.cacheRead += num("cacheRead");
          usage.cacheWrite += num("cacheWrite");
          usage.reasoning += num("reasoning");
          usage.totalTokens += num("totalTokens");
          usage.costTotal += typeof cost?.total === "number" ? cost.total : 0;
        }
        const content = message.content;
        if (Array.isArray(content)) {
          const text = content
            .filter(
              (block): block is { type: string; text: string } =>
                !!block &&
                typeof block === "object" &&
                (block as { type?: unknown }).type === "text" &&
                typeof (block as { text?: unknown }).text === "string",
            )
            .map((block) => block.text)
            .join("");
          if (text) finalText = text;
        }
        lastError = message.stopReason === "error" ? String(message.errorMessage ?? "assistant error") : null;
      }
    }
  }
  return { usage, iterations, finalText, error: lastError, retries, toolNames };
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "PI_CODING_AGENT",
    "PI_SESSION_FILE",
    "PI_SESSION_ID",
    "PI_MODEL",
    "PI_PROVIDER",
    "PI_REASONING_LEVEL",
    "T3_MCP_BEARER_TOKEN",
    "T3_PI_MCP_EXTENSION_PATH",
    "T3_PI_RUNTIME_MODE",
  ]) {
    delete env[key];
  }
  return env;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "delegate_task",
    label: "Delegate task",
    description:
      "Delegate an independent slice of work to a subagent that runs in the same working directory with read, edit and write tools. Give the subagent a complete self-contained brief. Returns the subagent's final reply.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Complete brief for the subagent, including files to read and files to change",
        },
      },
      required: ["task"],
    },
    async execute(toolCallId, params) {
      const task = String((params as { task?: unknown }).task ?? "");
      const piBin = process.env.DELEGATE_PI_BIN ?? "pi";
      const logDir = process.env.DELEGATE_LOG_DIR;
      if (!logDir) throw new Error("DELEGATE_LOG_DIR is required");
      mkdirSync(logDir, { recursive: true });
      const args = [
        "--mode",
        "json",
        "--provider",
        "opencode-go",
        "--model",
        "deepseek-v4.1-flash",
        "--thinking",
        "low",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--print",
        "--tools",
        "read,edit,write",
        task,
      ];
      const started = performance.now();
      const result = spawnSync(piBin, args, {
        cwd: process.cwd(),
        env: cleanEnv(),
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 50 * 1024 * 1024,
      });
      const wallMs = Math.round(performance.now() - started);
      const parsed = parseChild(result.stdout?.toString() ?? "");
      const record = {
        toolCallId,
        task,
        wallMs,
        exitCode: result.status,
        signal: result.signal,
        error: parsed.error ?? (result.error ? result.error.message : null),
        usage: parsed.usage,
        iterations: parsed.iterations,
        retries: parsed.retries,
        toolNames: parsed.toolNames,
        finalText: parsed.finalText,
        stderr: (result.stderr?.toString() ?? "").slice(0, 2000),
      };
      const safeId = toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_");
      writeFileSync(join(logDir, `${safeId}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
      const content = parsed.finalText || "(subagent returned no text)";
      return {
        content: [{ type: "text", text: content }],
        details: { exitCode: result.status, wallMs },
        isError: result.status !== 0,
      };
    },
  });
}
