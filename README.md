<div align="center">

# PushMe

**Zero-Screenshot Semantic AI Testing Platform for Tauri Desktop Apps**

High-speed **semantic automation + precision UI/UX auditing** for **Tauri v2** desktop applications  
Built-in **MCP Server (26 Tools)** · **Standalone CLI Runner** · **Cross-Platform Rust Bridge (`tauri-plugin-pushme`)**

English | [简体中文](./README_ZH.md)

[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app/)
[![MCP](https://img.shields.io/badge/MCP-26%20Tools-6E56CF)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4B5563)](#platform-support-matrix)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](./LICENSE)

**[Quick Start](#quick-start) · [MCP Setup](#mcp-server-setup) · [CLI Runner](#standalone-cli-runner) · [CI Guide](./docs/ci-integration.md)**

</div>

---

## Why PushMe?

Traditional desktop automation either depends on brittle pixel screenshots and slow, expensive vision models, or only targets browsers without understanding Tauri multi-window architectures, IPC invocations, user data sandboxes, and native OS dialogs. PushMe extracts a **compact semantic interaction tree (`@e1` ~ `@eN`)** directly from inside the WebView, pairing it with static project analysis and Tauri IPC interception so AI coding agents and CI pipelines can drive full E2E testing at minimal token cost:

- **Zero-Screenshot Semantic Control**: Automatically detects top-layer modals/command palettes, occluded elements, text truncation, and broken images; natively handles `@dnd-kit` drag-and-drop sorting, `@tanstack/react-virtual` virtualized lists, Radix/shadcn custom selects, and CodeMirror 6 / Monaco editors.
- **True Cross-Platform Coverage**: Zero-intrusion WebView2 CDP + persistent warm Windows UIA automation on Windows; unified 2-line `tauri-plugin-pushme` Bridge across **macOS (WKWebView)**, **Linux (WebKitGTK)**, and **Windows** without relaxing Tauri v2 `capabilities`.
- **Dual Form Factor (MCP + CLI)**: Plug into Antigravity (AGY), Claude Code, or Cursor for autonomous natural-language exploration, or run deterministic YAML flows, proactive self-healing, and regression gates in CI via CLI.

---

## Platform Support Matrix

| Connection Mode | Platforms | Target App Changes | Best For |
| :--- | :--- | :--- | :--- |
| **WebView2 CDP** (`--command` / `--exe` / `--port`) | Windows | **Zero intrusion** (auto-injected debug port) | Launching `.exe` binaries or `pnpm tauri dev` directly |
| **`tauri-plugin-pushme` Bridge** (`--bridge`) | macOS · Linux · Windows | **2 lines** behind a test-only Cargo feature (no `capabilities` edits) | macOS WKWebView, Linux WebKitGTK & unified cross-platform UI testing |
| **Native Desktop & Hybrid Surface** (`--app-type native` / `switch_surface` / `os_*`) | Windows (UIA) · macOS (`AXUIElement`) | **Zero intrusion** | Background focus-free WinForms/WPF/Qt/AppKit automation + `#32770` dialogs & hybrid WebView+Native flows |

---

## How It Works

```mermaid
flowchart LR
  A["AI Client (MCP)<br/>Antigravity / Claude Code / Cursor"] --> C["PushMe Core<br/>Semantic Probe · IPC Mock · Sandbox<br/>Auto-Healer · Explorer · Audit Gate"]
  B["CLI Runner<br/>analyze / explore / run / audit"] --> C
  C -->|"Windows zero-intrusion"| D["WebView2 CDP<br/>(--remote-debugging-port)"]
  C -->|"macOS / Linux / Windows"| E["tauri-plugin-pushme<br/>ws://127.0.0.1:19876"]
  C -->|"Win32 UIA / macOS AX"| F["Native Desktop Surface"]
  D --> G["Tauri / Electron / Web App"]
  E --> G
  F --> G
```

---

## Core Capabilities

| Capability | Highlights |
| :--- | :--- |
| **Semantic Perception & Rich Widgets** | O(N) zero-reflow ARIA/DOM + Shadow DOM tree extraction (`diffOnly`, `preferTopLayer`, `mode="ux"`); event-driven adaptive waiting; built-in `drag_and_drop` (`@dnd-kit`), `scroll_until_visible` (virtual lists), Radix/shadcn select controls, and `editor_set` / `ui_editor_get` (CodeMirror 6 / Monaco) |
| **Multi-Surface Architecture & Focus-Free Native UI** | Unified `SurfaceDriver` with explicit `SurfaceCapabilities` degradation across `WebSurfaceDriver`, `WindowsNativeDriver` (background MTA UIA patterns + focus-free `PostMessage`), and `MacosNativeDriver` (`pushme-macos-ax` AXUIElement helper), plus YAML `switch_surface` & per-step `surface` orchestration |
| **Precision UI/UX Inspection & Visuals** | `ui_inspect` computes box models, typography, colors, WCAG 2.1 contrast, relative alignment, and hover/focus state diffs; `ui_ux_audit` runs a 10-dimension UX audit (0–100 score); `ui_viewport` tests responsive breakpoints and light/dark themes; `ui_screenshot` captures elements or viewports on demand |
| **Sandbox & Zero-Intrusion IPC Mock** | `--sandbox` isolates `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`, with `backupPaths` pre-test backup & post-test restore; `ipc_mock` intercepts any Tauri `invoke()` call to stub return values, errors, or latency |
| **Static App Intelligence (`analyze`)** | Scans `tauri.conf.json`, Rust `#[tauri::command]` handlers, frontend routes/navigation & modal graphs (`navigationGraph`), bidirectional `locales/*.json` dictionaries (`i18nAliases`), and UI → Rust `invoke()` call edges |
| **Proactive Self-Healing & Exploration** | `run` / `flow_replay` self-heal by default (zero-token local healing first via i18n aliases + scroll probing + semantic matching, escalating to an optional LLM and writing `.healed.yaml`); `explore` safely crawls views to synthesize smoke YAML, and supports natural-language `action: goal` compiled into `.lock.yaml` |
| **Baseline Audit & CI Regression Gate (`audit`)** | Tracks startup IPC counts, duplicate request bursts, slow calls, console/IPC errors, and layout issues against a saved baseline JSON, failing builds with `--fail-on-regression` and exporting HTML / Markdown / JSON reports |

---

## Quick Start

### 1. Clone & Build Locally

Requires **Node.js 20+** and **pnpm 10** (plus Rust 1.77+ if building the cross-platform Bridge crate):

```bash
git clone https://github.com/CCS-HQ/pushme.git
cd pushme

pnpm install
pnpm build
pnpm test

# Optional: register the `pushme` / `pushme-mcp` CLI globally, or invoke directly via node
pnpm link --global
node dist/cli.js --help

# Optional: run Rust Bridge tests
pnpm test:rust
```

> **Note**: Both the MCP server and CLI execute compiled output in `dist/cli.js`. Re-run `pnpm build` after editing files in `src/`.

---

### 2. Connect to Your Tauri App

#### Option A: Windows Zero-Intrusion Mode (WebView2 CDP)

Let PushMe launch your app (auto-assigning an available debug port with an isolated WebView2 profile) or attach to an already running CDP instance:

```bash
# Launch a dev server or packaged .exe directly
pushme run ./examples/cc-switch-smoke.yaml \
  --command "pnpm tauri dev" \
  --cwd /path/to/your-tauri-app \
  --url-includes localhost:3000

# Or launch manually with CDP enabled (PowerShell) and attach via --port 9222
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
$env:WEBVIEW2_USER_DATA_FOLDER="$env:TEMP\tauri-cdp-profile"
.\your-tauri-app.exe
```

#### Option B: Cross-Platform Mode for macOS / Linux / Windows (`tauri-plugin-pushme`)

macOS (`WKWebView`) and Linux (`WebKitGTK`) do not expose WebView2 CDP. Add 2 lines behind a test-only Cargo feature to get full MCP & CLI parity (**no edits to `capabilities/*.json` required** — the plugin multiplexes a loopback HTTP eval callback on the same port to work cleanly under strict Tauri v2 ACLs):

1. Add the optional dependency and feature flag in `src-tauri/Cargo.toml`:
   ```toml
   [features]
   pushme-test = ["dep:tauri-plugin-pushme"]

   [dependencies]
   # From local PushMe clone:
   tauri-plugin-pushme = { path = "/path/to/pushme/crates/tauri-plugin-pushme", optional = true }
   # Or directly via Git:
   # tauri-plugin-pushme = { git = "https://github.com/CCS-HQ/pushme", optional = true }
   ```
2. Register the plugin in `src-tauri/src/lib.rs`:
   ```rust
   let mut builder = tauri::Builder::default();

   #[cfg(feature = "pushme-test")]
   {
       builder = builder.plugin(tauri_plugin_pushme::init());
   }
   ```
3. Launch your app with `--features pushme-test` (default port `19876`, override with `PUSHME_BRIDGE_PORT`) and attach PushMe:
   ```bash
   # Start Tauri app with Bridge enabled
   pnpm tauri dev -- --features pushme-test

   # Run tests against the Bridge
   pushme run ./examples/cc-switch-smoke.yaml --bridge ws://127.0.0.1:19876
   ```

---

## MCP Server Setup

Once registered as an MCP server, **your host AI agent (Antigravity, Claude Code, Cursor, Windsurf, etc.) acts as the exploration and assertion brain** — no separate LLM API key required.

### Antigravity (AGY)

Edit `~/.gemini/config/mcp_config.json` (`%USERPROFILE%\.gemini\config\mcp_config.json` on Windows):

```json
{
  "mcpServers": {
    "pushme-tauri": {
      "command": "node",
      "args": ["/path/to/pushme/dist/cli.js"]
    }
  }
}
```

> Point `args` to your local `dist/cli.js` build. On **macOS**, use the absolute binary path from `which node` (e.g. `/opt/homebrew/bin/node`) if GUI apps do not inherit your Homebrew `PATH`. On **Windows**, prefer forward slashes (e.g. `C:/Projects/pushme/dist/cli.js`).

### Claude Code

```bash
claude mcp add pushme-tauri -- node /path/to/pushme/dist/cli.js
```

### Cursor / Windsurf / Other Stdio MCP Clients

Add the same `mcpServers.pushme-tauri` entry to your client's `mcp.json`.

<details>
<summary><b>Optional: Configure an external LLM for offline CLI healing / <code>action: goal</code></b></summary>

Only needed if you want standalone `pushme run` (without a host MCP AI) to escalate to an LLM when zero-token local healing cannot resolve a drifted locator:

```json
{
  "mcpServers": {
    "pushme-tauri": {
      "command": "node",
      "args": ["/path/to/pushme/dist/cli.js"],
      "env": {
        "PUSHME_LLM_API_KEY": "sk-...",
        "PUSHME_LLM_BASE_URL": "https://api.openai.com/v1",
        "PUSHME_LLM_MODEL": "gpt-4o-mini"
      }
    }
  }
}
```

Standard environment variables `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GEMINI_API_KEY` are also detected automatically.

</details>

### MCP Tool Reference (26 Tools)

| Category | Tools | Description |
| :--- | :--- | :--- |
| **Lifecycle & Connection** | `app_launch`, `app_connect`, `app_connect_bridge`, `app_close`, `app_status` | Launch app (with user-dir sandbox & backup/restore), or attach to CDP / `tauri-plugin-pushme` Bridge |
| **Multi-Window** | `window_list`, `window_switch` | List and switch active Tauri WebView windows |
| **Semantic Probe & Diagnostics** | `ui_snapshot`, `ui_query`, `ui_editor_get`, `ui_diagnostics` | Extract compact semantic trees (`mode="ux"` includes coordinates), query elements, read editors, inspect IPC/Console/layout issues |
| **UI/UX Audit & Visuals** | `ui_inspect`, `ui_ux_audit`, `ui_viewport`, `ui_screenshot` | Measure computed styles, WCAG 2.1 contrast, alignment & hover/focus diffs; run 10-dim UX audit; toggle viewport/theme; capture on-demand screenshots |
| **Interaction & Waiting** | `ui_act`, `ui_wait` | Click, type, key chords, `drag_and_drop`, `scroll_until_visible`, `editor_set`, and event-driven waits returning incremental diffs + IPC traces |
| **Zero-Intrusion IPC Mock** | `ipc_mock`, `ipc_mock_clear` | Dynamically intercept any Tauri `invoke()` command to return mock data, errors, or latency |
| **Static Analysis & Exploration** | `app_analyze`, `app_explore` | Scan source code for an AppMap (commands, i18n dictionary, nav graph); safely crawl views and synthesize smoke YAML |
| **Semantic Flows** | `flow_export`, `flow_replay` | Export and replay semantic YAML flows (`${VAR}` interpolation, `action: goal`, and proactive self-healing) |
| **Windows Native UIA** | `os_window_list`, `os_ui_snapshot`, `os_ui_act` | Inspect and automate Win32 file dialogs, native alerts, and tray menus without screenshots |

### Example Prompts

- **Autonomous Exploration & Smoke Flow Synthesis**:
  > Use pushme to analyze `/path/to/app`, connect to the app, safely explore its views and modals, check for IPC errors, duplicate request bursts, or layout issues, and export a smoke YAML flow.
- **Sandboxed CRUD Verification**:
  > Launch the app in pushme sandbox mode (`isolateUserDirs: true`), test creating a provider, reordering with drag-and-drop, editing JSON in CodeMirror, and saving—confirming clean IPC and zero console errors at each step.
- **Zero-Intrusion Error Path Testing**:
  > Connect to the running Tauri app, use `ipc_mock` to make `list_installed_plugins` fail with `"PLUGIN_CLI_NOT_INSTALLED"`, open the plugins view to verify fallback UI and error messaging, then clear the mock.

---

## Standalone CLI Runner

> Examples below assume `pnpm link --global` (or replace `pushme` with `node /path/to/pushme/dist/cli.js`).

```bash
# 1. Statically analyze a Web, Electron, or Tauri repo (routes, commands/APIs, i18n dictionary)
pushme analyze /path/to/app --app-type auto --out ./reports/app-map.json

# 2. Autonomously explore a headless Web/SPA app & generate smoke YAML
pushme explore \
  --url http://localhost:3000 \
  --headless \
  --project /path/to/web-app \
  --out-flow ./reports/smoke.yaml

# 3. Autonomously explore a desktop app (Windows Tauri CDP or Electron)
pushme explore \
  --project /path/to/desktop-app \
  --command "pnpm tauri dev" --cwd /path/to/desktop-app \
  --app-type tauri \
  --url-includes localhost:3000 \
  --out-flow ./reports/smoke.yaml

# 4. Replay YAML in sandbox mode with auto-healing & HTML trace report
pushme run ./examples/web-smoke.yaml \
  --url http://localhost:3000 \
  --headless \
  --project /path/to/web-app \
  --report ./reports/smoke.html

# 5. Attach to a native desktop window (Win32 UIA / macOS AX) without stealing focus
pushme run ./examples/hybrid-native-smoke.yaml \
  --app-type native \
  --window-title "Settings" \
  --report ./reports/native-smoke.html

# 6. Multi-view health audit + baseline regression gate
pushme audit \
  --name "My App" \
  --views "Claude Code,MCP,Skills,Settings" \
  --bridge ws://127.0.0.1:19876 \
  --baseline ./reports/baseline-audit.json \
  --fail-on-regression \
  --html ./reports/audit-diff.html
```

See also: [`examples/hybrid-native-smoke.yaml`](./examples/hybrid-native-smoke.yaml) for hybrid Web + Native YAML switching, and **[CI Integration Guide](./docs/ci-integration.md)** for runner templates.

### Semantic Flow YAML Example

See full sample: [`examples/cc-switch-smoke.yaml`](./examples/cc-switch-smoke.yaml)

```yaml
name: app-readonly-smoke
description: Verify sidebar navigation and zero console/IPC errors
steps:
  - name: Verify landing view is active
    action: assert_element
    locator:
      role: button
      name: Claude Code
    expectedState:
      current: page
  - name: Switch to Settings
    action: click
    locator:
      role: button
      name: Settings
    settleMs: 600
  - name: Ensure no console or IPC errors
    action: assert_no_errors
```

---

## Project Structure & Development

```text
pushme/
├── src/
│   ├── mcp/          # MCP Server (26 tools)
│   ├── cdp/          # Windows WebView2 CDP launcher & client
│   ├── bridge/       # Cross-platform WebSocket bridge client
│   ├── probe/        # In-page semantic DOM/ARIA/IPC/layout probe
│   ├── analyzer/     # Static Tauri project & i18n analyzer
│   ├── ai/           # Autonomous explorer & proactive auto-healer
│   ├── flow/         # Semantic YAML flow engine
│   ├── audit/        # Multi-view auditor & baseline regression gate
│   ├── sandbox/      # User directory isolation & backup/restore
│   ├── os/           # Windows UIA native dialog automation
│   └── report/       # Zero-screenshot HTML trace & audit reports
├── crates/
│   └── tauri-plugin-pushme/  # Cross-platform Rust bridge plugin
├── docs/             # CI integration guide
├── examples/         # Sample YAML test flows
└── tests/            # Unit & E2E MCP/CDP test suites
```

```bash
pnpm typecheck    # TypeScript type checking
pnpm build        # Compile dist/
pnpm test         # Run Vitest unit & E2E suites
pnpm test:rust    # Run Rust Bridge unit tests
pnpm lint:rust    # Run Rust Bridge clippy lints
```

---

## Documentation & Links

- [CI Integration Guide](./docs/ci-integration.md) — GitHub Actions templates for Windows CDP, macOS/Linux Bridge, and baseline regression gates
- [Changelog](./CHANGELOG.md) — Release notes and history
- [Contributing](./CONTRIBUTING.md) — Local setup and verification guidelines

## License

[MIT](./LICENSE) © CCS-HQ
