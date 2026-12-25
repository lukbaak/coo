# Contributing

## Requirements

- Node.js >= 22.19.
- Pi >= 1.9.0.
- pnpm 12.25.1, pinned in `package.json` via `packageManager`.

## Setup

```sh
pnpm install
pnpm typecheck
pnpm prompts:check
```

## Run

```sh
pnpm dev
```

`pnpm dev` regenerates the prompt constants and starts `pi -e ./src/index.ts`.

## Prompts

- Edit `prompts/*.txt`; do not edit `src/prompts.generated.ts`.
- Run `pnpm prompts:generate` after prompt changes.
- Run `pnpm prompts:check` to verify the generated file is current.

## Direct commands

If pnpm is unavailable:

```sh
node scripts/generate-prompts.mjs
node scripts/generate-prompts.mjs --check
./node_modules/.bin/tsc --noEmit
```

## References

- Design decisions and implementation trade-offs: [doc/development.md](doc/development.md)
- Repository conventions: [AGENTS.md](AGENTS.md)
