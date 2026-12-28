# Research measurements

Raw results and scripts for the five Cahier des Charges section 6.1 experiments. Issue #55 records them.

All runs used `opencode-go/deepseek-v4.1-flash` with thinking `low` on 2026-12-28 UTC, through pi 1.12.0 on Bun 1.4.5. Each directory has a README with its conditions, metrics and finding, plus `raw/` per-run records and `results.json` aggregates. The scripts read the model credential from the existing pi auth store and never write keys to disk.

| Issue | Directory | Comparison |
|---|---|---|
| #44 | `token-budget/` | Wide mailbox read against targeted search and range read |
| #45 | `skill-vs-inline/` | Inline system prompt instructions against an on-demand skill |
| #46 | `subagent/` | Direct work against delegation to a subagent |
| #47 | `mcp-vs-hardcoded/` | Tools in `packages/api` against a pi extension and an MCP server |
| #48 | `context-volume/` | Whole thread history against selected relevant messages |
