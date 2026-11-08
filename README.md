# Atlas

A personal assistant for mail and calendar. You talk to it; it proposes actions; you
approve them. Nothing is sent without you saying so.

**Status: scaffolding only.** Auth, the typed API surface and the Tauri shell work. No
Atlas feature is implemented yet: no chat, no approvals, no connectors, no agent loop.

Requirements are in the [wiki](https://github.com/CodexisPhantom/atlas/wiki/Cahier-des-Charges) (French).
Design documentation is in the [wiki](https://github.com/CodexisPhantom/atlas/wiki),
submodule at `wiki`.

## Stack

Bun, SvelteKit, Hono, oRPC, Drizzle with PostgreSQL, Better-Auth, Tauri, evlog,
Zod. Vite+ handles linting, formatting and the workspace task runner.

## Getting started

```bash
bun install
```

Set the server environment values in `apps/server/.env`:

```
DATABASE_URL=postgresql://postgres:password@localhost:5432/atlas
BETTER_AUTH_SECRET=<32+ chars>
ENCRYPTION_KEY=<base64, 32 bytes> # generate with: openssl rand -base64 32
BETTER_AUTH_URL=http://localhost:3000
CORS_ORIGIN=http://localhost:5173
```

Then start Postgres and apply the schema:

```bash
bun run db:start        # docker compose up -d postgres
bun run db:migrate      # apply the Drizzle migrations
bun run dev
```

Web runs on <http://localhost:5173>, the API on <http://localhost:3000>.

To add a field to an environment schema, edit the owning app's `.env.schema` and run
`bun run env:generate` to regenerate the typed accessor. Schemas are committed; real
values live in ignored `.env` files.

## Layout

```
atlas/
  apps/
    web/       SvelteKit frontend, Tauri wrapper in src-tauri/
    server/    Hono server, oRPC handlers, evlog wiring
  packages/
    api/       oRPC routers and procedures
    auth/      Better-Auth factory
    config/    shared tsconfig
    db/        Drizzle schema and client
  wiki/   design wiki + requirements (submodule)
```

## Commands

Run from the repo root.

| Command | Does |
|---|---|
| `bun run dev` | all apps |
| `bun run dev:web` / `dev:server` | one app |
| `bun run build` | all apps |
| `bun test` | test suite |
| `bun run check-types` | TypeScript across every package |
| `bun run lint` / `check` / `format` | Vite+ lint and format |
| `bun run db:push` / `db:generate` / `db:migrate` / `db:studio` | Drizzle schema workflow |
| `bun run db:start` / `db:watch` / `db:stop` / `db:down` | Postgres via Docker |
| `bun run docker:build` / `docker:up` / `docker:logs` / `docker:down` | full stack |
| `bun run auth:generate` | regenerate the Better-Auth schema after plugin changes |
| `bun run env:generate` | regenerate typed env accessors |
| `bun run hooks:setup` | install Vite+ git hooks |

From `apps/web`, `bun run desktop:dev` and `desktop:build` drive the Tauri shell. Desktop
packaging needs a SvelteKit static build configured first; it does not work yet.

## Before calling a change done

```bash
bun test
bun run check-types
bun run lint
```

`check-types` needs `bun install` to have run, and it needs real values in each app's
`.env`. Copy the examples to get started:

```bash
cp apps/server/.env.example apps/server/.env
cp apps/web/.env.example apps/web/.env
```

`bun test` currently **fails**: there are no test files, and the runner exits non-zero when
it finds none. That is the next thing to fix, and it is deliberate that CI stays strict
rather than passing on an empty suite. The cahier des charges requires a test per feature.

## Docker

`docker-compose.yml` runs the server and Postgres 18 with pgvector (`pgvector/pgvector:pg18`). Values come from each app's `.env`,
with container networking overridden in the compose file.

```bash
bun run docker:build
bun run docker:up
bun run docker:logs
bun run docker:down
```