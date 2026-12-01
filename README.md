# PushMe — Zero-Screenshot AI Testing Platform for Tauri

面向 **Tauri 桌面应用** 的 **100% 零截图、纯语义** AI 自动化测试平台，同时提供 **MCP Server（22 个工具）**、**独立 CLI Runner** 与 **跨平台 Rust 测试插件 (`tauri-plugin-pushme`)**。

## 核心能力

1. **100% 零截图纯语义感知 + 复杂桌面组件适配**
   - 提取精简 ARIA/DOM + Shadow DOM 交互树（`@e1` ~ `@eN`）、自动识别顶层弹窗/命令面板（`preferTopLayer`）、检测遮挡/截断/断图，并原生适配 `@dnd-kit` 拖拽排序（`drag_and_drop`）、`@tanstack/react-virtual` 虚拟列表滚动查找（`scroll_until_visible`）及 CodeMirror 6 / Monaco 编辑器读写（`editor_set` / `ui_editor_get`）。
2. **测试数据沙盒 + 零侵入 Tauri IPC Mock**
   - `--sandbox` / `sandbox` 配置隔离 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`，并支持 `backupPaths` 测试前备份、结束时自动还原，解锁安全的新增/删除/修改测试。
   - `ipc_mock` / `mock_ipc` 通过 CDP `Fetch` 域拦截 `http://ipc.localhost/*` + 页内 Hook 双层零侵入 Mock 任意 Tauri Command（模拟返回值、错误、延迟、单次命中）。
3. **体检基线对比 & CI 性能门禁 (`pushme audit --baseline`)**
   - 自动对比基线与当前体检报告的启动 IPC 数、重复 IPC 爆发、慢调用、IPC/Console 错误与布局异常，`--fail-on-regression` 直接阻断性能或稳定性回退。
4. **主动自愈 & 自主项目探索（无需 `--heal` 参数）**
   - `flow_replay` / `pushme run` **默认主动开启自愈**：定位失效时先用本地零 Token（i18n 多语言双向词典 + 滚动探测 + 语义相似度）修复，若配置了 LLM API Key（`PUSHME_LLM_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`）则自动升级为模型自愈，并输出 `.healed.yaml`。
   - `app_explore` / `pushme explore` 自主发现安全可导航视图并自动生成可运行的冒烟 YAML；支持自然语言 `action: goal` 步骤并锁定为 `.lock.yaml`。
5. **静态应用认知深化 (`app_analyze` / `pushme analyze`)**
   - 扫描 `tauri.conf.json`、Rust `#[tauri::command]`、前端路由、状态/Tab 导航与弹窗拓扑图（`navigationGraph`）、`locales/*.json` 多语言双向词典（`i18nAliases`）与 UI -> Rust `invoke()` 调用边。
6. **跨平台 Tauri 测试插件 (`crates/tauri-plugin-pushme`) + Windows UIA**
   - Windows 上可通过 WebView2 CDP 零侵入直接接入；macOS（WKWebView）/ Linux（WebKitGTK）/ Windows 也可通过两行代码接入 `tauri-plugin-pushme`（`--bridge ws://127.0.0.1:19876`），共享同一套探针、MCP、YAML 与自愈引擎。
   - 内置 Windows 原生 UIA 无障碍工具（`os_window_list` / `os_ui_snapshot` / `os_ui_act`）处理 `#32770` 原生文件框与系统托盘。

---

## 快速开始（构建与测试）

```bash
pnpm install
pnpm build
pnpm test

# 编译并测试跨平台 Rust 插件 crate
cargo test --manifest-path crates/tauri-plugin-pushme/Cargo.toml
```

> **提示**：MCP Server 运行的是编译产物 `dist/cli.js`，请先确保已执行 `pnpm build`。Windows 下在 JSON 配置中使用正斜杠路径（例如 `d:/Projects/pushme/dist/cli.js`）最为稳妥。

---

## MCP Server 配置与使用指南

通过 MCP（Model Context Protocol）接入后，**Antigravity (AGY) / Claude Code / Cursor 等 AI 助手本身即可作为规划与探索大脑**，全程零截图、无需额外配置外部模型 API Key，直接通过自然语言驱动桌面自动化测试。

### 1. 在 Antigravity (AGY) 中配置

编辑全局 MCP 配置文件 `~/.gemini/config/mcp_config.json`（Windows 默认路径为 `C:\Users\<你的用户名>\.gemini\config\mcp_config.json`），加入 `pushme-tauri`（若已有 `mcpServers` 字段请合并）：

```json
{
  "mcpServers": {
    "pushme-tauri": {
      "command": "node",
      "args": ["d:/Projects/pushme/dist/cli.js"]
    }
  }
}
```

保存后，在 AGY 右上角 **Additional Options (`...`) > MCP Servers** 中确认 `pushme-tauri` 状态为已连接（22 个工具会自动注入新会话）。

### 2. 在 Claude Code / Cursor / Windsurf 等客户端中配置

- **Claude Code（命令行一键添加）**：
  ```bash
  claude mcp add pushme-tauri -- node d:/Projects/pushme/dist/cli.js
  ```
- **Cursor / Windsurf / 通用 Stdio MCP 客户端**（写入对应 `mcp.json` / `mcpServers` 配置）：
  ```json
  {
    "mcpServers": {
      "pushme-tauri": {
        "command": "node",
        "args": ["d:/Projects/pushme/dist/cli.js"]
      }
    }
  }
  ```

### 3. 可选环境变量（`env`）

当通过 AGY / Claude Code / Cursor 由宿主 AI 直接驱动测试时，**无需**设置任何外部 LLM Key；仅当你希望 `flow_replay` / `pushme run` 在无外部宿主 AI 参与时把本地自愈进一步升级为大模型自愈（或运行复杂的 `action: goal` 步骤）时，才可在配置中按需添加 `env`：

```json
{
  "mcpServers": {
    "pushme-tauri": {
      "command": "node",
      "args": ["d:/Projects/pushme/dist/cli.js"],
      "env": {
        "PUSHME_LLM_API_KEY": "sk-...",
        "PUSHME_LLM_BASE_URL": "https://api.openai.com/v1",
        "PUSHME_LLM_MODEL": "gpt-4o-mini"
      }
    }
  }
}
```

> 也自动识别标准环境变量 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `GEMINI_API_KEY`。

### 4. 提供的 22 个 MCP Tools 速查

| 分类 | Tool 名称 | 核心用途 |
| :--- | :--- | :--- |
| **生命周期与跨平台连接** | `app_launch`, `app_connect`, `app_connect_bridge`, `app_close`, `app_status` | 零侵入注入 WebView2 CDP 拉起 `.exe` 或 `pnpm dev`（支持 `sandbox` 与 `backupPaths`），或连接已开启 CDP / `tauri-plugin-pushme` Bridge 的应用 |
| **多窗口控制** | `window_list`, `window_switch` | 列出并切换多 Tauri WebView 窗口 |
| **零截图感知与编辑器** | `ui_snapshot`, `ui_query`, `ui_editor_get`, `ui_diagnostics` | 获取精简语义 UI 树（支持 `diffOnly` / `preferTopLayer`）、按角色/文本/testid 检索、读取 CodeMirror/Monaco 内容、查看 Tauri IPC 追踪与 Console/布局问题 |
| **真实可信操作与等待** | `ui_act`, `ui_wait` | 执行点击、输入、快捷键、`drag_and_drop`、`scroll_until_visible`、`editor_set` 等真实操作（每次自动返回增量 Diff + IPC + 报错） |
| **零侵入 IPC Mock** | `ipc_mock`, `ipc_mock_clear` | 无需改动 Rust 代码，拦截任意 `invoke()` 命令并返回指定数据、错误或延迟 |
| **应用认知与自主探索** | `app_analyze`, `app_explore` | 扫描 Tauri 源码生成 App Map（含 i18n 双向词典与状态导航/弹窗图）；自主安全遍历页面并生成冒烟 YAML |
| **语义工作流** | `flow_export`, `flow_replay` | 导出语义 YAML 流程；回放支持 `${VAR}`、自然语言 `goal` 与默认主动自愈（输出 `.healed.yaml` / `.lock.yaml`） |
| **Windows 原生 UIA** | `os_window_list`, `os_ui_snapshot`, `os_ui_act` | 零截图识别并操作 Win32 文件选择框（`#32770`）、原生系统弹窗与托盘菜单 |

### 5. 自然语言驱动自主探索示例

配置好 MCP 后，你可以直接在对话中对 AI 这样下达指令：

- **自主探索应用并生成冒烟测试**：
  > 「用 pushme 先分析 `d:/projects/cc-switch` 的项目结构，再用 `pnpm dev` 拉起应用自主探索各个页面与弹窗，检查有没有 Tauri IPC 报错、重复请求爆发或布局异常，最后导出一份冒烟测试 YAML。」
- **沙盒模式下的增删改全流程测试**：
  > 「用 pushme 开启沙盒模式（`isolateUserDirs: true`）拉起我的 Tauri 应用，自己探索新建配置、拖拽排序、修改 CodeMirror 配置并保存，每一步确认 IPC 调用正常且没有 Console 报错。」
- **零侵入 `ipc_mock` 异常分支验证**：
  > 「连接正在运行的 Tauri 应用，用 `ipc_mock` 模拟 `list_installed_plugins` 返回报错 `"PLUGIN_CLI_NOT_INSTALLED"`，点击插件页验证前端错误提示和降级状态是否正确，测完清理 Mock。」
- **连接已手动启动的 CDP 或跨平台 Bridge 实例**：
  > 「连接本机 `9222` 端口的 WebView2 CDP（或 `ws://127.0.0.1:19876` 的 `tauri-plugin-pushme` Bridge），先看看当前界面的语义结构，再帮我测一下设置弹窗的保存流程。」

> 手动启动 Windows Tauri 应用开启 CDP 的环境变量示例：
> ```powershell
> $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
> $env:WEBVIEW2_USER_DATA_FOLDER="$env:TEMP\tauri-cdp-profile"
> .\your-tauri-app.exe
> ```

---

## 独立 CLI Runner 常用命令

```bash
# 1. 静态分析项目（含 i18n 词典与状态导航/弹窗图）
node dist/cli.js analyze d:/projects/cc-switch --out ./reports/app-map.json

# 2. 自主探索项目并生成冒烟测试 YAML
node dist/cli.js explore --project d:/projects/cc-switch --command "pnpm dev" --cwd d:/projects/cc-switch --url-includes localhost:3000 --out-flow ./reports/smoke.yaml

# 3. 沙盒隔离 + 主动自愈回放 YAML 用例并生成 HTML Trace 报告
node dist/cli.js run ./examples/cc-switch-smoke.yaml --project d:/projects/cc-switch --sandbox --command "pnpm dev" --cwd d:/projects/cc-switch --url-includes localhost:3000 --report ./reports/smoke.html

# 4. 多视图健康体检 + 基线对比 CI 门禁
node dist/cli.js audit --name "CC Switch" --baseline ./reports/cc-switch-audit.json --fail-on-regression --command "pnpm dev" --cwd d:/projects/cc-switch --url-includes localhost:3000 --views "Codex,MCP,Skills,插件,提示词,会话,授权中心,用量统计,应用,设置" --html ./reports/audit-diff.html
```
