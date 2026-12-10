# PushMe Roadmap: 跨平台零截图语义操控与 UI/UX 审计平台

> **愿景定位**：**Zero-Screenshot, Zero-Focus-Stealing Semantic Computer-Use & UI/UX Engine for Coding Agents**  
> 将 PushMe 从“Tauri 专用测试工具”升维为面向 **Web / Electron / Tauri / Windows & macOS 原生桌面 / Android & iOS 模拟器** 的通用 AI-Native 语义感官与工程验收引擎。

---

## 一、战略定位与竞争差异

当前 AI 驱动界面交互与验收的两大主流方案存在明显短板，PushMe v2 瞄准其间的空白带：

| 维度 | Playwright / Browser-Use | 截图流 Computer Use（VLM） | **PushMe v2（目标形态）** |
| :--- | :--- | :--- | :--- |
| **覆盖范围** | 仅浏览器 Web | 任意桌面屏幕 | **Web + Electron + Tauri + Win/Mac 原生 App + iOS/Android 模拟器** |
| **感知原理** | DOM / 截图 | 全屏像素截图 + 视觉模型 | **统一零截图语义树（`@e1~@eN`）+ 按需局部截图** |
| **速度与 Token** | 中等 | 慢（2–5s/步）、极高消耗 | **~10ms 语义快照、Token 消耗降低 80%+** |
| **焦点与打断** | 仅 Web 支持 Headless | **霸占鼠标/键盘/窗口焦点** | **后台静默操控**（Headless CDP / Bridge Silent Mode / UIA `InvokePattern` / macOS `AXPress`） |
| **工程验收能力** | 偏交互点击回放 | 依赖视觉模型主观判断 | **10 维确定性 UX 体检 + 静态代码零 Token 自愈 + IPC/HTTP Mock + CI 基线回归门禁** |

---

## 二、目标架构（复用 ~85% 核心引擎，解耦底层驱动）

当前仓库中已具备 `PageTransport`（`src/cdp/transport.ts`）、macOS 静默模式（`crates/tauri-plugin-pushme`）、9ms 温热 Windows MTA UIA Worker（`src/os/windows-uia.ts`）及 `tests/repo-contracts.test.ts` 契约门禁。强 Tauri 耦合仅集中在 `src/cdp/launcher.ts`、`src/probe/probe-script.ts`（IPC Hook）、`src/analyzer/tauri-analyzer.ts` 与独立的 `src/os/windows-uia.ts`。

```mermaid
flowchart TB
  subgraph Clients["统一入口（严格控制 ~22–28 精简工具，绝不按平台膨胀）"]
    MCP["MCP Server (src/mcp/server.ts)"]
    CLI["CLI Runner (analyze / explore / run / audit)"]
  end

  subgraph Core["平台无关核心引擎（完全复用）"]
    SM["SessionManager (src/session/session-manager.ts)"]
    FLOW["Flow Engine + Auto-Healer + Explorer"]
    AUDIT["UI/UX 10维审计 + Baseline Diff + HTML Report"]
    SANDBOX["Sandbox Manager"]
  end

  subgraph Abstractions["新增 3 个核心解耦接口"]
    SD["SurfaceDriver (统一语义树 / 交互 / 等待 / 诊断)"]
    INT["RuntimeInterceptor (IPC / HTTP / WS 追踪与 Mock)"]
    PA["ProjectAnalyzer (静态路由 / 命令 / i18n 认知)"]
  end

  subgraph Drivers["可插拔驱动矩阵"]
    D1["Web / Chromium CDP Driver"]
    D2["Electron Driver (CDP + 可选 Preload IPC)"]
    D3["Tauri Driver (WebView2 CDP + tauri-plugin-pushme)"]
    D4["Native Desktop Driver (Win UIA / macOS AX / Linux AT-SPI)"]
    D5["Mobile Driver (Android ADB / iOS Simulator)"]
  end

  Clients --> Core --> Abstractions --> Drivers
```

### 核心抽象设计

1. **`PageTransport` 升格为 `SurfaceDriver`（`src/drivers/types.ts`）**
   - **`SurfaceDriver`**（统一顶层契约）：提供 `snapshot(opts)`、`act(req)`、`inspect(target)`、`screenshot(opts)`、`listSurfaces()`、`switchSurface(id)`，并显式声明 `capabilities: SurfaceCapabilities`（是否支持 CSS 盒模型、网络 Mock、视口/深浅色切换等）。
   - **`WebSurfaceDriver`**：复用现有 `CdpClient` + `BridgeClient` + `PROBE_SCRIPT`，服务 Web / Electron / Tauri / Wails / CEF。
   - **`NativeSurfaceDriver`**：直接输出同一格式的 `RawUiSnapshot`（`@e1~@eN` + `role/name/state/bounds`），无缝复用 `snapshot-formatter`、`flow-engine`、`auto-healer`、`html-report` 与 `baseline-diff`。

2. **统一 `RuntimeInterceptor`（泛化 `ipc_mock`）**
   - 将 `src/probe/probe-script.ts` 内的 `__TAURI_INTERNALS__.invoke` 拦截拆为可组合拦截器：`tauri-ipc`、`electron-ipc`、`web-network`（`fetch` / `XHR`）。
   - 保持现有 `ipc_mock` / `ipc_mock_clear` 工具向后兼容，扩展 `transport?: 'auto' | 'tauri' | 'electron' | 'fetch'`。

3. **可插拔 `ProjectAnalyzer` 注册表（拆分 `src/analyzer/`）**
   - 抽出与 Tauri 无关的 `common.ts`（前端路由、弹窗拓扑、`locales/*.json` 双向 i18n 词典扫描）。
   - 拆分 `tauri-analyzer.ts`（Rust `#[tauri::command]`）、`electron-analyzer.ts`（`ipcMain.handle` / `preload`）、`web-analyzer.ts`（Next.js / Vite / React Router / Vue Router）。
   - 统一入口 `analyzeProject(root)` 自动识别项目类型并输出标准 `AppMap`。

---

## 三、分阶段里程碑规划

### M1（第 1–2 周）：零成本破圈 — Web / SPA / Electron / 任意 CDP 应用

- **多目标启动器（扩展 `src/cdp/launcher.ts`）**：
  - 支持 `targetKind: 'auto' | 'tauri' | 'electron' | 'web' | 'cdp'`。
  - `web` 模式自动探测本机 Chrome / Edge / Chromium，默认以 `--headless=new` 后台无头连接 `--url`。
  - `electron` 模式自动注入 `--remote-debugging-port` 与隔离 `--user-data-dir`，过滤 DevTools 干扰窗口。
- **网络与 Electron IPC 探测（扩展 `src/probe/probe-script.ts`）**：
  - 增加 `fetch` / `XHR` 旁路采集、耗时统计、重复请求爆发检测与 Mock 拦截；10 维 `ui_ux_audit` 和 `ui_viewport` 零修改直接复用。
- **通用项目分析器（拆分 `src/analyzer/`）**：
  - 让 `pushme analyze` 可直接分析 `CCS-HQ/kaneo` 等纯 Web 与 Electron 仓库。
- **CLI & MCP 参数扩展**：
  - 新增 `--url`、`--app-type web|electron|tauri`、`--headless` 参数；不增加额外 MCP 工具数量。
- **阶段验收**：在不修改目标项目源码的前提下，对真实 Web 应用（如 `CCS-HQ/kaneo`）与 Electron 应用完整跑通 `analyze → explore → run → audit --fail-on-regression`。

### M2（第 3–6 周）：核心护城河 — 跨平台“不抢焦点”原生桌面语义驱动（Windows + macOS）

- **落地 `SurfaceDriver` 并在 `SessionManager` 统一调度**：
  - 将 `src/os/windows-uia.ts` 接入 `SessionManager` 驱动矩阵，同时保留 `os_*` 工具向后兼容。
- **Windows 原生驱动（`WindowsNativeDriver`）**：
  - 复用现有 MTA 温热 Worker + `CacheRequest`（~9ms 响应）。
  - 交互优先采用无焦点 UIA Pattern：`InvokePattern.Invoke()`、`ValuePattern.SetValue()`、`TogglePattern.Toggle()`、`SelectionItemPattern.Select()`，避免窗口激活与焦点抢占；补充原生控件几何越界/重叠/无障碍命名审计。
- **macOS 原生 `AXUIElement` 温热驱动（`crates/pushme-macos-ax/` 或 Swift Helper）**：
  - 常驻 stdio JSON-RPC Worker，基于 `CGWindowListCopyWindowInfo` 与 `AXUIElement` 提取精简 `@e1~@eN` 语义树（15–40ms）。
  - 通过 `kAXPressAction` / `kAXValueAttribute` 实现不移动鼠标、不切前景焦点的后台操控；检测 `AXIsProcessTrusted()` 并提供清晰授权提示。
- **Hybrid 混合协同**：
  - 支持在同一个 YAML Flow 中无缝穿插 WebView 与原生弹窗（如 `#32770`、`NSSavePanel`、系统托盘菜单）步骤。
- **阶段验收**：在 Windows 与 macOS 上边在 IDE 正常编码，边让 PushMe 在后台零焦点抢占、零截图完成原生应用表单填写、按钮触发与断言。

### M3（第 7–11 周）：移动端 AI Coding 闭环 — Android & iOS 模拟器驱动

- **Android 驱动（`AndroidDriver`）**：
  - 零侵入基于 `adb exec-out uiautomator dump /dev/tty` 解析 `@e1~@eN` 语义树，`adb shell input` 执行交互，`pm clear` 实现沙盒重置；可选轻量 Instrumentation Bridge 将快照延时压至 `<30ms`。
  - 复用 `app-auditor` 扩展移动端 UX 规则（触控热区 `<48dp`、安全区遮挡、截断、深浅色切换）。
- **iOS Simulator 驱动（`IosSimulatorDriver`，macOS）**：
  - 基于 `xcrun simctl` 管理模拟器生命周期、深浅色外观与按需截图；优先通过 M2 的 macOS `AXUIElement` 零侵入读取 Simulator 无障碍树，复杂场景可选 XCTest/SwiftUI Bridge。
- **阶段验收**：使用同一套 YAML Flow 与 MCP 工具跑通 Flutter / React Native 示例在 Android 与 iOS 模拟器上的交互与 UX 审计。

### M4（第 12 周+）：多包分发、契约门禁与生态推广

- **渐进式 Monorepo 拆分（保持向后兼容）**：
  - `pushme`（核心 CLI + MCP Server + Web/Electron/Tauri 驱动，支持 `npx pushme`）
  - `@pushme/driver-native-win` / `@pushme/driver-native-macos`（按平台 `optionalDependencies` 下发）
  - `@pushme/driver-mobile`（Android/iOS 驱动）
  - `tauri-plugin-pushme`（crates.io）与 `pushme-tauri-mcp`（兼容 re-export 薄包装）
- **严控工具规模**：扩展 `tests/repo-contracts.test.ts`，在 CI 强制校验 MCP 工具总量控制在 **22–28 个以内**、Schema 与中英文文档一致。
- **公开对比基准（Benchmark）**：建设 PushMe vs Playwright MCP vs 截图流 Computer Use 公开对比库（耗时、Token 消耗、后台不抢焦点多任务实测演示）。

---

## 四、关键技术风险与规避策略

| 风险点 | 根因 | 规避策略 |
| :--- | :--- | :--- |
| **Web 与原生能力不对称** | 原生控件缺少 CSS `computedStyle`、`fetch` 与 DOM | 在 `SurfaceDriver` 显式声明 `capabilities`，`ui_inspect` 与 `ui_ux_audit` 按能力优雅降级（Web 跑 10 维完整 CSS+WCAG，原生跑几何/对齐/遮挡/无障碍子集） |
| **Electron `contextIsolation: true`** | 页面 `window` 无法直接读取 `ipcRenderer` | M1 默认走零侵入 CDP + 网络拦截；需要 Electron IPC Mock 时提供 2 行可选 `preload` helper |
| **macOS 辅助功能权限与本地环境差异** | 未授权 `AXIsProcessTrusted` 或缺失 Chrome/ADB/`simctl` | 提供 `pushme doctor` 自检命令，启动前一次性诊断依赖、权限与桥接端口状态并给出修复建议 |
| **跨多端演进导致文档/工具漂移** | 驱动与参数增多后文档易过期 | 依托 `tests/repo-contracts.test.ts` 在 CI 自动校验证书/清单/工具数/文档一致性 |

---

## 五、近期行动清单：M1-Slice 1（3–5 天最小可交付切片）

在重构为多包 Monorepo 之前，先在现有 `pushme` 仓库内完成第一刀验证：

- [ ] 在 `src/cdp/launcher.ts` 新增 `launchWebTarget(url, headless)` 与 `launchElectronApp(command/exe)`（复用现有 `CdpClient`，零新增外部依赖）
- [ ] 在 `src/probe/probe-script.ts` 增加 `fetch` / `XHR` 请求记录与 Mock 拦截（复用现有 `ipc_mock` 与重复请求爆发诊断管线）
- [ ] 拆分 `src/analyzer/` 抽出通用前端路由与 i18n 分析器，使 `pushme analyze` 支持纯 Web 与 Electron 仓库
- [ ] 新增 `examples/web-smoke.yaml` 与一条真实 Headless Chromium E2E 测试，跑通 `pushme audit --url http://localhost:... --fail-on-regression`
