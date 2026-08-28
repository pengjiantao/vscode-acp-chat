# AGENTS.md — vscode-acp-chat

## Project

VS Code extension that bridges ACP (Agent Client Protocol) agents to a native sidebar chat. Single package — not a monorepo.

## Stack

- TypeScript `strict`, target `ES2020`, `NodeNext` modules (`tsconfig.json`)
- Bundler: `esbuild.js` — **two bundles** from one file:
  - `src/extension.ts` → `dist/extension.js` (CJS, `platform: node`, `external: ["vscode"]`)
  - `src/views/webview/main.ts` → `dist/webview.js` (IIFE, `platform: browser`)
- Requires `node ^22`, `vscode ^1.74.0` (see `engines` in `package.json`)
- Runtime entry: `dist/extension.js` (`main` in `package.json`); `src/` is excluded from VSIX, `dist/` is shipped (see `.vscodeignore`)

## Commands

```bash
npm install                          # install (Node 22 required)
npm run check-types                  # tsc --noEmit — typecheck (root tsconfig; excludes webview)
npm run check-types:webview          # tsc --noEmit -p src/views/webview/tsconfig.json — webview-only typecheck
npm run compile                      # check-types + check-types:webview + esbuild (dev, with sourcemaps)
npm run package                      # check-types + check-types:webview + esbuild --production (minified, no sourcemap) — same as vscode:prepublish
npm run watch                        # parallel: watch:esbuild + watch:tsc via npm-run-all
npm run lint                         # eslint src --fix
npm run format                       # prettier --write "src/**/*.ts" "*.{json,md}"
npx vsce package                     # produce .vsix (after compile)
```

## Verification order (matches CI `.github/workflows/build.yml`)

CI runs in this exact order — replicate locally:

```bash
npm run lint
npm run check-types
npm run check-types:webview
npm test          # needs xvfb on Linux headless: Xvfb :99 & DISPLAY=:99 npm test
npx @vscode/vsce package --out vscode-acp-chat.vsix
```

Do not skip `check-types`/`check-types:webview` before `compile`/`package` — `esbuild.js` does **no** type checking.

## Tests

- Runner: `@vscode/test-cli` + Mocha `tdd` (`.vscode-test.mjs`): `files: "out/test/**/*.test.js"`, timeout 20s, coverage includes `src/**/*.ts` excluding `src/test/**`.
- `npm test` actually runs `pretest` first: `clean-out` (deletes `out/`) + `compile-tests` (`tsc -p . --outDir out`) + `compile` (esbuild). Don't call `vscode-test` directly without that preamble.
- `npm run coverage` / `npm run coverage:html` need same preamble; see `precoverage`.
- Headless Linux requires `xvfb` (CI installs it explicitly). On a dev machine with a display, `npm test` works as-is; in containers/SSH it will fail without `DISPLAY`.
- There is no `test:unit` vs `test:e2e` split — all tests go through the VS Code electron harness. Single-test focus: run the full suite (no per-file shortcut beyond `npm test -- --grep "<title>"` if mocha grep is forwarded) or filter inside the test file via `.only`.

## Lint / Format / Hooks

- ESLint: `eslint.config.mjs` — `@typescript-eslint/recommended`, `no-unused-vars` with `argsIgnorePattern: "^_"`, `no-explicit-any: warn`, `no-console: off`. Ignores `out/**`, `dist/**`, `node_modules/**`, `*.js/*.mjs`.
- Prettier: `.prettierrc` — `semi: true, singleQuote: false, tabWidth: 2, printWidth: 80, trailingComma: es5`.
- Husky: `.husky/pre-commit` → `lint-staged`; `.husky/commit-msg` → `commitlint`. `lint-staged` runs `eslint --fix` + `prettier --write` on `*.{ts,js,mjs}` and `prettier --write` on `*.{json,md,css,html}`. Hooks run on every commit — expect auto-fixes.
- `opencode.jsonc` only configures an MCP (`nodejsdebugger`) — no custom instructions path.

## Commits / Releases

- Conventional commits enforced by `commitlint.config.js` — see `COMMIT_GUIDE.md`.
- Allowed types: `feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert` (lowercase only), `subject` required, no trailing `.`, header ≤100 chars. Scope optional (`feat(auth): ...`), `feat!:` or `BREAKING CHANGE:` for majors.
- Release via `standard-version`: `npm run release` / `release:patch|minor|major` — changelog driven by `.versionrc`.

## Architecture — where to look

```
src/extension.ts          # activate()/deactivate(), registers all commands + ChatViewProvider
src/acp/                  # ACP layer: agents.ts (detection), agent-pool.ts, client.ts, session-manager.ts, diff-manager.ts, file-handler.ts, terminal-handler.ts, document-sync.ts
src/views/chat.ts         # ChatViewProvider (~2700 lines) — webview ↔ extension message routing, session lifecycle
src/views/webview/        # Browser bundle (IIFE) — main.ts entry, component/*, block/*, widget/*
src/mcp/                  # MCP server config loading (mcp.json workspace + user)
src/utils/                # file-search, workspace, bin-paths, async-queue, diff, mention-serializer
src/test/                 # Mocha tests (run via VS Code harness)
```

- `src/views/webview/**` is **excluded** from `tsconfig.json` `include` — it has its own `tsconfig.json` checked by `check-types:webview` (run by `compile`/`package` and CI); changing it won't surface in plain `npm run check-types`.
- `src/extension.ts` `retainContextWhenHidden: true` on the webview — assume webview state persists.
- Agent detection is `$PATH`-based (see `README.md` table); custom agents merge via `vscode-acp-chat.customAgents` setting.

## Gotchas

- `dist/` is the deploy artifact, `out/` is the test-compile artifact — don't edit either; `clean-out` wipes `out/` on every `pretest`/`precoverage`.
- esbuild `external: ["vscode"]` — never bundle `vscode` API.
- `npm run compile` and `npm run package` both run `check-types` + `check-types:webview` first; `node esbuild.js` alone skips them (use only for quick iteration).
- `.vscodeignore` strips `src/`, `out/`, `*.ts`, `*.map` from the VSIX — only `dist/` ships. A change that only alters `src` without rebuilding `dist` will not appear in `vsce package` output.
- Webview build is not watched by `tsc --watch` (excluded) — `npm run watch` runs both watchers; running only `watch:tsc` will miss webview changes.
