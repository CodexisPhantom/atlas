import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PROVIDER = "opencode-go";
export const MODEL = "deepseek-v4.1-flash";
export const THINKING = "low";
export const PI_BIN = Bun.which("pi") ?? Bun.which("pi.exe") ?? "pi";

export type PathReplacement = { path: string; label: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactText(text: string, replacements: PathReplacement[]): string {
  let result = text;
  const ordered = replacements
    .filter((replacement) => replacement.path.length > 0)
    .sort((a, b) => b.path.length - a.path.length);
  for (const { path, label } of ordered) {
    const variants = new Set([
      path,
      path.replace(/\\/g, "/"),
      path.replace(/\//g, "\\"),
    ]);
    for (const variant of variants) {
      result = result.replace(new RegExp(escapeRegExp(variant), "gi"), label);
    }
  }
  return result;
}

export function redactDeep<T>(value: T, replacements: PathReplacement[]): T {
  if (typeof value === "string") return redactText(value, replacements) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, replacements)) as T;
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactDeep(item, replacements);
    }
    return result as T;
  }
  return value;
}

export function alternateArms<T>(arms: readonly T[], index: number): T[] {
  const order = [...arms];
  return index % 2 === 0 ? order : order.reverse();
}

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  costTotal: number;
};

export type ToolCallRecord = {
  id: string;
  name: string;
  arguments: unknown;
  result: string;
  isError: boolean;
  durationMs: number | null;
};

export type RunResult = {
  exitCode: number | null;
  timedOut: boolean;
  wallMs: number;
  iterations: number;
  usage: Usage;
  toolCalls: ToolCallRecord[];
  finalText: string;
  error: string | null;
  retries: number;
  stderr: string;
};

export type PiOptions = {
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  skills?: string[];
  extensions?: string[];
  tools?: string[];
  noTools?: boolean;
  noBuiltinTools?: boolean;
  mcp?: boolean;
  approve?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  thinking?: string;
  provider?: string;
  model?: string;
};

export const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 0,
  costTotal: 0,
});

export function addUsage(target: Usage, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as Record<string, unknown>;
  const num = (key: string) => (typeof u[key] === "number" ? (u[key] as number) : 0);
  const cost = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : {};
  target.input += num("input");
  target.output += num("output");
  target.cacheRead += num("cacheRead");
  target.cacheWrite += num("cacheWrite");
  target.reasoning += num("reasoning");
  target.totalTokens += num("totalTokens");
  target.costTotal += typeof cost.total === "number" ? cost.total : 0;
}

export function roundUsage(usage: Usage): Usage {
  return {
    ...usage,
    costTotal: Number(usage.costTotal.toFixed(8)),
  };
}

/** Text blocks of a completed assistant message. */
export function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        !!block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("");
}

function toolResultText(result: unknown): string {
  if (!result || typeof result !== "object") return String(result ?? "");
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
          return (block as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return JSON.stringify(result);
}

function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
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
  return { ...env, ...extra };
}

/** Runs one isolated pi CLI session and returns parsed metrics. */
export function runPi(options: PiOptions): Promise<RunResult> {
  const provider = options.provider ?? PROVIDER;
  const model = options.model ?? MODEL;
  const thinking = options.thinking ?? THINKING;
  const tempDir = mkdtempSync(join(tmpdir(), "atlas-pi-prompt-"));
  const args = [
    "--mode",
    "json",
    "--provider",
    provider,
    "--model",
    model,
    "--thinking",
    thinking,
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--print",
  ];
  if (options.mcp) args.push("-e", "builtin:mcp");
  if (options.approve) args.push("--approve");
  if (!options.mcp) args.push("--no-mcp");
  if (options.systemPrompt !== undefined) {
    const systemFile = join(tempDir, "system.txt");
    writeFileSync(systemFile, options.systemPrompt, "utf8");
    args.push("--system-prompt", systemFile);
  }
  for (const skill of options.skills ?? []) args.push("--skill", skill);
  for (const extension of options.extensions ?? []) args.push("--extension", extension);
  if (options.noTools) args.push("--no-tools");
  if (options.noBuiltinTools) args.push("--no-builtin-tools");
  if (options.tools && options.tools.length > 0) args.push("--tools", options.tools.join(","));

  const start = performance.now();
  return new Promise<RunResult>((resolve) => {
    const child = spawn(PI_BIN, args, {
      cwd: options.cwd,
      env: childEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? 180_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      stderr += `\nspawn error: ${error.message}`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const wallMs = Math.round(performance.now() - start);
      rmSync(tempDir, { recursive: true, force: true });
      const parsed = parseEvents(stdout);
      resolve({
        exitCode: code,
        timedOut,
        wallMs,
        iterations: parsed.iterations,
        usage: roundUsage(parsed.usage),
        toolCalls: parsed.toolCalls,
        finalText: parsed.finalText,
        error: parsed.error ?? (timedOut ? "timed out" : null),
        retries: parsed.retries,
        stderr: stderr.trim(),
      });
    });

    child.stdin.end(options.prompt, "utf8");
  });
}

type ParsedEvents = {
  iterations: number;
  usage: Usage;
  toolCalls: ToolCallRecord[];
  finalText: string;
  error: string | null;
  retries: number;
};

export function parseEvents(stdout: string): ParsedEvents {
  const usage = emptyUsage();
  let iterations = 0;
  let finalText = "";
  let lastError: string | null = null;
  const extensionErrors: string[] = [];
  let retries = 0;
  const toolStarts = new Map<string, { name: string; arguments: unknown }>();
  const toolCalls: ToolCallRecord[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event.type;
    if (type === "extension_error") {
      extensionErrors.push(String(event.error ?? "extension error"));
      continue;
    }
    if (type === "auto_retry_start") {
      retries += 1;
      continue;
    }
    if (type === "tool_execution_start") {
      const id = String(event.toolCallId ?? "");
      toolStarts.set(id, {
        name: String(event.toolName ?? ""),
        arguments: event.args ?? {},
      });
      continue;
    }
    if (type === "tool_execution_end") {
      const id = String(event.toolCallId ?? "");
      const start = toolStarts.get(id);
      toolCalls.push({
        id,
        name: String(event.toolName ?? start?.name ?? ""),
        arguments: start?.arguments ?? {},
        result: toolResultText(event.result),
        isError: event.isError === true,
        durationMs: typeof event.durationMs === "number" ? event.durationMs : null,
      });
      continue;
    }
    if (type === "message_end") {
      const message = event.message as Record<string, unknown> | undefined;
      if (!message) continue;
      if (message.role === "assistant") {
        iterations += 1;
        addUsage(usage, message.usage);
        const text = messageText(message);
        if (text) finalText = text;
        if (message.stopReason === "error") {
          lastError = String(message.errorMessage ?? "assistant error");
        } else {
          lastError = null;
        }
      }
      continue;
    }
  }
  return {
    iterations,
    usage,
    toolCalls,
    finalText,
    error: lastError ?? (extensionErrors.length ? extensionErrors.join("; ") : null),
    retries,
  };
}

export function readStderrSummary(stderr: string): string {
  return stderr.length > 4000 ? `${stderr.slice(0, 4000)}\n[truncated]` : stderr;
}
