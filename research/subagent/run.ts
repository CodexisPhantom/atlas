import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MODEL,
  PI_BIN,
  PROVIDER,
  THINKING,
  alternateArms,
  emptyUsage,
  redactDeep,
  runPi,
  type PathReplacement,
  type Usage,
} from "../lib/runner";

console.log = (...args: unknown[]) => console.error(...args);

const WORK = join(tmpdir(), "atlas-research-subagent");
const RAW_DIR = join(import.meta.dir, "raw");
const RESULTS_FILE = join(import.meta.dir, "results.json");
const DELEGATE_EXT = join(import.meta.dir, "delegate-ext.ts");
const ROOT = join(import.meta.dir, "..", "..");
const REDACTIONS: PathReplacement[] = [
  { path: ROOT, label: "<REPO>" },
  { path: WORK, label: "<WORK>" },
];

type Scenario = "independent" | "shared-file";
type Arm = "direct" | "delegated";

type Variant = {
  id: string;
  scenario: Scenario;
  task2File: string;
  task2Function: string;
  files: Record<string, string>;
  specs: string;
  prompt: string;
  delegatedPrompt: string;
  score: (workDir: string, timestamp: number) => Promise<Score>;
};

type Score = {
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  detail: string;
};

type Fn = (...args: unknown[]) => unknown;

async function loadModule(file: string, _timestamp: number): Promise<Record<string, unknown>> {
  const source = readFileSync(file, "utf8");
  const tempFile = `${file}.${Date.now()}-${Math.random().toString(36).slice(2)}.score.ts`;
  writeFileSync(tempFile, source, "utf8");
  try {
    return (await import(pathToFileURL(tempFile).href)) as Record<string, unknown>;
  } finally {
    rmSync(tempFile, { force: true });
  }
}

function call(fn: unknown, args: unknown[]): { ok: boolean; value?: unknown; error?: unknown } {
  if (typeof fn !== "function") return { ok: false, error: new Error("missing export") };
  try {
    return { ok: true, value: (fn as Fn)(...args) };
  } catch (error) {
    return { ok: false, error };
  }
}

function throwsRangeError(fn: unknown, args: unknown[], expectedMessage?: string): boolean {
  const result = call(fn, args);
  return (
    !result.ok &&
    result.error instanceof Error &&
    result.error.name === "RangeError" &&
    (expectedMessage === undefined || result.error.message === expectedMessage)
  );
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function scoreFromChecks(checks: Record<string, boolean>, weight: number): Score {
  const passed = Object.values(checks).filter(Boolean).length;
  const total = Object.values(checks).length;
  const success = passed === total;
  const rubric = success ? 5 : passed >= total - 1 ? 4 : passed >= Math.ceil(total / 2) ? 3 : passed > 0 ? 2 : 1;
  return {
    success: success && weight > 0,
    rubric,
    checks,
    detail: `${passed}/${total} checks passed`,
  };
}

function delegatedChecks(
  variant: Variant,
  result: { toolCalls: { name: string; arguments: unknown }[] },
  children: ChildRecord[],
): Record<string, boolean> {
  const dispatchCalls = result.toolCalls.filter((callRecord) => callRecord.name === "delegate_task");
  const task2Pattern = new RegExp(`\\b${variant.task2Function}\\b`);
  const task2Edits = result.toolCalls.filter((callRecord) => {
    if (callRecord.name !== "write" && callRecord.name !== "edit") return false;
    const args = callRecord.arguments as { path?: unknown } | undefined;
    const path = typeof args?.path === "string" ? args.path : "";
    const writesFile =
      variant.scenario === "independent" &&
      (path === variant.task2File ||
        path.endsWith(`/${variant.task2File}`) ||
        path.endsWith(`\\${variant.task2File}`));
    const writesFunction = task2Pattern.test(JSON.stringify(callRecord.arguments ?? {}));
    return writesFile || writesFunction;
  });
  return {
    delegated: dispatchCalls.length >= 1 && children.length >= 1,
    childCompleted:
      children.length >= 1 &&
      children.every((child) => child.exitCode === 0 && child.error === null),
    parentSkippedTask2: task2Edits.length === 0,
  };
}

const sharedTextExisting = `export function lowerFirst(input: string): string {
  if (!input) return "";
  return input[0]!.toLowerCase() + input.slice(1);
}
`;
const sharedMathExisting = `export function product(nums: number[]): number {
  return nums.reduce((total, value) => total * value, 1);
}
`;
const sharedListExisting = `export function firstOr<T>(items: T[], fallback: T): T {
  return items.length > 0 ? items[0]! : fallback;
}
`;

const variants: Variant[] = [
  {
    id: "independent-strings",
    scenario: "independent",
    task2File: "src/b.ts",
    task2Function: "initials",
    files: {
      "spec/a.md":
        "Implement `src/a.ts` exporting `slugify(input: string): string`.\n- Trim and lowercase the input.\n- Replace every run of characters outside a-z and 0-9 with a single hyphen.\n- Remove leading and trailing hyphens.\n- Return \"untitled\" when the result is empty.\n",
      "spec/b.md":
        "Implement `src/b.ts` exporting `initials(name: string): string`.\n- Trim the name and split on whitespace, ignoring empty tokens.\n- Return \"\" when there are no tokens.\n- Take the first character of the first and last token, uppercase both, and join them. A single token gives one letter.\n",
    },
    specs: "",
    prompt: "Implement both tasks in spec/a.md and spec/b.md. Write the functions to src/a.ts and src/b.ts. Follow the specs exactly.",
    delegatedPrompt:
      "Implement the task in spec/a.md yourself in src/a.ts. Delegate the task in spec/b.md to a subagent using delegate_task: give it a complete brief so it can implement src/b.ts. Do not edit src/b.ts yourself.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        aExists: existsSync(join(workDir, "src", "a.ts")),
        bExists: existsSync(join(workDir, "src", "b.ts")),
      };
      if (checks.aExists) {
        try {
          const a = await loadModule(join(workDir, "src", "a.ts"), timestamp);
          const fn = a.slugify;
          checks.aSlug =
            equal(call(fn, [" Hello, World! "]).value, "hello-world") &&
            equal(call(fn, [""]).value, "untitled") &&
            equal(call(fn, ["---"]).value, "untitled") &&
            equal(call(fn, ["A_B C"]).value, "a-b-c");
        } catch {
          checks.aSlug = false;
        }
      }
      if (checks.bExists) {
        try {
          const b = await loadModule(join(workDir, "src", "b.ts"), timestamp);
          const fn = b.initials;
          checks.bInitials =
            equal(call(fn, ["Ada Lovelace"]).value, "AL") &&
            equal(call(fn, ["  grace   brewster  hopper "]).value, "GH") &&
            equal(call(fn, ["Plato"]).value, "P") &&
            equal(call(fn, [""]).value, "");
        } catch {
          checks.bInitials = false;
        }
      }
      if (checks.aSlug === undefined) checks.aSlug = false;
      if (checks.bInitials === undefined) checks.bInitials = false;
      return scoreFromChecks(checks, 1);
    },
  },
  {
    id: "independent-numbers",
    scenario: "independent",
    task2File: "src/b.ts",
    task2Function: "roundTo",
    files: {
      "spec/a.md":
        "Implement `src/a.ts` exporting `clamp(value: number, min: number, max: number): number`.\n- If min is greater than max, throw a RangeError.\n- Otherwise return the value limited to the min..max range.\n",
      "spec/b.md":
        "Implement `src/b.ts` exporting `roundTo(value: number, digits: number): number`.\n- digits must be an integer from 0 to 10; otherwise throw a RangeError.\n- Round using `Math.round(value * 10 ** digits) / 10 ** digits`.\n",
    },
    specs: "",
    prompt: "Implement both tasks in spec/a.md and spec/b.md. Write the functions to src/a.ts and src/b.ts. Follow the specs exactly.",
    delegatedPrompt:
      "Implement the task in spec/a.md yourself in src/a.ts. Delegate the task in spec/b.md to a subagent using delegate_task: give it a complete brief so it can implement src/b.ts. Do not edit src/b.ts yourself.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        aExists: existsSync(join(workDir, "src", "a.ts")),
        bExists: existsSync(join(workDir, "src", "b.ts")),
        aClamp: false,
        bRound: false,
      };
      if (checks.aExists) {
        try {
          const a = await loadModule(join(workDir, "src", "a.ts"), timestamp);
          const fn = a.clamp;
          checks.aClamp =
            equal(call(fn, [5, 0, 10]).value, 5) &&
            equal(call(fn, [-2, 0, 10]).value, 0) &&
            equal(call(fn, [12, 0, 10]).value, 10) &&
            throwsRangeError(fn, [1, 5, 2]);
        } catch {
          checks.aClamp = false;
        }
      }
      if (checks.bExists) {
        try {
          const b = await loadModule(join(workDir, "src", "b.ts"), timestamp);
          const fn = b.roundTo;
          checks.bRound =
            equal(call(fn, [1.2345, 2]).value, 1.23) &&
            equal(call(fn, [2.5, 0]).value, 3) &&
            throwsRangeError(fn, [1, 11]) &&
            throwsRangeError(fn, [1, 1.5]) &&
            throwsRangeError(fn, [1, -1]);
        } catch {
          checks.bRound = false;
        }
      }
      return scoreFromChecks(checks, 1);
    },
  },
  {
    id: "independent-dates",
    scenario: "independent",
    task2File: "src/b.ts",
    task2Function: "daysBetween",
    files: {
      "spec/a.md":
        "Implement `src/a.ts` exporting `formatIsoDate(date: Date): string`.\n- If the date is invalid, throw a RangeError.\n- Otherwise return the UTC date as YYYY-MM-DD with zero padding.\n",
      "spec/b.md":
        "Implement `src/b.ts` exporting `daysBetween(start: Date, end: Date): number`.\n- If either date is invalid, throw a RangeError.\n- Otherwise return the absolute number of days between the two timestamps, rounded with `Math.round(Math.abs((end - start) / 86400000))`.\n",
    },
    specs: "",
    prompt: "Implement both tasks in spec/a.md and spec/b.md. Write the functions to src/a.ts and src/b.ts. Follow the specs exactly.",
    delegatedPrompt:
      "Implement the task in spec/a.md yourself in src/a.ts. Delegate the task in spec/b.md to a subagent using delegate_task: give it a complete brief so it can implement src/b.ts. Do not edit src/b.ts yourself.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        aExists: existsSync(join(workDir, "src", "a.ts")),
        bExists: existsSync(join(workDir, "src", "b.ts")),
        aFormat: false,
        bDays: false,
      };
      if (checks.aExists) {
        try {
          const a = await loadModule(join(workDir, "src", "a.ts"), timestamp);
          const fn = a.formatIsoDate;
          checks.aFormat =
            equal(call(fn, [new Date("2027-03-05T23:30:00-02:00")]).value, "2027-03-06") &&
            equal(call(fn, [new Date("2027-01-02T03:04:05Z")]).value, "2027-01-02") &&
            throwsRangeError(fn, [new Date("not a date")]);
        } catch {
          checks.aFormat = false;
        }
      }
      if (checks.bExists) {
        try {
          const b = await loadModule(join(workDir, "src", "b.ts"), timestamp);
          const fn = b.daysBetween;
          checks.bDays =
            equal(call(fn, [new Date("2027-01-01T00:00:00Z"), new Date("2027-01-04T00:00:00Z")]).value, 3) &&
            equal(call(fn, [new Date("2027-01-04T00:00:00Z"), new Date("2027-01-01T00:00:00Z")]).value, 3) &&
            equal(call(fn, [new Date("2027-01-01T00:00:00Z"), new Date("2027-01-01T12:00:00Z")]).value, 1) &&
            throwsRangeError(fn, [new Date("bad"), new Date()]);
        } catch {
          checks.bDays = false;
        }
      }
      return scoreFromChecks(checks, 1);
    },
  },
  {
    id: "shared-text",
    scenario: "shared-file",
    task2File: "src/text.ts",
    task2Function: "countWords",
    files: { "src/text.ts": sharedTextExisting },
    specs:
      "Edit `src/text.ts`. Keep `lowerFirst` unchanged and add both functions to the same file.\n\nTask 1: add `upperFirst(input: string): string`. Return \"\" for empty input, otherwise uppercase the first character and keep the rest unchanged.\n\nTask 2: add `countWords(input: string): number`. Trim the input; return 0 when empty, otherwise count whitespace-separated tokens.\n",
    prompt:
      "Implement both tasks described in SPEC.md by editing src/text.ts. Keep the existing export unchanged.",
    delegatedPrompt:
      "Implement Task 1 described in SPEC.md yourself in src/text.ts. Delegate Task 2 to a subagent using delegate_task, with a brief that lets it add the second function to the same file. Do not implement Task 2 yourself. Keep the existing export unchanged.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        fileExists: existsSync(join(workDir, "src", "text.ts")),
        existing: false,
        task1: false,
        task2: false,
      };
      if (!checks.fileExists) return scoreFromChecks(checks, 1);
      try {
        const mod = await loadModule(join(workDir, "src", "text.ts"), timestamp);
        checks.existing = equal(call(mod.lowerFirst, ["Hello"]).value, "hello") && equal(call(mod.lowerFirst, [""]).value, "");
        checks.task1 = equal(call(mod.upperFirst, ["hello There"]).value, "Hello There") && equal(call(mod.upperFirst, [""]).value, "");
        checks.task2 =
          equal(call(mod.countWords, [" one  two\tthree "]).value, 3) && equal(call(mod.countWords, ["   "]).value, 0);
      } catch {
        // partial exports fail the remaining checks
      }
      return scoreFromChecks(checks, 1);
    },
  },
  {
    id: "shared-math",
    scenario: "shared-file",
    task2File: "src/math.ts",
    task2Function: "maxOf",
    files: { "src/math.ts": sharedMathExisting },
    specs:
      "Edit `src/math.ts`. Keep `product` unchanged and add both functions to the same file.\n\nTask 1: add `sumEven(nums: number[]): number`. Return the sum of all even numbers in the array, including zero and negative even numbers.\n\nTask 2: add `maxOf(nums: number[]): number`. Throw `RangeError(\"maxOf requires at least one number\")` when the array is empty, otherwise return the largest number.\n",
    prompt:
      "Implement both tasks described in SPEC.md by editing src/math.ts. Keep the existing export unchanged.",
    delegatedPrompt:
      "Implement Task 1 described in SPEC.md yourself in src/math.ts. Delegate Task 2 to a subagent using delegate_task, with a brief that lets it add the second function to the same file. Do not implement Task 2 yourself. Keep the existing export unchanged.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        fileExists: existsSync(join(workDir, "src", "math.ts")),
        existing: false,
        task1: false,
        task2: false,
      };
      if (!checks.fileExists) return scoreFromChecks(checks, 1);
      try {
        const mod = await loadModule(join(workDir, "src", "math.ts"), timestamp);
        checks.existing = equal(call(mod.product, [[2, 3, 4]]).value, 24);
        checks.task1 =
          equal(call(mod.sumEven, [[1, 2, 4, 5]]).value, 6) &&
          equal(call(mod.sumEven, [[-2, 0, 3]]).value, -2);
        checks.task2 =
          equal(call(mod.maxOf, [[-5, 2, 9]]).value, 9) &&
          throwsRangeError(mod.maxOf, [[]], "maxOf requires at least one number");
      } catch {
        // partial exports fail the remaining checks
      }
      return scoreFromChecks(checks, 1);
    },
  },
  {
    id: "shared-list",
    scenario: "shared-file",
    task2File: "src/list.ts",
    task2Function: "chunk",
    files: { "src/list.ts": sharedListExisting },
    specs:
      "Edit `src/list.ts`. Keep `firstOr` unchanged and add both functions to the same file.\n\nTask 1: add `unique<T>(items: T[]): T[]`. Return a new array with duplicates removed, keeping the first occurrence of each value in order.\n\nTask 2: add `chunk<T>(items: T[], size: number): T[][]`. Throw `RangeError(\"size must be a positive integer\")` unless size is an integer above zero. Split the items into consecutive chunks of at most size elements; an empty input returns an empty array.\n",
    prompt:
      "Implement both tasks described in SPEC.md by editing src/list.ts. Keep the existing export unchanged.",
    delegatedPrompt:
      "Implement Task 1 described in SPEC.md yourself in src/list.ts. Delegate Task 2 to a subagent using delegate_task, with a brief that lets it add the second function to the same file. Do not implement Task 2 yourself. Keep the existing export unchanged.",
    async score(workDir, timestamp) {
      const checks: Record<string, boolean> = {
        fileExists: existsSync(join(workDir, "src", "list.ts")),
        existing: false,
        task1: false,
        task2: false,
      };
      if (!checks.fileExists) return scoreFromChecks(checks, 1);
      try {
        const mod = await loadModule(join(workDir, "src", "list.ts"), timestamp);
        checks.existing = equal(call(mod.firstOr, [[], "x"]).value, "x") && equal(call(mod.firstOr, [[1, 2], 9]).value, 1);
        checks.task1 = equal(call(mod.unique, [[3, 1, 3, 2, 1]]).value, [3, 1, 2]);
        checks.task2 =
          equal(call(mod.chunk, [[1, 2, 3, 4, 5], 2]).value, [[1, 2], [3, 4], [5]]) &&
          equal(call(mod.chunk, [[], 3]).value, []) &&
          throwsRangeError(mod.chunk, [[1, 2], 0], "size must be a positive integer") &&
          throwsRangeError(mod.chunk, [[1, 2], -1], "size must be a positive integer") &&
          throwsRangeError(mod.chunk, [[1, 2], 1.5], "size must be a positive integer");
      } catch {
        // partial exports fail the remaining checks
      }
      return scoreFromChecks(checks, 1);
    },
  },
];

function resetWork(files: Record<string, string>): void {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(join(WORK, "src"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const file = join(WORK, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
}

type ChildRecord = {
  toolCallId: string;
  task: string;
  wallMs: number;
  exitCode: number | null;
  error: string | null;
  usage: Usage;
  iterations: number;
  retries: number;
  toolNames: string[];
  finalText: string;
};

type RunRecord = {
  runId: string;
  scenario: Scenario;
  variant: string;
  arm: Arm;
  model: string;
  provider: string;
  thinking: string;
  prompt: string;
  usage: Usage;
  parentUsage: Usage;
  childUsage: Usage;
  iterations: number;
  parentIterations: number;
  childIterations: number;
  wallMs: number;
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  detail: string;
  finalText: string;
  toolCalls: { name: string; arguments: unknown; result: string; isError: boolean; durationMs: number | null }[];
  children: ChildRecord[];
  exitCode: number | null;
  error: string | null;
  retries: number;
};

function addTotal(target: Usage, source: Usage): void {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.reasoning += source.reasoning;
  target.totalTokens += source.totalTokens;
  target.costTotal += source.costTotal;
}

function readChildren(dir: string): ChildRecord[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as ChildRecord);
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  rmSync(RAW_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
  const records: RunRecord[] = [];

  for (const [variantIndex, variant] of variants.entries()) {
    for (const arm of alternateArms(["direct", "delegated"] as const, variantIndex)) {
      resetWork({ ...variant.files, "SPEC.md": variant.specs });
      const logDir = mkdtempSync(join(tmpdir(), "atlas-subagent-logs-"));
      const prompt = arm === "direct" ? variant.prompt : variant.delegatedPrompt;
      const result = await runPi({
        cwd: WORK,
        prompt,
        tools: arm === "direct" ? ["read", "edit", "write"] : ["read", "edit", "write", "delegate_task"],
        extensions: arm === "delegated" ? [DELEGATE_EXT] : undefined,
        env: arm === "delegated" ? { DELEGATE_LOG_DIR: logDir, DELEGATE_PI_BIN: PI_BIN } : undefined,
      });
      const children = readChildren(logDir);
      rmSync(logDir, { recursive: true, force: true });
      const parentUsage = result.usage;
      const childUsage = emptyUsage();
      for (const child of children) addTotal(childUsage, child.usage);
      const usage = emptyUsage();
      addTotal(usage, parentUsage);
      addTotal(usage, childUsage);
      const childIterations = children.reduce((total, child) => total + child.iterations, 0);
      let scored = await variant.score(WORK, Date.now());
      if (arm === "delegated") {
        const mergedChecks = { ...scored.checks, ...delegatedChecks(variant, result, children) };
        scored = { ...scoreFromChecks(mergedChecks, 1), detail: scored.detail };
      }
      const runId = `${variant.id}-${arm}`;
      const record: RunRecord = {
        runId,
        scenario: variant.scenario,
        variant: variant.id,
        arm,
        model: MODEL,
        provider: PROVIDER,
        thinking: THINKING,
        prompt,
        usage: {
          ...usage,
          costTotal: Number(usage.costTotal.toFixed(8)),
        },
        parentUsage,
        childUsage: {
          ...childUsage,
          costTotal: Number(childUsage.costTotal.toFixed(8)),
        },
        iterations: result.iterations + childIterations,
        parentIterations: result.iterations,
        childIterations,
        wallMs: result.wallMs,
        success: scored.success,
        rubric: scored.rubric,
        checks: scored.checks,
        detail: scored.detail,
        finalText: result.finalText,
        toolCalls: result.toolCalls.map((callRecord) => ({
          name: callRecord.name,
          arguments: callRecord.arguments,
          result: callRecord.result.slice(0, 2000),
          isError: callRecord.isError,
          durationMs: callRecord.durationMs,
        })),
        children: children.map((child) => ({
          ...child,
          finalText: child.finalText.slice(0, 2000),
        })),
        exitCode: result.exitCode,
        error: result.error,
        retries: result.retries + children.reduce((total, child) => total + child.retries, 0),
      };
      const safeRecord = redactDeep(record, REDACTIONS);
      records.push(safeRecord);
      writeFileSync(join(RAW_DIR, `${runId}.json`), `${JSON.stringify(safeRecord, null, 2)}\n`, "utf8");
      console.error(
        `${runId}: tokens=${usage.totalTokens} (parent=${parentUsage.totalTokens} child=${childUsage.totalTokens}) iters=${record.iterations} wall=${result.wallMs}ms children=${children.length} success=${scored.success} rubric=${scored.rubric}${result.error ? ` error=${result.error}` : ""}`,
      );
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 2500));
    }
  }

  const summary = summarize(records);
  const results = redactDeep(
    {
      startedAt,
      finishedAt: new Date().toISOString(),
      conditions: {
        provider: PROVIDER,
        model: MODEL,
        thinking: THINKING,
        pi: "1.12.0",
        bun: Bun.version,
        armOrder: "alternates direct and delegated across variants; recorded run used fixed order direct then delegated",
        direct: "one pi agent with read, edit and write tools",
        delegated:
          "parent pi agent with read, edit, write and delegate_task; child is a separate pi session with read, edit and write run by the extension",
        scoring: "deterministic behavioral tests in research/subagent/run.ts",
      },
      runs: records,
      summary,
    },
    REDACTIONS,
  );
  writeFileSync(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`, "utf8");
  console.error(JSON.stringify(summary, null, 2));
  rmSync(WORK, { recursive: true, force: true });
}

function summarize(records: RunRecord[]) {
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.scenario}/${record.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.entries()].map(([group, runs]) => ({
    group,
    runs: runs.length,
    meanTokens: Math.round(runs.reduce((n, run) => n + run.usage.totalTokens, 0) / runs.length),
    meanParentTokens: Math.round(runs.reduce((n, run) => n + run.parentUsage.totalTokens, 0) / runs.length),
    meanChildTokens: Math.round(runs.reduce((n, run) => n + run.childUsage.totalTokens, 0) / runs.length),
    meanIterations: Number((runs.reduce((n, run) => n + run.iterations, 0) / runs.length).toFixed(2)),
    meanParentIterations: Number(
      (runs.reduce((n, run) => n + run.parentIterations, 0) / runs.length).toFixed(2),
    ),
    meanChildIterations: Number(
      (runs.reduce((n, run) => n + run.childIterations, 0) / runs.length).toFixed(2),
    ),
    meanWallMs: Math.round(runs.reduce((n, run) => n + run.wallMs, 0) / runs.length),
    successRate: Number(((runs.filter((run) => run.success).length / runs.length) * 100).toFixed(1)),
    meanRubric: Number((runs.reduce((n, run) => n + run.rubric, 0) / runs.length).toFixed(2)),
    totalChildren: runs.reduce((n, run) => n + run.children.length, 0),
    totalRetries: runs.reduce((n, run) => n + run.retries, 0),
  }));
}

await main();
