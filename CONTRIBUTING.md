# Contributing

Relay is a self-hosted LLM router/gateway built with Bun + TypeScript + Hono.
Thanks for helping.

## Setup

Requires **Bun >= 1.2**.

```bash
bun install
```

## Before you open a pull request

Run the same checks CI runs:

```bash
bun run typecheck                              # src/**/*.ts
bunx tsc --noEmit -p tsconfig.tests.json        # scoped tests + scripts
bun test --parallel=1                          # full suite
bun run lint                                    # Biome (see biome.json)
```

`bun test` **must** use `--parallel=1`: the suites share one SQLite database.

If you edit `src/dashboard.html`, also verify the inline script parses (CI does
this with `scripts/check-dashboard.mjs`).

## Guidelines

- Read `AGENTS.md` first: it documents the repository map, invariants, and
  common pitfalls (datastore portability, streaming contracts, auth rules).
- Keep changes small and focused; match existing patterns and style.
- Add or update tests for behavior changes, including denial paths.
- Keep SQL portable across SQLite and PostgreSQL; add DDL for both dialects.
- Never log or return secrets, tokens, hashes, or prompt content.
- Update the relevant docs (`README.md`, `docs/*.md`) when behavior, API shapes,
  environment variables, or defaults change.

## Commit messages

Use a short imperative subject (e.g. `fix: reject unknown provider type`). Only
commit when asked to.
