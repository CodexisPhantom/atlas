---
name: data-migration
description: Use when migrating legacy JSON data from schema v1 to v2 in this project.
---

# Legacy JSON migration rules

When asked to migrate v1 JSON data to v2:

- Input records have `id` (number), `full_name` (string, `First Last`), `created` (YYYY-MM-DD), and `tags` (array of strings, duplicates allowed).
- Output records have:
  - `id`: string `v2-` followed by the zero-padded 4-digit input id. For example `7` becomes `v2-0007`.
  - `firstName` and `lastName`: split `full_name` on the last space. With no space, `firstName` is the whole name and `lastName` is `""`.
  - `createdAt`: the input date followed by `T00:00:00Z`.
  - `tags`: duplicates removed and sorted alphabetically.
- Keep the input order in the output array.
- Write the script as `migrate.ts` in the working directory.
- The script reads `data/v1.json`, writes `data/v2.json` as 2-space indented JSON with a trailing newline, prints `migrated <n>` to stdout, and exits 0. It must not change `data/v1.json`.
- Use only Bun or Node built-ins. Do not import external packages.
