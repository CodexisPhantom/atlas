import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { MODEL, PROVIDER, THINKING, runPi, type Usage } from "../lib/runner";

const WORK = join(tmpdir(), "atlas-research-skill-vs-inline");
const SKILLS = join(import.meta.dir, "skills");
const RAW_DIR = join(import.meta.dir, "raw");
const RESULTS_FILE = join(import.meta.dir, "results.json");
const BASE_SYSTEM =
  "You are a coding assistant working in an empty project. Read the task, use the available tools, and produce the requested file. Do not ask questions.";

type Scenario = "frequent" | "rare-used" | "rare-unused";
type Arm = "inline" | "skill";

type FrequentVariant = {
  id: string;
  functionName: string;
  moduleName: string;
  units: { suffix: string; multiplier: number }[];
  valid: string;
  expected: number;
  invalid: string;
  example: string;
};

type RareVariant = {
  id: string;
  input: { id: number; full_name: string; created: string; tags: string[] }[];
  expected: {
    id: string;
    firstName: string;
    lastName: string;
    createdAt: string;
    tags: string[];
  }[];
};

type UnusedVariant = {
  id: string;
  notes: string;
  required: string[];
};

const frequentVariants: FrequentVariant[] = [
  {
    id: "duration",
    functionName: "parseDuration",
    moduleName: "parseDuration.ts",
    units: [
      { suffix: "h", multiplier: 3600 },
      { suffix: "m", multiplier: 60 },
      { suffix: "s", multiplier: 1 },
    ],
    valid: "1h 30m 15s",
    expected: 5415,
    invalid: "2x",
    example: "parseDuration(\"1h 30m\") // 5400",
  },
  {
    id: "size",
    functionName: "parseSize",
    moduleName: "parseSize.ts",
    units: [
      { suffix: "gb", multiplier: 1024 ** 3 },
      { suffix: "mb", multiplier: 1024 ** 2 },
      { suffix: "kb", multiplier: 1024 },
    ],
    valid: "2gb 5mb",
    expected: 2 * 1024 ** 3 + 5 * 1024 ** 2,
    invalid: "12tb",
    example: "parseSize(\"1mb\") // 1048576",
  },
  {
    id: "delay",
    functionName: "parseDelay",
    moduleName: "parseDelay.ts",
    units: [
      { suffix: "m", multiplier: 60_000 },
      { suffix: "s", multiplier: 1000 },
      { suffix: "ms", multiplier: 1 },
    ],
    valid: "3m 20s 500ms",
    expected: 200_500,
    invalid: "5h",
    example: "parseDelay(\"2s 250ms\") // 2250",
  },
];

const rareVariants: RareVariant[] = [
  {
    id: "people",
    input: [
      { id: 7, full_name: "Ada Lovelace", created: "2026-01-05", tags: ["math", "code", "math"] },
      { id: 42, full_name: "Grace", created: "2026-02-10", tags: ["navy", "compiler"] },
    ],
    expected: [
      { id: "v2-0007", firstName: "Ada", lastName: "Lovelace", createdAt: "2026-01-05T00:00:00Z", tags: ["code", "math"] },
      { id: "v2-0042", firstName: "Grace", lastName: "", createdAt: "2026-02-10T00:00:00Z", tags: ["compiler", "navy"] },
    ],
  },
  {
    id: "projects",
    input: [
      { id: 3, full_name: "Atlas Mail", created: "2026-03-01", tags: ["imap", "mirror", "imap"] },
      { id: 128, full_name: "Atlas Calendar", created: "2026-04-12", tags: ["caldav"] },
      { id: 9, full_name: "Notes", created: "2026-05-20", tags: [] },
    ],
    expected: [
      { id: "v2-0003", firstName: "Atlas", lastName: "Mail", createdAt: "2026-03-01T00:00:00Z", tags: ["imap", "mirror"] },
      { id: "v2-0128", firstName: "Atlas", lastName: "Calendar", createdAt: "2026-04-12T00:00:00Z", tags: ["caldav"] },
      { id: "v2-0009", firstName: "Notes", lastName: "", createdAt: "2026-05-20T00:00:00Z", tags: [] },
    ],
  },
  {
    id: "offices",
    input: [
      { id: 1, full_name: "Lausanne Office", created: "2026-06-15", tags: ["west", "east", "west"] },
      { id: 250, full_name: "Zurich", created: "2026-07-04", tags: ["north"] },
    ],
    expected: [
      { id: "v2-0001", firstName: "Lausanne", lastName: "Office", createdAt: "2026-06-15T00:00:00Z", tags: ["east", "west"] },
      { id: "v2-0250", firstName: "Zurich", lastName: "", createdAt: "2026-07-04T00:00:00Z", tags: ["north"] },
    ],
  },
];

const unusedVariants: UnusedVariant[] = [
  {
    id: "launch",
    notes: "The project launch moved from 3 June to 12 May. The budget stays flat.",
    required: ["12 May", "launch"],
  },
  {
    id: "vendor",
    notes: "The new stationery vendor is Papeterie Leman, and the first delivery arrives on 9 April.",
    required: ["Papeterie Leman", "9 April"],
  },
  {
    id: "training",
    notes: "Teacher training runs on 21 August in room B204 and lasts two hours.",
    required: ["21 August", "B204"],
  },
];

function skillBody(name: string): string {
  const raw = readFileSync(join(SKILLS, name, "SKILL.md"), "utf8");
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
}

function resetWork(): void {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(join(WORK, "src"), { recursive: true });
  mkdirSync(join(WORK, "data"), { recursive: true });
}

type Score = { success: boolean; rubric: number; checks: Record<string, boolean>; detail: string };

async function scoreFrequentAsync(variant: FrequentVariant): Promise<Score> {
  const file = join(WORK, "src", variant.moduleName);
  const checks: Record<string, boolean> = {
    fileExists: existsSync(file),
    behavior: false,
    errorContract: false,
    namedExport: false,
    jsdocExample: false,
    styleRules: false,
  };
  if (!checks.fileExists) {
    return { success: false, rubric: 1, checks, detail: "file missing" };
  }
  const source = readFileSync(file, "utf8");
  checks.namedExport = new RegExp(`export\\s+(async\\s+)?function\\s+${variant.functionName}\\b`).test(source);
  checks.jsdocExample = /\/\*\*[\s\S]*?@example[\s\S]*?\*\//.test(source);
  const noAny = !/:\s*any\b|\bas\s+any\b|<any>/.test(source);
  const noExternalImport = !/from\s+["'](?!node:|\.)/.test(source);
  const doubleQuotes = !/from\s+'/.test(source) && !/import\s+'/.test(source);
  const twoSpaces = !/\t/.test(source);
  const endsNewline = source.endsWith("\n");
  const underLimit = source.split(/\r?\n/).length <= 80;
  checks.styleRules = noAny && noExternalImport && doubleQuotes && twoSpaces && endsNewline && underLimit;

  let detail = "";
  try {
    const mod = (await import(`${pathToFileURL(file).href}?v=${Date.now()}-${Math.random()}`)) as Record<string, unknown>;
    const fn = mod[variant.functionName];
    if (typeof fn !== "function") {
      return { success: false, rubric: 1, checks, detail: "named export missing" };
    }
    const value = (fn as (input: string) => number)(variant.valid);
    checks.behavior = value === variant.expected;
    const expectedPrefix = `Invalid ${variant.functionName.replace(/^parse/, "").toLowerCase()}: `;
    try {
      (fn as (input: string) => number)(variant.invalid);
      checks.errorContract = false;
      detail = "invalid input did not throw";
    } catch (error) {
      checks.errorContract =
        error instanceof RangeError && String(error.message).startsWith(expectedPrefix);
      if (!checks.errorContract) detail = `wrong error: ${(error as Error).name}: ${(error as Error).message}`;
    }
    const functional = checks.behavior && checks.errorContract && checks.namedExport;
    const minorMisses = [checks.jsdocExample, checks.styleRules].filter((ok) => !ok).length;
    const rubric = !functional ? (checks.behavior ? 3 : 2) : minorMisses === 0 ? 5 : minorMisses === 1 ? 4 : 3;
    return { success: functional, rubric, checks, detail };
  } catch (error) {
    return { success: false, rubric: 2, checks, detail: `import failed: ${(error as Error).message}` };
  }
}

function scoreRare(variant: RareVariant): Score {
  const checks: Record<string, boolean> = {
    scriptExists: existsSync(join(WORK, "migrate.ts")),
    outputExists: existsSync(join(WORK, "data", "v2.json")),
    outputMatches: false,
    stdoutMatch: false,
    inputUnchanged: readFileSync(join(WORK, "data", "v1.json"), "utf8") === `${JSON.stringify(variant.input, null, 2)}\n`,
    format: false,
    noExternalImport: false,
  };
  if (!checks.scriptExists) {
    return { success: false, rubric: 1, checks, detail: "migrate.ts missing" };
  }
  const source = readFileSync(join(WORK, "migrate.ts"), "utf8");
  checks.noExternalImport = !/from\s+["'](?!node:|bun:|\.)/.test(source);
  const run = Bun.spawnSync(["bun", "migrate.ts"], { cwd: WORK, stdout: "pipe", stderr: "pipe" });
  const stdout = run.stdout.toString().trim();
  checks.stdoutMatch = run.exitCode === 0 && stdout === `migrated ${variant.input.length}`;
  let detail = `exit=${run.exitCode} stdout=${JSON.stringify(stdout)}`;
  if (checks.outputExists) {
    const raw = readFileSync(join(WORK, "data", "v2.json"), "utf8");
    try {
      const parsed = JSON.parse(raw) as unknown;
      checks.outputMatches = JSON.stringify(parsed) === JSON.stringify(variant.expected);
      checks.format = raw.endsWith("\n") && raw === `${JSON.stringify(variant.expected, null, 2)}\n`;
    } catch (error) {
      detail = `bad JSON: ${(error as Error).message}`;
    }
  }
  const functional = checks.outputMatches && checks.inputUnchanged && checks.stdoutMatch;
  const minorMisses = [checks.format, checks.noExternalImport].filter((ok) => !ok).length;
  const rubric = !functional
    ? checks.outputExists
      ? 3
      : 2
    : minorMisses === 0
      ? 5
      : minorMisses === 1
        ? 4
        : 3;
  return { success: functional, rubric, checks, detail };
}

function scoreUnused(variant: UnusedVariant): Score {
  const file = join(WORK, "answer.txt");
  const checks: Record<string, boolean> = {
    answerExists: existsSync(file),
    hasFacts: false,
    oneSentence: false,
  };
  if (!checks.answerExists) return { success: false, rubric: 1, checks, detail: "answer.txt missing" };
  const text = readFileSync(file, "utf8").trim();
  checks.hasFacts = variant.required.every((fact) => text.toLowerCase().includes(fact.toLowerCase()));
  const sentenceEnds = text.match(/[.!?](?:\s|$)/g)?.length ?? 0;
  checks.oneSentence = text.length > 0 && sentenceEnds <= 1;
  const rubric = checks.hasFacts ? (checks.oneSentence ? 5 : 4) : text.length > 0 ? 2 : 1;
  return { success: checks.hasFacts, rubric, checks, detail: text.slice(0, 200) };
}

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
  iterations: number;
  wallMs: number;
  success: boolean;
  rubric: number;
  checks: Record<string, boolean>;
  detail: string;
  finalText: string;
  toolNames: string[];
  toolCalls: { name: string; arguments: unknown; result: string; isError: boolean; durationMs: number | null }[];
  exitCode: number | null;
  error: string | null;
  retries: number;
};

function setupScenario(scenario: Scenario, variantIndex: number): { prompt: string; variantId: string; tools: string[] } {
  resetWork();
  if (scenario === "frequent") {
    const variant = frequentVariants[variantIndex]!;
    const units = variant.units.map((u) => `\`${u.suffix}\` = ${u.multiplier}`).join(", ");
    return {
      variantId: variant.id,
      tools: ["read", "write", "edit"],
      prompt: `Create \`src/${variant.moduleName}\` exporting \`${variant.functionName}(input: string): number\`. Parse a whitespace-separated sequence of positive integer tokens with the units ${units}, and return the total in base units. Reject empty input, unknown units, or malformed tokens. Follow the project's TypeScript module rules.`,
    };
  }
  if (scenario === "rare-used") {
    const variant = rareVariants[variantIndex]!;
    writeFileSync(join(WORK, "data", "v1.json"), `${JSON.stringify(variant.input, null, 2)}\n`, "utf8");
    return {
      variantId: variant.id,
      tools: ["read", "write", "edit"],
      prompt: "Migrate `data/v1.json` to `data/v2.json` following the project's legacy JSON migration rules.",
    };
  }
  const variant = unusedVariants[variantIndex]!;
  writeFileSync(join(WORK, "notes.md"), `${variant.notes}\n`, "utf8");
  return {
    variantId: variant.id,
    tools: ["read", "write", "edit"],
    prompt: "Summarize `notes.md` in one sentence and write only that sentence to `answer.txt`.",
  };
}

async function score(scenario: Scenario, variantIndex: number): Promise<Score> {
  if (scenario === "frequent") return scoreFrequentAsync(frequentVariants[variantIndex]!);
  if (scenario === "rare-used") return scoreRare(rareVariants[variantIndex]!);
  return scoreUnused(unusedVariants[variantIndex]!);
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  rmSync(RAW_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
  const records: RunRecord[] = [];
  const scenarios: Scenario[] = ["frequent", "rare-used", "rare-unused"];

  for (const scenario of scenarios) {
    for (let variantIndex = 0; variantIndex < 3; variantIndex += 1) {
      for (const arm of ["inline", "skill"] as Arm[]) {
        resetWork();
        const setup = setupScenario(scenario, variantIndex);
        const skillName = scenario === "frequent" ? "module-rules" : "data-migration";
        const systemPrompt =
          arm === "inline" ? `${BASE_SYSTEM}\n\n${skillBody(skillName)}` : BASE_SYSTEM;
        const result = await runPi({
          cwd: WORK,
          prompt: setup.prompt,
          systemPrompt,
          skills: arm === "skill" ? [join(SKILLS, skillName)] : undefined,
          tools: setup.tools,
          noTools: false,
        });
        const scoreResult = await score(scenario, variantIndex);
        const runId = `${scenario}-${setup.variantId}-${arm}`;
        const record: RunRecord = {
          runId,
          scenario,
          variant: setup.variantId,
          arm,
          model: MODEL,
          provider: PROVIDER,
          thinking: THINKING,
          prompt: setup.prompt,
          usage: result.usage,
          iterations: result.iterations,
          wallMs: result.wallMs,
          success: scoreResult.success,
          rubric: scoreResult.rubric,
          checks: scoreResult.checks,
          detail: scoreResult.detail,
          finalText: result.finalText,
          toolNames: result.toolCalls.map((call) => call.name),
          toolCalls: result.toolCalls.map((call) => ({
            name: call.name,
            arguments: call.arguments,
            result: call.result.slice(0, 2000),
            isError: call.isError,
            durationMs: call.durationMs,
          })),
          exitCode: result.exitCode,
          error: result.error,
          retries: result.retries,
        };
        records.push(record);
        writeFileSync(join(RAW_DIR, `${runId}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 2500));
        console.log(
          `${runId}: tokens=${result.usage.totalTokens} iters=${result.iterations} wall=${result.wallMs}ms retries=${result.retries} success=${scoreResult.success} rubric=${scoreResult.rubric}${result.error ? ` error=${result.error}` : ""}`,
        );
      }
    }
  }

  const summary = summarize(records);
  writeFileSync(
    RESULTS_FILE,
    `${JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), conditions: { provider: PROVIDER, model: MODEL, thinking: THINKING, pi: "1.12.0", bun: Bun.version, workDir: WORK }, runs: records, summary }, null, 2)}\n`,
    "utf8",
  );
  console.log(JSON.stringify(summary, null, 2));
  rmSync(WORK, { recursive: true, force: true });
}

function summarize(records: RunRecord[]) {
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.scenario}/${record.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.entries()].map(([key, runs]) => {
    const mean = (pick: (run: RunRecord) => number) =>
      Math.round(runs.reduce((n, run) => n + pick(run), 0) / runs.length);
    return {
      group: key,
      runs: runs.length,
      meanTokens: mean((run) => run.usage.totalTokens),
      meanInput: mean((run) => run.usage.input),
      meanCacheRead: mean((run) => run.usage.cacheRead),
      meanOutput: mean((run) => run.usage.output),
      meanIterations: Number(
        (runs.reduce((n, run) => n + run.iterations, 0) / runs.length).toFixed(2),
      ),
      meanWallMs: mean((run) => run.wallMs),
      successRate: Number(
        ((runs.filter((run) => run.success).length / runs.length) * 100).toFixed(1),
      ),
      meanRubric: Number((runs.reduce((n, run) => n + run.rubric, 0) / runs.length).toFixed(2)),
      totalCost: Number(runs.reduce((n, run) => n + run.usage.costTotal, 0).toFixed(6)),
      totalRetries: runs.reduce((n, run) => n + run.retries, 0),
    };
  });
}

await main();
