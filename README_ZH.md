<div align="center">

# PushMe

**让 AI 在后台帮你测网页和桌面软件 —— 不用截图，也不抢你的鼠标和焦点。**

支持 **Web 网页 / SPA** · **Electron** · **Tauri** · **Windows / macOS 原生桌面程序**  
既可作为 **MCP Server（28 个工具）** 接入 AI 助手，也可作为 **独立 CLI** 跑自动化回归

[English](./README.md) | 简体中文

[![MCP](https://img.shields.io/badge/MCP-28%20Tools-6E56CF)](https://modelcontextprotocol.io/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4B5563)](#支持哪些应用)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](./LICENSE)

**[快速上手](#快速上手) · [接入 AI 助手（MCP）](#接入-ai-助手mcp) · [常用 CLI 命令](#常用-cli-命令) · [路线图](./roadmap.md)**

</div>

---

## 为什么用 PushMe？

大多数 UI 自动化要么靠**不断截屏让视觉模型看图找按钮**（慢、费钱、还容易点歪），要么靠**抢走你的鼠标、键盘和窗口焦点**（脚本一跑电脑就没法干活）。

PushMe 直接从界面底层读取**结构化控件信息**（`@e1`、`@e2`、按钮文字、输入框的值和状态），**10–25 毫秒**就能完成一次界面感知：

- **不打扰你的日常工作**：Web 全程后台无头运行；Windows 原生程序和系统弹窗可在后台操作，**不会切走你正在敲代码的窗口焦点**；macOS 支持 `AXUIElement` 无障碍后台读取与无焦点模式。
- **省掉 80%+ 大模型 Token**：只传精简文本树（哪怕 1,500 行长列表也稳定压缩在 ~15 KB 以内），每次点击只返回变化部分（Diff）。
- **自动帮你查 UI/UX 和接口毛病**：自动检测按钮重叠、文字被截断、对比度不足（WCAG）、点击热区过小、断图、重复请求爆发与 Console / IPC 报错。
- **复杂控件也能直接用**：内置 `@dnd-kit` 拖拽排序、虚拟列表滚动查找、Radix/shadcn 下拉框、CodeMirror/Monaco 代码编辑器，以及 Windows 原生 `#32770` 文件选择框。
- **界面微调或换语言也能自愈**：按钮改成中英文切换（`Settings` ↔ `设置`）或微调文案时，结合你项目里的源码和多语言词典自动修复定位。

---

## 支持哪些应用？

| 应用类型 | 支持平台 | 目标项目需要改代码吗？ | 连接方式 |
| :--- | :--- | :--- | :--- |
| **Web / SPA 网页** | Windows · macOS · Linux | **不需要** | 自动调起无头 Chrome / Edge（`--url ... --headless`） |
| **Electron 应用** | Windows · macOS · Linux | **不需要** | 自动注入调试端口与隔离环境启动（`--app-type electron`） |
| **Tauri（Windows）** | Windows | **不需要** | 自动附着 WebView2 调试端口（`--command` / `--exe` / `--port`） |
| **Tauri（macOS / Linux）** | macOS · Linux · Windows | **仅 2 行可选代码** | 接入 `tauri-plugin-pushme`（`--bridge ws://127.0.0.1:19876`） |
| **原生桌面软件 & 系统弹窗** | Windows (UIA) · macOS (`AXUIElement`) | **不需要** | 后台直接操控（`--app-type native` 或混合流 `switch_surface`） |

---

## 快速上手

环境要求：**Node.js 20+** 与 **pnpm 10**（仅编译 Tauri Bridge 时需要 Rust 1.77+；macOS 原生辅助驱动需要 Xcode CLI）。

```bash
git clone https://github.com/CCS-HQ/pushme.git
cd pushme
pnpm install
pnpm build

# 一键体检本机环境（浏览器、Windows UIA / macOS 权限、Cargo、ADB）
node dist/cli.js doctor

# 可选：全局注册 `pushme` 命令，以后不用每次敲 node dist/cli.js
pnpm link --global
```

> 修改 `src/` 源码后记得重新运行一次 `pnpm build`。

---

## 接入 AI 助手（MCP）

把 PushMe 注册为 MCP Server 后，你的 AI 编程助手（**Antigravity**、**Claude Code**、**Cursor**、**Windsurf** 等）就能直接读写界面、跑测试并排查 Bug，**不需要额外配置第三方 LLM Key**。

### Antigravity (AGY)

打开 `~/.gemini/config/mcp_config.json`（Windows 路径为 `%USERPROFILE%\.gemini\config\mcp_config.json`），加入：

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

> Windows 路径请用正斜杠；**macOS** 若遇到桌面端找不到 Homebrew Node，请把 `"command"` 填为终端 `which node` 返回的绝对路径（如 `/opt/homebrew/bin/node`）。

### Claude Code

```bash
claude mcp add pushme-tauri -- node /path/to/pushme/dist/cli.js
```

> **实时观察台与回放（MCP 模式默认开启）：** 启动 MCP 服务时默认在 `http://127.0.0.1:19888` 提供零截图实时观察台与时间轴回放（若端口已被另一个 PushMe Hub 占用会自动接入同一 Swarm Hub，或自动回退空闲端口）。可通过 `PUSHME_LIVE_PORT=<port>` 指定端口或 `PUSHME_LIVE=false` 关闭。

### MCP 工具清单（28 Tools）

> 内置 **28 个工具**（下文同义简称：**28 个工具**）。

| 分类 | 工具名称 | 作用说明 |
| :--- | :--- | :--- |
| **启动、连接与种子** | `app_launch`, `app_connect`, `app_connect_bridge`, `app_close`, `app_status`, `session_seed` | 启动 Web / Electron / Tauri / 原生桌面应用（支持独立沙盒与数据自动备份还原），附着运行中窗口，或保存/恢复 Auth/Session 登录态种子 |
| **多窗口 / 跨端切换** | `window_list`, `window_switch` | 列出并在多个 WebView 窗口与原生桌面窗口之间自由切换 |
| **读取界面与诊断** | `ui_snapshot`, `ui_query`, `ui_editor_get`, `ui_diagnostics` | 获取精简界面树（`@e1..@eN`）、搜索控件、读取编辑器内容，查看接口/IPC、控制台报错、CWV/内存性能及韧性健康度 |
| **UI/UX 与 WCAG 2.2 体检** | `ui_inspect`, `ui_ux_audit`, `ui_viewport`, `ui_screenshot` | 检查样式/对齐/对比度与悬停聚焦变化、输出 UX 评分与深度 WCAG 2.2 AA（Tab 导航、焦点陷阱、减弱动效、高对比度）、切换视口/主题、按需截图 |
| **交互与智能等待** | `ui_act`, `ui_wait` | 点击、输入、快捷键、浏览器导航（`navigate`/`go_back`/`reload`）、零弹窗 `upload_file`、拖拽排序、滚动查找、写编辑器，以及面向 `<canvas>`/自绘控件的坐标兜底（`click_point`/`drag_point`） |
| **零侵入接口 Mock 与混沌注入** | `ipc_mock`, `ipc_mock_clear` | 动态拦截 Tauri/Electron IPC 或网页请求，模拟返回数据、故障注入（断网、慢网 3G、HTTP 500、超时、空态/大列表）与韧性检测 |
| **源码认知与自主探索** | `app_analyze`, `intent_plan`, `app_explore` | 扫描源码、按测试意图裁剪最小操作范围并支持早停、同构列表聚类去重，结合页面元素动态决定内钻深度 |
| **用例导出与防掩盖自愈回放** | `flow_export`, `flow_replay` | 把操作轨迹导出成 YAML 或标准 Playwright `.spec.ts`，回放时支持 Heal-as-Diff 风险分级审查 |
| **系统原生窗口直连** | `os_window_list`, `os_ui_snapshot`, `os_ui_act` | 直接读取并操作 Windows/macOS 原生窗体、托盘与 `#32770` 文件选择框 |

### 自然语言指令示例

- **自动摸底并生成冒烟测试**：
  > 用 pushme 分析 `/path/to/app`，在沙盒模式下启动应用，挨个点一遍侧边栏和弹窗，看看有没有布局重叠或接口报错，最后导出一份 YAML 冒烟测试。
- **不污染本地配置测试增删改**：
  > 用 pushme 开启 `isolateUserDirs: true` 启动软件，测试新建一条配置、拖拽排序并保存，测完关闭还原。
- **网页/桌面混合测试系统文件框**：
  > 点页面上的“导入文件”按钮，用 pushme 切换到系统文件选择框并在后台填入示例文件路径、点击打开，全程不要抢我当前窗口焦点，最后验证页面成功导入。

<details>
<summary><b>可选进阶：macOS / Linux Tauri Bridge 接入与离线 CLI 自愈配置</b></summary>

#### 1. `tauri-plugin-pushme`（仅 macOS / Linux 下测试 Tauri 应用需要）
在目标应用的 `src-tauri/Cargo.toml` 加一个仅测试时启用的 feature（无需修改 `capabilities/*.json`）：

```toml
[features]
pushme-test = ["dep:tauri-plugin-pushme"]

[dependencies]
tauri-plugin-pushme = { path = "/path/to/pushme/crates/tauri-plugin-pushme", optional = true }
```

在 `src-tauri/src/lib.rs` 注册：
```rust
#[cfg(feature = "pushme-test")]
{
    builder = builder.plugin(tauri_plugin_pushme::init());
}
```

带 feature 启动并附着：`pnpm tauri dev -- --features pushme-test`，再用 `--bridge ws://127.0.0.1:19876` 连接。

#### 2. 脱离 AI 客户端单独跑 CLI 时的外部 LLM 环境变量（可选）
仅当需要独立 `pushme run` 在本地词典自愈失败后进一步升级大模型修复时配置：
设置 `PUSHME_LLM_API_KEY`（或 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`），以及可选的 `PUSHME_LLM_BASE_URL`、`PUSHME_LLM_MODEL`。

</details>

---

## 常用 CLI 命令

> 如果没有执行 `pnpm link --global`，把下面命令开头的 `pushme` 换成 `node /path/to/pushme/dist/cli.js` 即可。

```bash
# 1. 检查本地环境（浏览器、Windows UIA / macOS 权限、Cargo、ADB）
pushme doctor

# 2. 按测试意图规划最小操作范围，或以动态内钻深度探索应用（Web / Electron / Tauri）
pushme plan --intent "验证代理设置" --project /path/to/app --changed "src/pages/ProxySettings.tsx"
pushme explore --project /path/to/app --intent "验证设置模块" --depth-mode auto --command "pnpm tauri dev" --cwd /path/to/app --app-type auto --out-flow ./reports/smoke.yaml

# 3. 用无头浏览器跑网页测试，并生成 HTML 报告
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --project /path/to/web-app --report ./reports/smoke.html

# 4. 在干净沙盒中跑桌面应用测试（自动备份恢复用户数据）
pushme run ./examples/cc-switch-smoke.yaml --exe /path/to/app.exe --sandbox --report ./reports/desktop.html

# 5. 不抢焦点附着原生桌面窗口（Win32 UIA / macOS AX）跑测试
pushme run ./examples/hybrid-native-smoke.yaml --app-type native --window-title "Settings" --report ./reports/native.html

# 6. 多页面健康审计 + 基线回归检查（超出基线返回非 0 退出码）
pushme audit --name "My App" --views "首页,设置" --bridge ws://127.0.0.1:19876 --baseline ./reports/baseline.json --fail-on-regression --html ./reports/audit.html

# 7. 零截图实时观察台与多 Agent Swarm Cursors（支持离线回放导出）
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --live 19888 --live-export ./reports/replay.html
pushme live --port 19888
pushme run ./examples/web-smoke.yaml --url http://localhost:3000 --headless --live-hub ws://127.0.0.1:19888 --agent-id worker-1 --agent-label "Worker 1"
```

示例 YAML 模板都在 [`examples/`](./examples/) 目录：[`web-smoke.yaml`](./examples/web-smoke.yaml)、[`cc-switch-smoke.yaml`](./examples/cc-switch-smoke.yaml)、[`hybrid-native-smoke.yaml`](./examples/hybrid-native-smoke.yaml)。

---

## 目录结构与开发命令

```text
pushme/
├── src/
│   ├── drivers/      # 统一 SurfaceDriver：Web CDP/Bridge、Windows UIA、macOS AX
│   ├── os/           # 温热常驻 Windows UIA Worker 与无抢焦点 Win32 快速通道
│   ├── cdp/          # 浏览器 / Electron / Tauri WebView2 启动与 CDP 客户端
│   ├── bridge/       # 跨平台 tauri-plugin-pushme WebSocket 客户端
│   ├── probe/        # 页面内语义树、10 维布局审计与网络/IPC 拦截探针
│   ├── session/      # Web + Native 混合会话调度、录制与能力边界检查
│   ├── analyzer/     # 项目源码分析器（路由、后端命令、i18n 双向词典）
│   ├── flow/ & ai/   # YAML 测试引擎、主动自愈与自主探索器
│   ├── audit/        # 多视图健康审计与基线对比门禁
│   ├── sandbox/      # 测试沙盒目录隔离与宿主文件备份还原
│   ├── doctor/       # `pushme doctor` 环境自检
│   ├── mcp/          # MCP Server（27 个工具）
│   ├── live/         # 零截图实时浏览器观察台、Swarm Cursors 与时间轴回放
│   └── report/       # 零截图 HTML / Markdown / JSON 报告生成
├── crates/
│   ├── tauri-plugin-pushme/  # macOS/Linux/Windows 通用 Tauri Bridge 插件
│   └── pushme-macos-ax/      # macOS 原生 AXUIElement 助手
├── examples/         # 可直接运行的 YAML 示例
└── tests/            # 单测、契约门禁与真实端到端测试
```

```bash
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 编译生成 dist/
pnpm test         # 运行全部单测、契约校验与 E2E 测试
```

---

## 更多文档与开源协议

- [路线图 Roadmap](./roadmap.md) — 多平台架构设计与里程碑进度（M1 / M2 已完成，M3 规划中）
- [CI 集成指南](./docs/ci-integration.md) — 流水线集成与基线回归门禁参考
- [更新日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md)
- [MIT License](./LICENSE) © CCS-HQ
