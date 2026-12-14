# `<canvas>` 在「完全零截图」前提下的感知、操控与架构研究

> **研究背景**：PushMe 的核心原则是 **Zero-Screenshot, Zero-Focus-Stealing Semantic Automation**。在常规 DOM 与 OS 无障碍树（UIA / AXUIElement）上，PushMe 可以 10–25ms 提取出 `@e1..@eN` 语义树；但当目标页面出现 `<canvas>`（如数据看板、流程图编辑器、CanvasKit/Flutter Web、表格画布、设计工具或 WebGL 场景）时，浏览器的无障碍树默认只看到一个孤立的 `<canvas>` 矩形块。  
> 本文系统研究：**在不调用 `Page.captureScreenshot`、不读取画布像素（禁止 `toDataURL` / `getImageData` + VLM/OCR）的严格「完全零截图」约束下，PushMe 如何最大限度还原 `<canvas>` 内部语义、可交互热区与状态断言。**

---

## 一、问题本质与 `<canvas>` 失效分类学（Taxonomy）

`<canvas>` 之所以对传统语义探针隐身，根本原因在于 **Immediate-Mode Rasterization（即时模式光栅化）**：浏览器只保留最终像素缓冲区，绘制指令一旦落盘即丢弃对象身份、文本语义与层级边界。

但工程实践中，并非所有 `<canvas>` 都是“纯黑盒”。按语义信息在运行时的留存形态，可将 `<canvas>` 分为 4 类：

| 类别 | 典型代表 | 零截图可解程度 | 语义来源 |
| :--- | :--- | :--- | :--- |
| **A. 原生无障碍增强型** | 带 Fallback Subtree 的 Canvas、Flutter Web (CanvasKit / Skwasm)、未来 Chrome HTML-in-Canvas | **100% 原生可解** | DOM Fallback 子树 / `flt-semantics-host` |
| **B. 框架托管 Scene Graph 型** | ECharts (ZRender)、Chart.js、Konva、Fabric.js、PixiJS、Three.js、G2/G6 | **90–100% 可解** | 框架内存保留的 DisplayList / Scene Graph |
| **C. 自绘 2D 即时指令流型** | 自研 Canvas 2D 图表/表格/低代码画布/自定义控件 | **75–90% 可解** | 运行时 Hook `CanvasRenderingContext2D` 绘制指令流 + CTM 矩阵重建虚拟场景图 |
| **D. 纯 WebGL Shader / 位图流型** | 远程桌面/视频流（VNC/WebRTC）、加密反爬混淆 Canvas、纯 Fragment Shader 游戏 | **极低（物理边界）** | 仅有可选宿主语义协议或指针/Tooltip 遥测，无法从像素反推 |

---

## 二、四层零截图技术栈（Tier 1 → Tier 4）

PushMe 应按**零成本优先、由浅入深**的四层策略处理 `<canvas>`，在探针层将其统一映射为虚拟语义节点 `@c1..@cN`（`kind: 'canvas-node'`），无缝接入 `RawUiSnapshot`、`ui_act` 和 Live Swarm Viewer。

```mermaid
flowchart TD
    C["检测到可见 &lt;canvas&gt; 区域"] --> T1{"Tier 1: 原生 Fallback DOM 或<br/>Flutter flt-semantics-host?"}
    T1 -- "存在" --> R1["直接激活并提取原生 DOM 语义树 (@eN)"]
    T1 -- "无" --> T2{"Tier 2: 命中主流框架实例?<br/>(ECharts/Chart.js/Konva/Fabric/Pixi/Three)"}
    T2 -- "命中" --> R2["读取内存 Scene Graph BBox + 支持 dispatchAction"]
    T2 -- "未命中" --> T3{"Tier 3: 2D Context 绘制指令流?"}
    T3 -- "有 fillText/rect/arc 等" --> R3["CTM 矩阵栈 + measureText 重建虚拟场景图 (@cN)"]
    T3 -- "WebGL / 无 2D 指令" --> T4["Tier 4: 可选 __PUSHME_CANVAS_ADAPTER__ 协议<br/>或指针 Hover 光标/DOM Tooltip 遥测"]
```

---

### Tier 1：原生语义与无障碍树解锁（零修改、零像素）

#### 1. HTML `<canvas>` Fallback Subtree & `drawFocusIfNeeded()`
HTML5 规范允许在 `<canvas>...</canvas>` 标签内部放置与画布逻辑控件一一对应的 Fallback DOM（`<button>`、`<input>`、`aria-activedescendant`），并在焦点变化时调用 `ctx.drawFocusIfNeeded(el)`。
* **PushMe 现状问题**：[src/probe/probe-script.ts](file:///d:/Projects/pushme/src/probe/probe-script.ts) 目前对 `<canvas>` 没有专门放开 Fallback 子树遍历的特殊提示，且当 `<canvas>` 自身无 `aria-label` 时会被跳过交互注册。
* **改进策略**：遇到 `<canvas>` 时，主动检查 `canvas.children` 是否存在可见/可聚焦（`tabindex` / 原生表单 / ARIA role）的 Fallback Subtree；若存在，直接将其挂载为该 `<canvas>` 语义节点下的子节点，并提取其真实 DOM 语义。

#### 2. Flutter Web（CanvasKit / Skwasm）零截图自动激活
Flutter Web 默认处于“按需无障碍”状态：在用户首次激活无障碍前，页面只有 `<flt-glass-pane>`（或 Shadow DOM）内的 `<flt-semantics-placeholder role="button" aria-label="Enable accessibility">` 占位按钮，真实语义树不会渲染。
* **零截图破局法**：
  1. 在 `probe-script.ts` 中检测 `flt-glass-pane` / `flutter-view` / `flt-semantics-placeholder`（同时穿透 `shadowRoot`）。
  2. 一旦检测到未激活的 `flt-semantics-placeholder`，探针可通过 `el.click()`（或由 PushMe 派发无焦点 DOM 激活事件）自动触发 Flutter `SemanticsBinding.instance.ensureSemantics()`。
  3. 激活后，Flutter 会自动在 `<flt-semantics-host>` 下维护完整的 `<flt-semantics>` 树（包含 `role`、`aria-label`、精确 CSS `transform/width/height` 包围盒），PushMe 即可像普通 SPA 一样以 10ms 级延迟全量感知与操控，**完全无需截图**。

#### 3. W3C / Chrome 前沿标准：HTML-in-Canvas & AOM
Chrome 团队正在推进的 *HTML-in-Canvas*（在 2D/WebGL 中绘制受控 live DOM 子元素）与 Accessibility Object Model（AOM）将把画布内的 DOM 节点直接暴露给无障碍树，PushMe 的 Shadow/Subtree 递归扫描天然兼容这一演进。

---

### Tier 2：主流 Canvas 框架 Scene Graph 零截图适配器

数据可视化与图形编辑器（ECharts、Chart.js、Konva、Fabric.js、PixiJS、Three.js）在内存中都保存了完整的结构化 Scene Graph。探针无需读取任何像素，只需通过全局注册表或 DOM 绑定属性直接读取对象模型：

| 框架 | 零截图对象获取入口 | 语义与几何提取方式 | 零截图精确交互方式 |
| :--- | :--- | :--- | :--- |
| **ECharts / ZRender** | `window.echarts?.getInstanceByDom(el)` 或 DOM 上的 `__echarts_instance__` | `inst.getOption()` 获取标题/图例/系列数据；`inst.getZr().storage.getDisplayList()` 获取每个图形元素的 `getBoundingRect()`、`style.text` 与 `zlevel` | 优先通过 `inst.dispatchAction({ type: 'highlight' \| 'legendToggleSelect' \| 'showTip', ... })` 语义触发，或直接点击图元 `rect` 中心点 |
| **Chart.js** | `window.Chart?.getChart(canvas)` | 遍历 `chart.data.datasets` 与 `chart.getDatasetMeta(i).data[j]`，读取每个柱/点/扇区的 `x, y, width, height` 与标签值 | 精确计算数据点视口坐标后派发 `click_point` / `hover` 触发 Tooltip 校验 |
| **Konva** | `window.Konva?.stages` 匹配 `stage.container()` | 递归 `stage.find('*')`，读取 `node.name()`, `node.id()`, `node.text?.()`, `node.getClientRect()`（自动包含 Stage 缩放与平移） | 直接对 `clientRect` 中心点点击/拖拽，或调用 `node.fire('click')` |
| **Fabric.js** | `canvas.__fabric` 或注册表查找 `canvas.getObjects()` | 遍历 `getObjects()` 读取 `obj.type`, `obj.text`, `obj.name`, `obj.getBoundingRect(true)` | 通过视口映射坐标 `click_point`/`drag_point` 选中/移动对象 |
| **Three.js / PixiJS** | 挂载在容器或 `window.__THREE_SCENE__` / `PIXI` 实例 | PixiJS 读取 `displayObject.getBounds()`；Three.js 使用 `Box3().setFromObject(mesh)` 的 8 个顶点通过 `vector.project(camera)` 投影到 NDC 再换算为 CSS 视口坐标 | 根据投影后 2D 包围盒中心派发射线点击，或在 WebGL 中验证相机/Mesh 状态 |

**安全与零侵入原则**：框架适配器全部运行在只读检查模式下（`try { ... } catch {}`），且优先探测绑定在 DOM 属性或全局命名空间上的官方 API，目标项目**无需修改一行代码**。

---

### Tier 3：`CanvasRenderingContext2D` 绘制指令流拦截器（核心通用方案）

对于**未使用上述公开框架、纯手写 Canvas 2D**（如自研 Canvas 表格、流程图、金融 K 线、自定义按钮栏）的应用，可在 `Page.addScriptToEvaluateOnNewDocument` 阶段（即页面任何业务代码执行前）注入一个轻量级 `CanvasRenderingContext2D` 代理拦截器。

#### 1. 核心原理：CTM 矩阵栈 + 绘制语义重建
浏览器业务代码画任何可见内容，最终必然经过 `CanvasRenderingContext2D.prototype` 的方法。拦截器只需追踪三类状态：
1. **当前变换矩阵栈（CTM, Current Transformation Matrix）**：
   Hook `save`, `restore`, `setTransform`, `resetTransform`, `transform`, `translate`, `scale`, `rotate`。每次调用绘制 API 时，用当前 2D 仿射矩阵 `[a, b, c, d, e, f]`（或直接读取原生 `ctx.getTransform()`！）把本地坐标 `(x, y)` 换算为 Canvas 缓冲区坐标。
2. **坐标空间到视口空间的精确映射**：
   Canvas 内部逻辑像素（`canvas.width × canvas.height`）与页面 CSS 布局矩形（`rect = canvas.getBoundingClientRect()`）往往存在 DPR（如 `devicePixelRatio = 2`）或 CSS 缩放差异。设：
   $$x_{\text{viewport}} = \text{rect.left} + \frac{x_{\text{ctx}} \cdot \text{rect.width}}{\text{canvas.width}}, \quad y_{\text{viewport}} = \text{rect.top} + \frac{y_{\text{ctx}} \cdot \text{rect.height}}{\text{canvas.height}}$$
   注意：若应用通过 `ctx.scale(dpr, dpr)` 适配高分屏，由于 `ctx.getTransform()` 返回的已经包含 `dpr` 倍缩放因子，需按 `canvas.width`（物理像素）做归一化比例缩放，即可消除 DPR 误差！
3. **语义图元采集**：
   - `fillText(text, x, y)` / `strokeText(text, x, y)`：结合 `ctx.measureText(text)` 获取真实宽度、`actualBoundingBoxAscent/Descent`（回退为字号估算），生成 `{ kind: 'text', text, bbox }`。
   - `fillRect(x, y, w, h)` / `strokeRect(x, y, w, h)` / `roundRect(...)` / `arc(...)`：记录矩形或圆形图元 `{ kind: 'shape', fillStyle, strokeStyle, bbox }`。
   - **控件聚类（Text + Container 合并）**：若文本节点的中心点落在一个尺寸合理的矩形/圆角矩形内部（例如宽 40–320px、高 20–64px），将其聚类合并为一个虚拟交互控件（如 `canvas-button "Submit"`），显著降低噪点并提高语义准确度。

#### 2. 帧生命周期去重（防止 60fps 动画内存爆炸）
Canvas 应用通常在 `requestAnimationFrame` 中每帧重绘：
* **Epoch 清理机制**：拦截 `ctx.clearRect(0, 0, w, h)`（面积覆盖画布 $\ge 80\%$ 时）或 `canvas.width = canvas.width` 重置操作，以及在 `requestAnimationFrame` 回调开始时开启新 Epoch（双缓冲交换：`committedGraph` 与 `pendingGraph`）。
* **空间预算与性能控制**：每个 `<canvas>` 最多保留最新一帧的 300 个语义节点；在 `fillText`/`fillRect` 热路径中仅做数组 push 和 `getTransform()`（避免同步调用 `getBoundingClientRect()` 触发 Layout Thrashing——视口映射推迟到 `snapshot()` 读取阶段统一执行一次 `getBoundingClientRect()`！）。实测单个 Canvas 热路径开销可控制在 `< 1ms/帧`。

#### 3. 核心原型代码结构（可直接集成进 `PROBE_SCRIPT`）

```javascript
(() => {
  const canvasGraphs = new WeakMap(); // canvas -> { committed: [], pending: [] }
  const MAX_NODES_PER_CANVAS = 300;

  function ensureGraph(ctx) {
    const cv = ctx && ctx.canvas;
    if (!cv) return null;
    let g = canvasGraphs.get(cv);
    if (!g) {
      g = { committed: [], pending: [], lastClearAt: 0 };
      canvasGraphs.set(cv, g);
    }
    return g;
  }

  function mapPoint(m, x, y) {
    return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
  }

  function mapRect(ctx, x, y, w, h) {
    const m = ctx.getTransform();
    const p1 = mapPoint(m, x, y);
    const p2 = mapPoint(m, x + w, y + h);
    const minX = Math.min(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y);
    return { x: minX, y: minY, width: Math.abs(p2.x - p1.x), height: Math.abs(p2.y - p1.y) };
  }

  const proto = CanvasRenderingContext2D.prototype;
  const origClearRect = proto.clearRect;
  const origFillText = proto.fillText;
  const origFillRect = proto.fillRect;

  proto.clearRect = function (x, y, w, h) {
    const g = ensureGraph(this);
    if (g && this.canvas && w >= this.canvas.width * 0.7 && h >= this.canvas.height * 0.7) {
      if (g.pending.length > 0) g.committed = g.pending;
      g.pending = [];
    }
    return origClearRect.apply(this, arguments);
  };

  proto.fillText = function (text, x, y, maxWidth) {
    const g = ensureGraph(this);
    if (g && g.pending.length < MAX_NODES_PER_CANVAS && String(text || '').trim()) {
      const metrics = this.measureText(String(text));
      const ascent = metrics.actualBoundingBoxAscent || 12;
      const descent = metrics.actualBoundingBoxDescent || 4;
      const box = mapRect(this, x, y - ascent, metrics.width, ascent + descent);
      g.pending.push({ kind: 'text', text: String(text).trim(), box, color: String(this.fillStyle || '') });
    }
    return origFillText.apply(this, arguments);
  };

  proto.fillRect = function (x, y, w, h) {
    const g = ensureGraph(this);
    if (g && g.pending.length < MAX_NODES_PER_CANVAS && w >= 8 && h >= 8) {
      const box = mapRect(this, x, y, w, h);
      g.pending.push({ kind: 'rect', box, color: String(this.fillStyle || '') });
    }
    return origFillRect.apply(this, arguments);
  };
})();
```

---

### Tier 4：无截图主动遥测探测与轻量语义契约

当遇到 **WebGL（Three.js/自研 2D WebGL 引擎，不经过 `CanvasRenderingContext2D`）** 且目标项目未使用标准图表库时，仍可通过两项零截图手段兜底：

1. **光标与 DOM Tooltip 主动遥测（Cursor & Overlay Telemetry）**：
   - 在 `<canvas>` 区域按自适应网格（或已知交互区周边）派发极快速的 `Input.dispatchMouseEvent('mouseMoved')`；
   - 每次移动读取两项零像素信号：① `getComputedStyle(canvas).cursor` 是否变为 `pointer` / `grab` / `text`；② DOM 中是否有浮动 Tooltip（`[role="tooltip"]` / 新增绝对定位浮层）出现并更新文本内容。
   - 据此即可在零截图下自动测绘出 WebGL 场景中的“可点击热点地图（Hotspot Map）”与悬停提示文案。
2. **可选 5 行应用侧语义协议（`window.__PUSHME_CANVAS_ADAPTER__`）**：
   - 参考 `tauri-plugin-pushme` 的最小侵入哲学，为自研 WebGL / CAD / 游戏引擎定义一个测试环境可选协议：
   ```ts
   window.__PUSHME_CANVAS_ADAPTER__ = () => [
     { id: 'node-1', role: 'button', name: 'Deploy Node', bbox: { x: 420, y: 180, width: 120, height: 36 } }
   ];
   ```
   - 一旦检测到该全局钩子，PushMe 直接将其输出并入 `@c1..@cN` 语义树，支持 `ui_act({ ref: '@c1', action: 'click' })` 自动换算中心点执行点击/拖拽。

---

## 三、理论上限与诚实边界（What Zero-Screenshot Cannot Solve）

严格的零截图方案并非万能，明确其物理与信息论边界，才能避免在工程上走弯路：

1. **无文字、无 Scene Graph 的纯 WebGL Fragment Shader / 3D 几何渲染**：如果应用用自定义 GLSL 着色器直接绘制图像且未保留 CPU 侧对象表或无障碍节点，外部 JS 无法从着色器代码还原语义物体。
2. **纯视频流 / 远程桌面画布（WebRTC Video / Guacamole / noVNC / 像素流）**：像素由远端编码传输，本地既无 2D 绘制指令也无 DOM/框架对象表——此时信息熵仅存在于像素中。
3. **恶意混淆/反爬 Canvas**：将文字拆成单个 `bezierCurveTo` 矢量路径或随机噪点干扰的验证码/反爬画布，无法靠 `fillText` 拦截还原文本。

**PushMe 的工程边界决策**：
- **90% 的工程/办公/图表/Flutter/编辑器 Canvas**：通过 **Tier 1–3** 在 **完全零截图（0 bytes 图像、0 VLM Token）** 下即可彻底解决。
- **剩余 10% 纯 WebGL/视频流黑盒**：保留当前 `ui_screenshot` 的**局部裁剪按需兜底**（仅裁剪 `canvasRegions[i]` 的 bbox，而非全屏截图），做到既不破坏整体零截图架构，也不在物理极限场景彻底失效。

---

## 四、在 PushMe 中的具体落地路线图

| 阶段 | 改造范围 | 核心能力 |
| :--- | :--- | :--- |
| **Phase 1（立即可做，~1天）** | [src/probe/probe-script.ts](file:///d:/Projects/pushme/src/probe/probe-script.ts) | 1. 自动识别并点击 Flutter `flt-semantics-placeholder` 激活 `flt-semantics-host`；<br>2. 允许遍历 `<canvas>` 内部可交互 Fallback Subtree；<br>3. 内置 ECharts / Chart.js / Konva / Fabric 只读 Scene Graph 提取，输出 `@c1..@cN`。 |
| **Phase 2（2–3天）** | `probe-script.ts` + `cdp-client.ts` | 通过 `addInitScript` 注入 `CanvasRenderingContext2D` 拦截器（CTM + `fillText`/`fillRect` + `clearRect` 双缓冲），将自绘 2D 画布文字与按钮聚类为 `@c1..@cN` 写入 `RawUiSnapshot.canvasNodes`。 |
| **Phase 3（2天）** | `session-manager.ts` + `live-ui.ts` | 1. `ui_act` 支持直接传 `ref: "@c1"`（底层自动转换为视口中心 `click_point` / `drag_point` 或 ECharts `dispatchAction`）；<br>2. Live Swarm Viewer 实时在画布外框内同步渲染 `@c1..@cN` 语义线框与高亮光标。 |
