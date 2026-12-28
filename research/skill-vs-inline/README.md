# Skill versus inline instruction

Issue #45. Question: when is a skill worth loading, versus just saying it in the prompt?

## Conditions

- Date: 2026-12-28 UTC.
- Model: `opencode-go/deepseek-v4.1-flash`, thinking `low`.
- Runner: pi 1.12.0 on Bun 1.4.5. Each run is an isolated session with `--no-session`, no context files and tools limited to `read`, `write` and `edit`.
- Instructions: `skills/module-rules/SKILL.md` for the frequent task and `skills/data-migration/SKILL.md` for the rare task. Inline arms put the full skill body in the system prompt and load no skill. Skill arms put only the base system prompt and pass `--skill <dir>`, so pi lists the skill name and description and the model must read the file on demand.
- Scenarios: `frequent` runs a TypeScript module task that needs the module rules three times, `rare-used` runs a JSON migration task that needs the migration rules three times, and `rare-unused` runs an unrelated notes task three times while the migration rules are installed.
- Scoring: deterministic behavioral checks in `run.ts`. The script assigned every rubric score, not a model. Success requires working behavior and the required error contract for code tasks, or the required facts for the summary task. Rubric 5 means all behavior, docs and style checks pass, 4 means one minor miss, 3 means partial behavior, 2 means a file exists but fails, 1 means missing output.
- Runs: 18, with 3 task variants per scenario and arm, and no retries.

## Results

| Scenario and arm | Mean tokens | Mean input | Mean cache read | Mean output | Mean iterations | Mean wall time | Success rate | Mean rubric |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Frequent, inline | 7173 | 2858 | 2432 | 1883 | 2.33 | 15746 ms | 100% | 5.00 |
| Frequent, skill | 10045 | 3362 | 5248 | 1434 | 4.00 | 12517 ms | 100% | 5.00 |
| Rare used, inline | 9334 | 3116 | 4949 | 1269 | 4.33 | 10258 ms | 100% | 5.00 |
| Rare used, skill | 8426 | 2597 | 4608 | 1221 | 3.67 | 16548 ms | 100% | 5.00 |
| Rare unused, inline | 4331 | 1817 | 2304 | 210 | 3.00 | 4633 ms | 100% | 5.00 |
| Rare unused, skill | 4104 | 839 | 3029 | 235 | 3.00 | 11261 ms | 100% | 5.00 |

Mean tokens is the sum of provider `totalTokens`, which equals input + cacheRead + cacheWrite + output. Prompt caching was active at the provider and cache hits varied between runs. All 3 skill runs in each used scenario read `SKILL.md`; none of the 3 rare-unused skill runs did. Raw per-run usage and tool calls are in `raw/`.

## Finding

All 18 runs succeeded with rubric 5, so quality did not separate the approaches at this sample size. When the instructions were needed, skill runs spent an extra tool turn to read `SKILL.md` and showed no consistent token win. Frequent tasks averaged 10045 tokens with a skill against 7173 inline, while rare-used tasks averaged 8426 with a skill against 9334 inline. On the rare-unused task the inline prompt carried the full migration rules in every request and used more uncached input tokens, 1817 against 839, yet total tokens differed by only 5 percent because the instruction was short and prompt caching absorbed part of the repeated text. Three runs per cell is a small sample, and the extra read turn is the clearest stable cost of a skill when the task needs it.

## Reproduce

```bash
bun research/skill-vs-inline/run.ts
```

The script requires an authenticated pi provider `opencode-go` with `deepseek-v4.1-flash` and stores no key.

## Files

- `skills/module-rules/SKILL.md` and `skills/data-migration/SKILL.md`: skill texts.
- `run.ts`: builds fixtures, runs the 18 sessions and writes `raw/` and `results.json`.
- `raw/`: one JSON record per run with tool calls.
- `results.json`: conditions, all runs and summaries.
