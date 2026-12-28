# Research measurements

Raw results and scripts for the five Cahier des Charges section 6.1 experiments. Issue #55 records them.

All runs used `opencode-go/deepseek-v4.1-flash` on 2026-12-28 UTC, through pi 1.12.0 on Bun 1.4.5. The pi sessions used thinking `low`. The hardcoded arm in #47 used the product provider path, which has no thinking setting. Each directory has a README with its conditions, metrics and finding, plus `raw/` per-run records and `results.json` aggregates. The scripts read the model credential from the existing pi auth store and never write keys to disk.

The recorded runs used three runs per arm on one provider and model, every run reached 100% success and rubric 5, and arm order was fixed. The scripts now alternate arm order for later runs. The scripts redact local paths to `<REPO>`, `<WORK>` and `<TEMP>` before writing raw records and results; the committed recorded files use the same placeholders.

## Safety

`skill-vs-inline/run.ts` imports model-written TypeScript modules into the Bun process and runs `migrate.ts` with `bun`. `subagent/run.ts` imports model-written TypeScript modules into the Bun process. Both execute generated code with the user's filesystem, network and environment access. Run them only in a disposable virtual machine or container, or under a low-privilege account. Do not run them against untrusted models on a workstation.

| Issue | Directory | Comparison |
|---|---|---|
| #44 | `token-budget/` | Wide mailbox read against targeted search and range read |
| #45 | `skill-vs-inline/` | Inline system prompt instructions against an on-demand skill |
| #46 | `subagent/` | Direct work against delegation to a subagent |
| #47 | `mcp-vs-hardcoded/` | Tools in `packages/api` against a pi extension and an MCP server |
| #48 | `context-volume/` | Whole thread history against selected relevant messages |
