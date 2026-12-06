# Contributing to PushMe

Thank you for your interest in contributing to **PushMe**!

## Prerequisites

- **Node.js** >= 20.0.0 (CI tests on Node 22)
- **pnpm** 10 (`corepack enable` or `npm i -g pnpm@10`)
- **Rust** >= 1.77 (for `crates/tauri-plugin-pushme`)
- **Linux only** (system libraries required by Tauri v2 / WebKitGTK):
  ```bash
  sudo apt-get update
  sudo apt-get install -y \
    libwebkit2gtk-4.1-dev \
    libgtk-3-dev \
    libayatana-appindicator3-dev \
    librsvg2-dev \
    pkg-config
  ```

## Local Setup & Verification

```bash
git clone https://github.com/CCS-HQ/pushme.git
cd pushme

pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm test:rust
pnpm pack:check
```

> **Note**: On Windows, `tests/e2e-mcp-cdp.test.ts` and `tests/perf-ux.test.ts` also run real Microsoft Edge CDP and Windows UIA benchmarks when Edge is installed. On macOS/Linux, unit tests run everywhere and CDP-specific tests skip cleanly if Edge is absent.

## Repository Layout

- `src/mcp/` — MCP server registering the 26 PushMe tools
- `src/cdp/` — Windows WebView2 CDP launcher, transport, and client
- `src/bridge/` — Cross-platform WebSocket client for `tauri-plugin-pushme`
- `src/probe/` — In-page semantic DOM/ARIA/IPC/layout/UX probe and formatters
- `src/analyzer/` — Static Tauri project scanner (`tauri.conf.json`, Rust commands, routes, i18n)
- `src/ai/` — Autonomous explorer and proactive auto-healer
- `src/flow/` — Semantic YAML flow parser and replay engine
- `src/audit/` — Multi-view app auditor and baseline regression diff engine
- `src/sandbox/` — User directory isolation and pre/post-test backup/restore
- `src/os/` — Persistent warm Windows UIA automation worker
- `src/report/` — Zero-screenshot HTML trace and audit report renderer
- `crates/tauri-plugin-pushme/` — Cross-platform Rust Tauri v2 test bridge plugin

## Pull Request Checklist

1. Run `pnpm typecheck`, `pnpm build`, and `pnpm test`.
2. If you touched `crates/tauri-plugin-pushme/`, run `pnpm test:rust`.
3. If you added or modified MCP tools or CLI flags, update `README.md`, `README_ZH.md`, and `CHANGELOG.md` accordingly.
4. Keep changes focused and avoid committing generated `reports/`, `dist/`, or sandbox directories.
