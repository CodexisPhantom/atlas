# Hardcoded tools versus plugin and MCP

Issue #47 asks what MCP and plugins buy, compared with tools coded into the app.

## Conditions

- Date: 2026-12-28 UTC.
- Model: `opencode-go/deepseek-v4.1-flash`. The plugin and MCP arms ran in pi with thinking `low`. The hardcoded arm called the product path `runToolLoop` and `createChatTools` from `packages/api` with `@atlas/ai` pointed at the same opencode-go endpoint. `ProviderConfig` has no thinking option, so the hardcoded arm sent no thinking parameter; its raw record carries the shared `thinking: low` label because the recorded script copied the shared constant.
- Runner: pi 1.12.0 on Bun 1.4.5 for the plugin and MCP arms. All arms use the same three tasks and the same PGlite database built from the repository migrations.
- Tasks: create one proposal, edit a seeded pending proposal, and create two proposals. Each task has deterministic state and final reply checks in `common.ts`. The script assigned every rubric score, not a model.
- Malformed or missing results: none. All 9 runs completed with no retries.
- Setup cost is nonblank line counts from `results.json`: `packages/api/src/chat/tools.ts` has 129 lines already in the product, `plugin-ext.ts` has 38 lines, `mcp-server.ts` has 127 lines and `.pi/mcp.json` has 16 lines. `common.ts` has 204 lines of shared fixtures, database seeding and scoring for this study, not adapter code.
- Second client check: a raw JSON-RPC stdio client starts `mcp-server.ts`, initializes the session, lists all four tools and calls `create_proposal`. `results.json` records the result.
- Limitation: only one live model provider credential was available, `opencode-go` with DeepSeek V4.1 Flash. No second live model provider was called. The repository provider unit tests passed in the baseline test run, and the MCP server was exercised by two clients, pi and the raw JSON-RPC client. The script now creates its sandbox under the system temp directory and cleans it in a `finally` block; the recorded run used `packages/.research-sandbox-55` and cleaned it at the end.

## Results

| Arm | Mean tokens | Mean input | Mean cache read | Mean iterations | Mean wall time | Success rate | Mean rubric |
|---|---:|---:|---:|---:|---:|---:|---:|
| Hardcoded `packages/api` tools | 3846 | 1575 | 1877 | 3.33 | 9942 ms | 100% | 5.00 |
| pi extension plugin | 3267 | 1466 | 1451 | 2.67 | 14314 ms | 100% | 5.00 |
| MCP server over stdio | 4406 | 1531 | 2475 | 3.33 | 7346 ms | 100% | 5.00 |

Mean tokens is the sum of provider `totalTokens`, which equals input + cacheRead + cacheWrite + output. The plugin and MCP arms ran inside pi, while the hardcoded arm ran through the product chat loop, so host prompt size and caching differ across arms and were not measured. The second client check returned `ok: true` with four tools and one pending proposal created in its state file.

## Finding

All three arms solved all three tasks at rubric 5, and token differences stayed within 35 percent across arms. The data does not show which arm has a smaller host prompt or cache overhead because no host baseline was measured. The larger difference is setup and portability. The hardcoded tools need no adapter code inside the app, but they only exist in the app's own chat loop. The pi extension needed 38 lines of adapter code and works only where pi loads extensions. The MCP server needed 127 lines and a 16-line client config, and the same process answered a raw JSON-RPC client with no changes, so a new MCP-capable client needs configuration rather than adapter code. A new non-MCP host would have to reimplement the tool adapter for hardcoded or plugin tools, while the MCP route stays on one server process.

## Limits

The recorded run used three runs per arm on one live provider and model. All nine runs reached 100% success and rubric 5, so the tasks did not separate quality. Wall time ranged from 4902 to 15241 ms across runs. The hardcoded arm sent no thinking parameter while the plugin and MCP arms used thinking `low`, and the recorded hardcoded wall time included a `pi auth print-api-key` lookup. The recorded run used fixed arm order hardcoded then plugin then mcp for every task; the script now alternates arm order, runs the key lookup before timing, and cleans temp directories in a `finally` block.

## Reproduce

```bash
bun research/mcp-vs-hardcoded/run.ts
```

The script requires an authenticated pi provider `opencode-go` with `deepseek-v4.1-flash`. The hardcoded arm reads the key through `pi auth print-api-key` in memory and never writes or logs it.

## Files

- `common.ts`: task fixtures, seeded PGlite database, state snapshots and scoring.
- `plugin-ext.ts`: pi extension registering the `packages/api` chat tools.
- `mcp-server.ts`: stdio MCP server over the same tools.
- `run.ts`: runs the 9 sessions, setup counts and raw MCP client check, then writes `raw/` and `results.json`.
- `raw/`: one JSON record per run.
- `results.json`: conditions, setup counts, second client check, all runs and summaries.
