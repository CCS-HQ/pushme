<div align="center">

# PushMe

**Zero-Screenshot Semantic AI Testing Platform for Tauri Desktop Apps**

面向 **Tauri 桌面应用** 的 **高速语义 + 精准 UI/UX** AI 自动化测试平台  
内置 **MCP Server（26 个工具）** · **独立 CLI Runner** · **跨平台 Rust Bridge 插件（`tauri-plugin-pushme`）**

[English](./README.md) | 简体中文

[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app/)
[![MCP](https://img.shields.io/badge/MCP-26%20Tools-6E56CF)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4B5563)](#平台支持矩阵)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](./LICENSE)

**[快速开始](#快速开始) · [MCP 接入](#mcp-server-接入ai-助手驱动) · [CLI Runner](#独立-cli-runner) · [CI 集成指南](./docs/ci-integration.md)**

</div>

---

## 为什么选择 PushMe？

传统桌面自动化要么依赖脆弱的像素截图 / 视觉大模型（慢、贵、易误点），要么只支持浏览器而不理解 Tauri 的多窗口、IPC、沙盒目录与桌面组件。PushMe 直接从 WebView 内部提取**精简语义交互树（`@e1` ~ `@eN`）**，并结合静态代码分析与 IPC 拦截，让 AI 助手与 CI 流水线用极低 Token 稳定驱动桌面端全流程测试：

- **零截图纯语义**：自动识别顶层弹窗/命令面板、检测元素遮挡/文本截断/断图，原生适配 `@dnd-kit` 拖拽排序、`@tanstack/react-virtual` 虚拟列表滚动查找与 CodeMirror 6 / Monaco 编辑器读写。
- **跨平台全覆盖**：Windows 支持 WebView2 CDP **零侵入**直连 + 原生 UIA 弹窗操控；macOS（WKWebView）/ Linux（WebKitGTK）/ Windows 统一支持 2 行代码接入 `tauri-plugin-pushme` Bridge（免改 Tauri v2 `capabilities`）。
- **MCP + CLI 双形态**：接入 Antigravity (AGY) / Claude Code / Cursor 后即可用自然语言自主探索与测试；也可通过 CLI 在 CI 中执行语义 YAML 回放、主动自愈与性能基线门禁。

---

## 平台支持矩阵

| 接入方式 | 支持平台 | 目标应用改动 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **WebView2 CDP** (`--command` / `--exe` / `--port`) | Windows | **零侵入**（自动注入调试端口） | 直接拉起 `.exe` 或 `pnpm tauri dev` 进行全自动测试 |
| **`tauri-plugin-pushme` Bridge** (`--bridge`) | macOS · Linux · Windows | 仅 test feature **2 行代码**（无需改 `capabilities`） | macOS WKWebView / Linux WebKitGTK 与跨平台统一测试 |
| **Native 原生桌面 & 混合双端**（`--app-type native` / `switch_surface` / `os_*`） | Windows (UIA) · macOS (`AXUIElement`) | **零侵入** | 后台无抢焦点操控 WinForms/WPF/Qt/AppKit、系统文件弹窗及 WebView+Native 混合 Flow |

---

## 工作原理

```mermaid
flowchart LR
  A["AI 客户端 (MCP)<br/>Antigravity / Claude Code / Cursor"] --> C["PushMe Core<br/>语义探针 · IPC Mock · 沙盒<br/>主动自愈 · 探索器 · 基线审计"]
  B["CLI Runner<br/>analyze / explore / run / audit"] --> C
  C -->|"Windows 零侵入"| D["WebView2 CDP<br/>(--remote-debugging-port)"]
  C -->|"macOS / Linux / Windows"| E["tauri-plugin-pushme<br/>ws://127.0.0.1:19876"]
  C -->|"Win32 UIA / macOS AX"| F["Native 原生桌面 Surface"]
  D --> G["Tauri / Electron / Web App"]
  E --> G
  F --> G
```

---

## 核心能力

| 能力模块 | 关键特性 |
| :--- | :--- |
| **纯语义感知与复杂组件** | O(N) 零回流提取精简 ARIA/DOM + Shadow DOM 交互树（支持 `diffOnly` / `preferTopLayer` / `mode="ux"`）；事件驱动自适应等待；内置 `drag_and_drop`（`@dnd-kit`）、`scroll_until_visible`（虚拟列表）、Radix/shadcn 自定义下拉与 `editor_set` / `ui_editor_get`（CodeMirror 6 / Monaco） |
| **多 Surface 统一驱动与无抢焦点 Native UI** | 统一 `SurfaceDriver` 抽象与 `SurfaceCapabilities` 显式能力降级，覆盖 `WebSurfaceDriver`、`WindowsNativeDriver`（后台 MTA UIA Pattern + 无焦点 `PostMessage`）与 `MacosNativeDriver`（`pushme-macos-ax` AXUIElement 助手），支持 YAML `switch_surface` 与单步 `surface` 混合编排 |
| **精准 UI/UX 审查与按需截图** | `ui_inspect` 测量盒模型/排版/颜色/WCAG 2.1 对比度/相对对齐与 Hover·Focus 状态 Diff；`ui_ux_audit` 10 维自动体检并输出 0-100 UX 评分；`ui_viewport` 切换响应式视口与深浅色主题；`ui_screenshot` 按需截取元素/视口图 |
| **测试沙盒与零侵入 IPC Mock** | `--sandbox` 隔离 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`，支持 `backupPaths` 测试前备份与结束后自动还原；`ipc_mock` 双层拦截任意 Tauri `invoke()`，模拟返回值、错误与延迟 |
| **静态应用认知 (`analyze`)** | 扫描 `tauri.conf.json`、Rust `#[tauri::command]`、前端路由/状态导航与弹窗图（`navigationGraph`）、`locales/*.json` 多语言双向词典（`i18nAliases`）与 UI → Rust `invoke()` 调用边 |
| **主动自愈与自主探索** | `run` / `flow_replay` **默认主动自愈**（优先本地零 Token：i18n 双向词典 + 滚动探测 + 语义匹配，配置 Key 时自动升级 LLM 并输出 `.healed.yaml`）；`explore` 自主遍历安全视图生成冒烟 YAML，支持自然语言 `action: goal` 锁定为 `.lock.yaml` |
| **体检基线与 CI 门禁 (`audit`)** | 对比历史基线的启动 IPC 数、重复请求爆发、慢调用、Console/IPC 报错与布局异常，配合 `--fail-on-regression` 直接阻断回归，输出 HTML / Markdown / JSON 报告 |

---

## 快速开始

### 1. 本地克隆与构建

需要 **Node.js 20+** 与 **pnpm 10**（如需在 macOS / Linux 编译 Bridge 插件，还需 Rust 1.77+ 工具链）：

```bash
git clone https://github.com/CCS-HQ/pushme.git
cd pushme

pnpm install
pnpm build
pnpm test

# 可选：全局链接 `pushme` / `pushme-mcp` 命令，或直接用 node 运行
pnpm link --global
node dist/cli.js --help

# 可选：验证跨平台 Rust Bridge 插件
pnpm test:rust
```

> **提示**：开发修改 `src/` 后请重新执行 `pnpm build`，以更新 `dist/cli.js`。

---

### 2. 连接目标 Tauri 应用

#### 方式 A：Windows 零侵入模式（WebView2 CDP）

直接由 PushMe 拉起应用（自动分配空闲调试端口并隔离 WebView2 Profile），或附着到已开启 CDP 的实例：

```bash
# 直接拉起 dev 或 .exe
pushme run ./examples/cc-switch-smoke.yaml \
  --command "pnpm tauri dev" \
  --cwd /path/to/your-tauri-app \
  --url-includes localhost:3000

# 或手动启动应用后附着到 9222 端口（PowerShell）
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
$env:WEBVIEW2_USER_DATA_FOLDER="$env:TEMP\tauri-cdp-profile"
.\your-tauri-app.exe
```

#### 方式 B：macOS / Linux / Windows 跨平台模式（`tauri-plugin-pushme`）

macOS（WKWebView）与 Linux（WebKitGTK）不开放 WebView2 CDP，只需在目标 Tauri 应用中以可选 feature 接入 2 行代码即可获得完全一致的 MCP / CLI 能力（**无需改动 `capabilities` 权限配置**，插件内置同端口本地 HTTP 回调通道自动兼容 Tauri v2 严格 ACL）：

1. 在目标应用的 `src-tauri/Cargo.toml` 中添加可选依赖与 feature：
   ```toml
   [features]
   pushme-test = ["dep:tauri-plugin-pushme"]

   [dependencies]
   # 引用本地克隆的 PushMe 路径：
   tauri-plugin-pushme = { path = "/path/to/pushme/crates/tauri-plugin-pushme", optional = true }
   # 或直接引用 Git：
   # tauri-plugin-pushme = { git = "https://github.com/CCS-HQ/pushme", optional = true }
   ```
2. 在 `src-tauri/src/lib.rs` 中注册插件：
   ```rust
   let mut builder = tauri::Builder::default();

   #[cfg(feature = "pushme-test")]
   {
       builder = builder.plugin(tauri_plugin_pushme::init());
   }
   ```
3. 启动应用并附着连接（默认端口 `19876`，可通过 `PUSHME_BRIDGE_PORT` 覆盖）：
   ```bash
   # 启动带 Bridge 的 Tauri 应用
   pnpm tauri dev -- --features pushme-test

   # 连接运行中的 Bridge 执行测试
   pushme run ./examples/cc-switch-smoke.yaml --bridge ws://127.0.0.1:19876
   ```

---

## MCP Server 接入（AI 助手驱动）

接入 MCP 后，**Antigravity (AGY) / Claude Code / Cursor / Windsurf 等宿主 AI 直接充当探索与断言大脑**，无需额外配置第三方 LLM API Key。

### Antigravity (AGY)

编辑 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`）：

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

> 将 `args` 指向你本地构建的 `dist/cli.js`；**macOS 提示**：若桌面端未继承 Homebrew PATH，建议将 `command` 写为 `which node` 返回的绝对路径（例如 `/opt/homebrew/bin/node`）；Windows 本地路径建议使用正斜杠（例如 `C:/Projects/pushme/dist/cli.js`）。保存后在右上角 **Additional Options (`...`) > MCP Servers** 确认 `pushme-tauri` 已连接。

### Claude Code

```bash
claude mcp add pushme-tauri -- node /path/to/pushme/dist/cli.js
```

### Cursor / Windsurf / 其他 Stdio MCP 客户端

在客户端的 `mcp.json` 中加入与上方一致的 `mcpServers.pushme-tauri` 配置即可。

<details>
<summary><b>可选：为离线 CLI 自愈 / <code>action: goal</code> 配置外部 LLM 环境变量</b></summary>

仅当你在脱离宿主 AI 的独立 CLI 模式（`pushme run`）下，希望本地零 Token 自愈失败时进一步升级为大模型自愈，才需要按需设置：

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

也自动识别标准环境变量 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 与 `GEMINI_API_KEY`。

</details>

### MCP 工具清单（26 Tools）

| 分类 | 工具名称 | 用途 |
| :--- | :--- | :--- |
| **生命周期与连接** | `app_launch`, `app_connect`, `app_connect_bridge`, `app_close`, `app_status` | 拉起应用（支持沙盒与备份还原），或附着 CDP / `tauri-plugin-pushme` Bridge |
| **多窗口管理** | `window_list`, `window_switch` | 列出并切换多 Tauri WebView 窗口 |
| **语义感知与诊断** | `ui_snapshot`, `ui_query`, `ui_editor_get`, `ui_diagnostics` | 获取精简语义树（支持 `mode="ux"` 坐标输出）、检索元素、读取编辑器、查看 IPC 与 Console/布局问题 |
| **UI/UX 深度审查与视觉** | `ui_inspect`, `ui_ux_audit`, `ui_viewport`, `ui_screenshot` | 计算样式/WCAG 对比度/元素对齐/Hover·Focus Diff、10 维 UX 体检评分、响应式/深浅色切换、按需元素/视口截图 |
| **交互与等待** | `ui_act`, `ui_wait` | 点击、输入、快捷键、`drag_and_drop`、`scroll_until_visible`、`editor_set` 与事件驱动条件等待（返回增量 Diff + IPC + 报错） |
| **零侵入 IPC Mock** | `ipc_mock`, `ipc_mock_clear` | 动态拦截任意 `invoke()` 并返回指定数据、错误或延迟 |
| **静态分析与探索** | `app_analyze`, `app_explore` | 扫描源码生成 AppMap（含 i18n 双向词典与导航图）；自主安全遍历并生成冒烟 YAML |
| **语义工作流** | `flow_export`, `flow_replay` | 导出并回放语义 YAML（支持 `${VAR}`、自然语言 `goal` 与主动自愈） |
| **Windows 原生 UIA** | `os_window_list`, `os_ui_snapshot`, `os_ui_act` | 零截图识别并操作 Win32 文件框、系统弹窗与托盘菜单 |

### 自然语言指令示例

- **自主探索并生成冒烟测试**：
  > 用 pushme 先分析 `/path/to/app` 的项目结构，再连接应用自主探索各个页面与弹窗，排查 IPC 报错、重复请求爆发与布局问题，最后导出一份冒烟测试 YAML。
- **沙盒隔离下的增删改全流程**：
  > 用 pushme 开启沙盒模式（`isolateUserDirs: true`）拉起应用，测试新建配置、拖拽排序、编辑 CodeMirror JSON 并保存，每步确认 IPC 正常且无 Console 报错。
- **零侵入异常分支验证**：
  > 连接当前运行的 Tauri 应用，用 `ipc_mock` 让 `list_installed_plugins` 返回报错 `"PLUGIN_CLI_NOT_INSTALLED"`，进入插件页验证错误提示与降级 UI，测完清理 Mock。

---

## 独立 CLI Runner

> 以下示例假设已在本地仓库执行 `pnpm link --global`（也可直接将 `pushme` 替换为 `node /path/to/pushme/dist/cli.js`）。

```bash
# 1. 静态分析 Web / Electron / Tauri 项目（生成路由、命令/API 清单、导航图与 i18n 双向词典）
pushme analyze /path/to/app --app-type auto --out ./reports/app-map.json

# 2. 无头浏览器自主探索 Web / SPA 并生成冒烟 YAML
pushme explore \
  --url http://localhost:3000 \
  --headless \
  --project /path/to/web-app \
  --out-flow ./reports/smoke.yaml

# 3. 自主探索桌面端应用（Windows Tauri CDP / Electron）
pushme explore \
  --project /path/to/desktop-app \
  --command "pnpm tauri dev" --cwd /path/to/desktop-app \
  --app-type tauri \
  --url-includes localhost:3000 \
  --out-flow ./reports/smoke.yaml

# 4. 回放 YAML（主动自愈 + 网络/IPC 追踪 + HTML 报告）
pushme run ./examples/web-smoke.yaml \
  --url http://localhost:3000 \
  --headless \
  --project /path/to/web-app \
  --report ./reports/smoke.html

# 5. 无抢焦点附着原生桌面窗口（Win32 UIA / macOS AX）运行测试
pushme run ./examples/hybrid-native-smoke.yaml \
  --app-type native \
  --window-title "Settings" \
  --report ./reports/native-smoke.html

# 6. 多视图健康体检 + 基线对比回归门禁
pushme audit \
  --name "My App" \
  --views "Claude Code,MCP,Skills,设置" \
  --bridge ws://127.0.0.1:19876 \
  --baseline ./reports/baseline-audit.json \
  --fail-on-regression \
  --html ./reports/audit-diff.html
```

混合 WebView + Native 示例见 [`examples/hybrid-native-smoke.yaml`](./examples/hybrid-native-smoke.yaml)。

### 语义 Flow YAML 示例

参考完整示例：[`examples/cc-switch-smoke.yaml`](./examples/cc-switch-smoke.yaml)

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
      name: 设置
    settleMs: 600
  - name: Ensure no console or IPC errors
    action: assert_no_errors
```

---

## 项目结构与开发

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
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 编译 dist/
pnpm test         # 运行 Vitest 单测与 E2E
pnpm test:rust    # 运行 Rust Bridge 单测
pnpm lint:rust    # 运行 Rust Bridge Clippy 检查
```

---

## 文档与贡献

- [CI 集成指南](./docs/ci-integration.md) — Windows CDP、macOS/Linux Bridge 与基线回归门禁的 GitHub Actions 模板
- [更新日志](./CHANGELOG.md) — 版本变更记录
- [贡献指南](./CONTRIBUTING.md) — 本地开发环境与验证说明

## License

[MIT](./LICENSE) © CCS-HQ
