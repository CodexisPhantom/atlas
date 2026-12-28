---
name: module-rules
description: Use whenever writing or editing a TypeScript module in this project. Covers exports, runtime validation, errors, JSDoc and formatting.
---

# TypeScript module rules

Use these rules for every TypeScript module in this project.

- Use strict TypeScript. Do not use `any`.
- Use double quotes for string literals and semicolons at the end of statements.
- Indent with two spaces. End the file with a newline.
- Export exactly the requested function as a named export. Do not add a default export.
- Add a JSDoc block above the exported function with a one-line description and one `@example` line.
- Validate inputs at runtime. Throw `RangeError` with a message starting `Invalid <argument>: ` when an argument is invalid. `<argument>` is the function name without `parse`, lowercased: `parseDuration` uses `Invalid duration: `, `parseSize` uses `Invalid size: `, and `parseDelay` uses `Invalid delay: `.
- Do not import external packages. Use the standard library only.
- Keep the file under 80 lines.
