<div align="center">

# PushMe

**Let AI test and control your apps in the background — no screenshots, no stealing your mouse or focus.**

Works with **Web / SPA** · **Electron** · **Tauri** · **Windows & macOS Native Apps**  
Comes as both an **MCP Server (28 Tools)** for AI coding agents and a **Standalone CLI**

English | [简体中文](./README_ZH.md)

[![MCP](https://img.shields.io/badge/MCP-28%20Tools-6E56CF)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4B5563)](#what-it-works-with)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](./LICENSE)

**[Quick Start](#quick-start) · [Connect Your AI](#connect-to-your-ai-mcp) · [CLI Cheat Sheet](#cli-cheat-sheet) · [Roadmap](./roadmap.md)**

</div>

---

## Why Use PushMe?

Most UI automation tools either **take screenshots every step** (slow and burns AI tokens) or **take over your mouse, keyboard, and window focus** so you cannot touch your computer while tests run.

PushMe reads the **real UI structure directly** (`@e1`, `@e2`, buttons, inputs, values, states) in **10–25 ms**, instead of guessing pixels:

- **Does not interrupt you**: Web apps run headless; Windows native apps and file dialogs run in the background without stealing foreground focus; macOS apps use native Accessibility (`AXUIElement`) or a hidden test mode.
- **Saves 80%+ AI tokens**: Sends a clean text outline of the screen (~7–15 KB even on a 1,500-row list) and incremental diffs after each click.
- **Catches real bugs automatically**: Flags overlapping buttons, clipped text, low contrast (WCAG), tiny click targets, broken images, duplicate API/IPC calls, and console errors.
- **Handles modern & tricky UI**: Drag-and-drop lists (`@dnd-kit`), virtual scroll lists, Radix/shadcn selects, CodeMirror/Monaco editors, native `#32770` file pickers, and network/IPC mocking.
- **Self-healing tests**: If button text changes slightly or switches language (`Settings` ↔ `设置`), PushMe heals the locator automatically using your project's own code and locale files.

---

## What It Works With

| App Type | Platforms | Need to edit your app? | How PushMe connects |
| :--- | :--- | :--- | :--- |
| **Web / SPA** | Windows · macOS · Linux | **No** | Headless Chrome / Edge (`--url ... --headless`) |
| **Electron** | Windows · macOS · Linux | **No** | Launches your app with CDP debugging (`--app-type electron`) |
| **Tauri** (Windows) | Windows | **No** | Auto-attaches to WebView2 (`--command` / `--exe` / `--port`) |
| **Tauri** (macOS / Linux) | macOS · Linux · Windows | **2 optional lines** | `tauri-plugin-pushme` Bridge (`--bridge ws://127.0.0.1:19876`) |
| **Native Desktop & OS Dialogs** | Windows (UIA) · macOS (`AXUIElement`) | **No** | Direct background control (`--app-type native` or `switch_surface`) |

---

## Quick Start

Requires **Node.js 20+** and **pnpm 10** (Rust 1.77+ only if building the Tauri Bridge crate; Xcode CLT only for macOS native AX).

```bash
git clone https://github.com/CCS-HQ/pushme.git
cd pushme
pnpm install
pnpm build

# Check your local environment (Browser, Windows UIA / macOS AX, Cargo, ADB)
node dist/cli.js doctor

# Optional: register `pushme` globally so you don't need to type `node dist/cli.js`
pnpm link --global
```

> Re-run `pnpm build` after editing TypeScript files in `src/`.

---

## Connect to Your AI (MCP)

Once connected, your AI assistant (**Antigravity**, **Claude Code**, **Cursor**, **Windsurf**) drives PushMe directly using natural language — no extra LLM key needed.

### Antigravity (AGY)

Add to `~/.gemini/config/mcp_config.json` (on Windows: `%USERPROFILE%\.gemini\config\mcp_config.json`):

```json
{
  "mcpServers": {
    "pushme-tauri": {
      "command": "node",
      "args": ["C:/path/to/pushme/dist/cli.js"]
    }
  }
}
```

> Use forward slashes on Windows. On **macOS**, use the full node path from `which node` (e.g. `/opt/homebrew/bin/node`) if GUI apps do not load Homebrew `PATH`.

### Claude Code

```bash
claude mcp add pushme-tauri -- node /path/to/pushme/dist/cli.js
```

> **Real-time Viewer & Replay (On by default in MCP mode):** Starting PushMe in MCP mode automatically serves a zero-screenshot Live Swarm Viewer & Replay at `http://127.0.0.1:19888` (if busy, it joins the existing PushMe hub or picks a free port). Override with `PUSHME_LIVE_PORT=<port>` or disable with `PUSHME_LIVE=false`.

### MCP Tool Reference (28 Tools)

| Category | Tools | What it does |
| :--- | :--- | :--- |
| **Start & Connect** | `app_launch`, `app_connect`, `app_connect_bridge`, `app_close`, `app_status`, `session_seed` | Launch Web/Electron/Tauri/Native apps (with optional clean sandbox & backup/restore), attach to an open window, or save/restore Auth/Session Seeds |
| **Windows & Surfaces** | `window_list`, `window_switch` | List and switch between WebView windows and native OS windows in the same session |
| **Read UI & Logs** | `ui_snapshot`, `ui_query`, `ui_editor_get`, `ui_diagnostics` | Read the compact UI tree (`@e1..@eN`), search controls, read code editors, or check IPC/API, console errors, CWV/heap performance & resilience health |
| **UI/UX Check & Visuals** | `ui_inspect`, `ui_ux_audit`, `ui_viewport`, `ui_screenshot` | Check spacing/contrast/hover/focus styles, score page UX & WCAG 2.2 AA (Tab traversal, focus traps, reduced motion, forced colors), resize viewport/theme, or take a screenshot when needed |
| **Act & Wait** | `ui_act`, `ui_wait` | Click, type, shortcuts, browser navigation (`navigate`/`go_back`/`reload`), zero-dialog `upload_file`, drag-and-drop, scroll-to-find, edit code, and coordinate fallback (`click_point`/`drag_point`) for `<canvas>`/custom widgets |
| **API / IPC & Chaos** | `ipc_mock`, `ipc_mock_clear` | Fake backend/IPC responses, inject chaos faults (`offline`, `slow_3g`, `http_500`, `timeout`, `empty_list`, `large_list`), or verify resilience |
| **Auto Explore & Map** | `app_analyze`, `intent_plan`, `app_explore` | Scan source code, plan minimal test scope by intent with early-stop, cluster isomorphic lists, and dynamically decide drill-down depth from live UI elements |
| **Reusable Flows & Export** | `flow_export`, `flow_replay` | Export recorded steps to YAML or standard Playwright `.spec.ts`, and replay with Heal-as-Diff risk review |
| **OS Native Controls** | `os_window_list`, `os_ui_snapshot`, `os_ui_act` | Directly inspect and control Windows/macOS native windows, trays, and `#32770` file dialogs |

### Example Prompts

- **Explore & test a web or desktop app**:
  > Use pushme to analyze `/path/to/app`, launch it in headless/sandbox mode, click through every tab and modal, check for layout or console errors, and export a smoke YAML flow.
- **Test a destructive action safely**:
  > Launch my app with pushme `isolateUserDirs: true` so my real user data stays untouched, create a new profile, test reordering and saving, then close and clean up.
- **Handle a native OS file picker inside a web/desktop flow**:
  > Click "Import Config" in the app, switch to the native file dialog with pushme, fill the sample config path without stealing my focus, click Open, and verify the page updates.

<details>
<summary><b>Optional: Tauri macOS / Linux Bridge setup & Offline CLI LLM config</b></summary>

#### 1. `tauri-plugin-pushme` Bridge (only needed for Tauri on macOS/Linux)
Add behind a test-only Cargo feature in `src-tauri/Cargo.toml` (no `capabilities/*.json` edits required):

```toml
[features]
pushme-test = ["dep:tauri-plugin-pushme"]

[dependencies]
tauri-plugin-pushme = { path = "/path/to/pushme/crates/tauri-plugin-pushme", optional = true }
```

In `src-tauri/src/lib.rs`:
```rust
#[cfg(feature = "pushme-test")]
{
    builder = builder.plugin(tauri_plugin_pushme::init());
}
```

Then run `pnpm tauri dev -- --features pushme-test` and attach with `--bridge ws://127.0.0.1:19876`.

#### 2. Optional external LLM for standalone CLI healing (`action: goal`)
Only needed if running `pushme run` offline without a host AI agent:
Set `PUSHME_LLM_API_KEY` (or `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`), plus optional `PUSHME_LLM_BASE_URL` and `PUSHME_LLM_MODEL`.

</details>

---

## CLI Cheat Sheet

> Replace `pushme` with `node /path/to/pushme/dist/cli.js` if you did not run `pnpm link --global`.

```bash
# 1. Check local tools & OS accessibility readiness
pushme doctor

# 2. Plan minimal test scope by intent, or explore dynamically without fixed depth
pushme plan --intent "Verify proxy settings" --project /path/to/app --changed "src/pages/ProxySettings.tsx"
pushme explore --project /path/to/app --intent "Verify settings" --depth-mode auto --command "pnpm tauri dev" --cwd /path/to/app --app-type auto --out-flow ./reports/smoke.yaml

# 3. Run a YAML test on a headless website (with HTML report)
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --project /path/to/web-app --report ./reports/smoke.html

# 4. Run a flow in clean sandbox mode against an Electron / Tauri app
pushme run ./examples/cc-switch-smoke.yaml --exe /path/to/app.exe --sandbox --report ./reports/desktop.html

# 5. Attach to a background native desktop window (Win32 UIA / macOS AX) without stealing focus
pushme run ./examples/hybrid-native-smoke.yaml --app-type native --window-title "Settings" --report ./reports/native.html

# 6. Multi-view health check + regression gate against a baseline
pushme audit --name "My App" --views "Home,Settings" --bridge ws://127.0.0.1:19876 --baseline ./reports/baseline.json --fail-on-regression --html ./reports/audit.html

# 7. Real-time zero-screenshot Swarm Viewer (single run or multi-agent hub)
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --live 19888 --live-export ./reports/replay.html
pushme live --port 19888
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --live-hub ws://127.0.0.1:19888 --agent-id worker-1 --agent-label "Worker 1"
```

See sample flows in [`examples/`](./examples/) — including [`web-smoke.yaml`](./examples/web-smoke.yaml), [`cc-switch-smoke.yaml`](./examples/cc-switch-smoke.yaml), and [`hybrid-native-smoke.yaml`](./examples/hybrid-native-smoke.yaml).

---

## Project Layout & Dev Scripts

```text
pushme/
├── src/
│   ├── drivers/      # Unified SurfaceDriver: Web CDP/Bridge, Windows UIA, macOS AX
│   ├── os/           # Fast persistent Windows UIA worker + Win32 focus-free fast-path
│   ├── cdp/          # Browser / Electron / Tauri WebView2 launcher & CDP client
│   ├── bridge/       # Cross-platform WebSocket client for tauri-plugin-pushme
│   ├── probe/        # In-page semantic tree, layout audit & network/IPC hook
│   ├── session/      # Hybrid SessionManager, recording & capability guards
│   ├── analyzer/     # Source-code scanner (routes, commands, i18n aliases)
│   ├── flow/ & ai/   # YAML flow engine, proactive self-healing & explorer
│   ├── audit/        # Multi-view auditor & baseline regression comparison
│   ├── sandbox/      # Clean user-dir sandbox & automatic backup/restore
│   ├── doctor/       # `pushme doctor` environment check
│   ├── mcp/          # MCP Server (27 tools)
│   ├── live/         # Zero-screenshot live viewer, Swarm Cursors & offline replay
│   └── report/       # Zero-screenshot HTML/Markdown/JSON reports
├── crates/
│   ├── tauri-plugin-pushme/  # Rust bridge crate for macOS/Linux/Windows Tauri
│   └── pushme-macos-ax/      # Swift AXUIElement helper for macOS native UI
├── examples/         # Ready-to-run YAML examples
└── tests/            # Unit, contract, benchmark & real E2E suites
```

```bash
pnpm typecheck    # Check TypeScript types
pnpm build        # Build dist/
pnpm test         # Run all Vitest unit, contract & E2E tests
```

---

## More Docs & License

- [Roadmap](./roadmap.md) — Multi-platform architecture & milestone progress (M1 & M2)
- [CI Integration Guide](./docs/ci-integration.md) — CI runner examples & baseline gates
- [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md)
- [MIT License](./LICENSE) © CCS-HQ
