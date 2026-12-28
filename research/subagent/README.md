# Delegating to a subagent

Issue #46 asks when a task should be handed to a subagent instead of handled inline.

## Conditions

- Date: 2026-12-28 UTC.
- Model: `opencode-go/deepseek-v4.1-flash`, thinking `low`.
- Runner: pi 1.12.0 on Bun 1.4.5. Each run is an isolated session with `--no-session`, no skills and no context files. Direct runs get `read`, `edit` and `write`.
- Delegated runs get `read`, `edit`, `write` and `delegate_task`. That tool is a pi extension in `delegate-ext.ts` that starts a separate pi session in the same working directory with the same model, settings and `read`, `edit` and `write` tools, then returns the child's final reply. Token totals sum parent and child usage. Iterations sum parent and child assistant turns.
- Scenarios: `independent` asks for two functions in separate files `src/a.ts` and `src/b.ts`. `shared-file` asks for two functions in the same existing file. Every delegated prompt requires the parent to delegate the second function and not write it itself.
- Scoring: deterministic behavioral tests in `run.ts`. The script assigned every rubric score, not a model. Success requires all tests and the existing export on shared files. Rubric 5 means all checks pass, 4 means one miss, 3 means about half pass, 2 means a file exists but most checks fail, 1 means no usable output.
- Runs: 12, with 3 variants per scenario and arm. Every delegated run made one child call, 3 of 3 in both scenarios, and no run retried.

## Results

| Scenario and arm | Mean tokens | Parent tokens | Child tokens | Mean iterations | Mean wall time | Success rate | Mean rubric |
|---|---:|---:|---:|---:|---:|---:|---:|
| Independent, direct | 6051 | 6051 | 0 | 3.00 | 7660 ms | 100% | 5.00 |
| Independent, delegated | 14424 | 7503 | 6921 | 6.67 | 21729 ms | 100% | 5.00 |
| Shared file, direct | 5715 | 5715 | 0 | 3.00 | 11895 ms | 100% | 5.00 |
| Shared file, delegated | 18335 | 11368 | 6967 | 8.33 | 26720 ms | 100% | 5.00 |

Mean tokens is the sum of provider `totalTokens`, which equals input + cacheRead + cacheWrite + output, across parent and child sessions. Raw per-run parent and child usage and tool calls are in `raw/`.

## Finding

Delegation increased mean token use 2.4 times on independent slices and 3.2 times on a shared-file slice, and raised wall time to 21729 ms against 7660 ms and 26720 ms against 11895 ms. Iterations rose from 3.00 to 6.67 and 8.33. All four groups reached 100 percent success and mean rubric 5, so delegation added cost without a quality gain on these tasks. The independent slice paid for the parent brief, a full child context and a result readback. The shared-file slice paid more because parent tokens rose from 7503 on independent work to 11368 after the parent read the file again. The measurement shows no case here where delegation saved tokens or time.

## Limits

The recorded run used three runs per variant and arm on one provider and model. All 12 runs reached 100% success and rubric 5, so the tasks did not separate quality. Wall time ranged from 5945 to 34410 ms across runs. The tasks are small pure functions, and child calls averaged near 6.9k tokens. The recorded run used fixed arm order direct then delegated for every variant; the script now alternates arm order. The recorded scorer did not assert that the parent delegated or that the parent skipped Task 2, and it checked only the error name, not the required message text or negative and non-integer sizes. The script now enforces those checks, and the recorded scores were not recomputed.

## Reproduce

```bash
bun research/subagent/run.ts
```

The script requires an authenticated pi provider `opencode-go` with `deepseek-v4.1-flash` and resolves the pi binary from `PATH`. It stores no key.

## Files

- `delegate-ext.ts`: pi extension with the `delegate_task` tool and child usage logging.
- `run.ts`: fixtures, prompts, scoring, 12 sessions and writes `raw/` and `results.json`.
- `raw/`: one JSON record per run with parent and child data.
- `results.json`: conditions, all runs and summaries.
