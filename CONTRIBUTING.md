# Contributing

Thank you for helping. Small, focused pull requests are the easiest to review.

## Set up

You need Rust, Go 1.24 or newer, Node.js 22 or newer and pnpm.

```bash
git config core.hooksPath .githooks
pnpm install
pnpm build
cargo build
```

## Check your change

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm lint
pnpm test
node packages/vite/test/e2e.mjs   # Vite in a real browser
node packages/next/test/gate.mjs  # Next.js in a real browser
```

The browser tests use Edge on Windows. Elsewhere, run `pnpm exec playwright install chromium`
once.

## Where things are

| Folder | What it holds |
| --- | --- |
| `crates/patchship-core` | Watching, hashing, the graph, signing, file edits |
| `crates/patchship-cli` | The `patchship` command |
| `packages/gateway` | Runs on the user's host and picks the live version |
| `packages/store` | Where versions are kept, one adapter for each host |
| `packages/vite`, `packages/next` | The framework plugins and build workers |
| `sdk/rust`, `sdk/go` | Libraries for handlers |

## Rules that keep the project honest

- Every number in the docs comes from a file in `bench/results`.
- If something does not work, the support table says so.
- A fix comes with a test that fails without it.
- Decisions go into `docs/decisions.md` with their reason.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org).

## Adding a host

Write an adapter for `packages/store` that passes `test/contract.ts`, then a small adapter
in `packages/gateway` like `vercel.ts`. Measure how long an old version can still appear
after a save, and write it down.
