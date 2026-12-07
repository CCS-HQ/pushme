# Contributing to PushMe

## Prerequisites (OS-only)

Node (`package.json#engines`) and Rust (`crates/tauri-plugin-pushme/Cargo.toml#rust-version`) versions are enforced by their manifests. On Linux, Tauri v2 / WebKitGTK also requires system libraries:

```bash
sudo apt-get update && sudo apt-get install -y \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev pkg-config
```

## Verification

```bash
pnpm install
pnpm typecheck && pnpm build && pnpm test && pnpm test:rust && pnpm lint:rust && pnpm pack:check
```

- On Windows with Edge installed, `tests/e2e-mcp-cdp.test.ts` and `tests/perf-ux.test.ts` run live WebView2 CDP and Windows UIA tests; on macOS/Linux they skip cleanly when Edge is absent.
- Version parity, MCP tool inventory/README parity, CLI flag parity, example YAML validity, and `.gitignore` rules are enforced automatically by `tests/repo-contracts.test.ts`.
