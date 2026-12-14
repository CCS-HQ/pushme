import fs from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { exploreApp } from '../ai/explorer.js';
import { analyzeTestIntent, formatIntentPlanMarkdown } from '../ai/intent-analyzer.js';
import { analyzeProject } from '../analyzer/index.js';
import {
  exportFlowToFile,
  parseFlowYaml,
  recordedStepsToFlow,
  replayFlow,
} from '../flow/flow-engine.js';
import {
  exportFlowToPlaywright,
  exportFlowToPlaywrightFile,
} from '../flow/playwright-exporter.js';
import { actOsControl, inspectOsWindow, listOsWindows } from '../os/windows-uia.js';
import {
  actMacosControl,
  inspectMacosWindow,
  listMacosWindows,
} from '../drivers/macos-native-driver.js';
import { formatStyleInspection, formatUxAuditReport } from '../probe/snapshot-formatter.js';
import { renderFlowSuiteHtml, writeHtmlReport } from '../report/html-report.js';
import { SessionManager } from '../session/session-manager.js';
import { PUSHME_VERSION } from '../version.js';

const locatorSchema = z
  .object({
    role: z.string().optional().describe('ARIA or implicit role, e.g. button, textbox, link, switch, tab'),
    name: z.string().optional().describe('Accessible name / visible label text'),
    testId: z.string().optional().describe('data-testid / data-test-id attribute value'),
    css: z.string().optional().describe('Fallback CSS selector'),
    index: z.number().int().min(0).optional().describe('0-based index when multiple elements match'),
  })
  .describe('Semantic element locator (alternative to short @eN ref)');

function okText(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
  };
}

function errText(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${msg}` }],
  };
}

export const PUSHME_MCP_INSTRUCTIONS = [
  'PushMe is a zero-screenshot semantic UI testing and UX auditing server (Web / Electron / Tauri / Win32 UIA / macOS AX).',
  '',
  'LAUNCH-FIRST RULE (avoid slow pre-launch exploration):',
  '1. Launch the target app in turn 1-2 BEFORE reading frontend source files or calling app_analyze.',
  '2. Do NOT inspect >2 MCP tool JSON schemas up front; use the core tools below directly.',
  '3. Fast Tauri Launch: call app_launch({ targetKind: "tauri", cwd: "<repo>", sandbox: { isolateUserDirs: true, sandboxEnvDirs: { "<TEST_HOME_VAR>": "home" } } }). Do NOT manually run cargo build or start Vite separately — PushMe automatically checks Rust source freshness (skipping cargo build when debug binary is fresh), starts beforeDevCommand in host env, and launches the debug binary in the isolated sandbox.',
  '4. Web / Electron / Native quick launches:',
  '   - Web: app_launch({ targetKind: "web", url: "http://localhost:3000" })',
  '   - Electron: app_launch({ targetKind: "electron", cwd: "<repo>", command: "npx electron ." })',
  '   - Native window: app_connect({ targetKind: "native", titleIncludes: "<title>" })',
  '5. Live Viewer & Replay: enabled by default at http://127.0.0.1:19888 (check app_status.liveUrl) with a Tested Pages coverage panel. Stay strictly zero-screenshot by default (avoid ui_screenshot unless explicitly requested).',
  '',
  'INTENT-FIRST & ZERO-REDUNDANCY RULE (never execute unnecessary test steps):',
  '1. Right after launch (and dismissing any blocking onboarding modal), call intent_plan({ intent, changedFiles?, includeCurrentSnapshot: true }) to classify scope (targeted_action / feature_verify / change_impact / ux_audit / full_smoke), identify matched @eN targets, and enforce early-stop rules.',
  '2. For targeted_action (Computer Use tasks): act directly via ui_act (supports navigate, go_back, go_forward, reload, upload_file, shortcuts, and zero-screenshot coordinate fallback click_point / drag_point when coordinate_hint reports <canvas> or unexposed custom widgets), confirm the action diff, and stop immediately — skip app_explore and unrequested ui_ux_audit.',
  '3. For feature_verify / change_impact: verify only the matched module(s) and stop as soon as required assertions and ui_diagnostics pass; skip unrelated sidebar sections.',
  '',
  'DYNAMIC DRILL-DOWN & DEEP COVERAGE RULE (for full_smoke / ux_audit / multi-level exploration):',
  '1. Never hardcode a fixed depth (e.g. maxDepth: 2). Call app_explore({ intent, depthMode: "auto", maxDepthBudget: 8 }) or mode: "frontier_only" so AI & semantic page analysis dynamically decides drill depth, clusters isomorphic list items, and prunes irrelevant branches.',
  '2. Only run multi-view ui_ux_audit and generate the full Markdown Page Coverage Matrix (Page Path | Depth | Verified Flows | UX Score | Issues) when the intent is ux_audit or full_smoke; for focused intents, report verified results + any pruned branches concisely before app_close({ terminateApp: true }).',
].join('\n');

export function createPushmeMcpServer(session = new SessionManager()): {
  server: McpServer;
  session: SessionManager;
} {
  const server = new McpServer(
    {
      name: 'pushme-tauri-mcp',
      version: PUSHME_VERSION,
    },
    {
      instructions: PUSHME_MCP_INSTRUCTIONS,
    }
  );

  // 1. app_launch
  server.registerTool(
    'app_launch',
    {
      description:
        'Launch a Web/SPA URL (headless Chromium/Edge), Electron app, or Tauri desktop app with CDP debugging and optional isolated test data sandbox. For Tauri repos, passing cwd alone (or command: "pnpm tauri dev") uses Fast Tauri Launch: reuses a fresh debug binary, auto-starts the dev server in host env, and runs the binary in sandbox.',
      inputSchema: {
        targetKind: z
          .enum(['auto', 'tauri', 'electron', 'web', 'cdp', 'native'])
          .optional()
          .default('auto')
          .describe('Target runtime kind (auto-detected if omitted)'),
        url: z.string().optional().describe('Target URL for Web/SPA mode (e.g. "http://localhost:3000")'),
        headless: z
          .boolean()
          .optional()
          .default(true)
          .describe('Run Web mode browser in headless mode (default: true)'),
        browserPath: z.string().optional().describe('Optional Chrome/Edge/Chromium executable path for Web mode'),
        exePath: z.string().optional().describe('Absolute path to the Tauri or Electron .exe binary'),
        command: z
          .string()
          .optional()
          .describe('Shell command to start the app, e.g. "pnpm tauri dev" or "npx electron ." (alternative to exePath/url; optional for Tauri when cwd is set)'),
        args: z.array(z.string()).optional().describe('CLI arguments when using exePath'),
        cwd: z.string().optional().describe('Working directory / project root (sufficient alone for Fast Tauri Launch)'),
        env: z.record(z.string(), z.string()).optional().describe('Additional environment variables'),
        fastDev: z
          .boolean()
          .optional()
          .default(true)
          .describe('Enable Fast Tauri Launch (reuse fresh debug binary + manage dev server in host env; default: true)'),
        forceRebuild: z
          .boolean()
          .optional()
          .default(false)
          .describe('Force cargo build in Fast Tauri Launch even when debug binary is newer than Rust sources'),
        sandbox: z
          .object({
            isolateUserDirs: z
              .boolean()
              .optional()
              .describe('Isolate HOME/APPDATA/LOCALAPPDATA (and USERPROFILE unless preserveUserProfile is true) into a clean temp sandbox'),
            preserveUserProfile: z
              .boolean()
              .optional()
              .describe('Preserve host USERPROFILE (defaults to true for Windows Tauri WebView2 compatibility)'),
            sandboxEnvDirs: z
              .record(z.string(), z.string())
              .optional()
              .describe('Map env var names to sandbox subdirectories'),
            seedPaths: z
              .record(z.string(), z.string())
              .optional()
              .describe('Copy fixture files/dirs into sandbox before launch'),
            backupPaths: z
              .array(z.string())
              .optional()
              .describe('Existing host paths to backup before test and restore automatically on app_close'),
          })
          .optional()
          .describe('Test data sandbox & backup/restore configuration for destructive tests'),
        cdpPort: z
          .number()
          .int()
          .min(1024)
          .max(65535)
          .optional()
          .describe('Explicit CDP port (defaults to an auto-selected free localhost port)'),
        isolateProfile: z
          .boolean()
          .optional()
          .default(true)
          .describe('Use an isolated temporary browser/WebView2 user data folder'),
        userDataDir: z.string().optional().describe('Custom user data folder path'),
        seedPath: z
          .string()
          .optional()
          .describe('Optional Auth/Session Seed JSON path to pre-restore cookies, storage, and sandbox snapshot on launch'),
        urlIncludes: z.string().optional().describe('Only attach to a window whose URL includes this substring'),
        titleIncludes: z.string().optional().describe('Only attach to a native/web window whose title includes this substring'),
        className: z.string().optional().describe('Native window class name filter (for targetKind=native)'),
        startupTimeoutMs: z.number().int().min(1000).max(600000).optional().default(60000),
      },
    },
    async (args) => {
      try {
        const res = await session.launch(args);
        const winList = res.windows.map((w) => `  - ${w.id} | "${w.title}" | ${w.url}`).join('\n');
        const endpointLabel = res.cdpPort ? `cdp=http://127.0.0.1:${res.cdpPort}` : 'surface=native';
        const liveLine = session.status.liveUrl ? `Live viewer: ${session.status.liveUrl}` : null;
        return okText(
          [
            `Launched ${res.targetKind} target (pid=${res.pid}, ${endpointLabel}${
              res.sandboxRoot ? `, sandbox=${res.sandboxRoot}` : ''
            })`,
            ...(res.launchSummary ? [`Launch mode: ${res.launchSummary}`] : []),
            ...(liveLine ? [liveLine] : []),
            `Attached window: "${res.window.title}" (${res.window.id})`,
            `All windows (${res.windows.length}):\n${winList}`,
            '',
            res.initialSnapshotText,
          ].join('\n')
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 2. app_connect
  server.registerTool(
    'app_connect',
    {
      description:
        'Attach to an already-running WebView2/Chromium CDP window or a native desktop window (Windows UIA / macOS AX).',
      inputSchema: {
        targetKind: z
          .enum(['cdp', 'native'])
          .optional()
          .default('cdp')
          .describe('Attach via CDP ("cdp") or native OS accessibility ("native")'),
        port: z.number().int().min(1).max(65535).optional().default(9222).describe('WebView2 CDP port (default 9222)'),
        host: z.string().optional().default('127.0.0.1'),
        targetId: z.string().optional().describe('Specific CDP window target id to attach to'),
        urlIncludes: z.string().optional().describe('Match window URL substring'),
        handle: z.string().optional().describe('Native window handle (targetKind=native)'),
        pid: z.number().int().optional().describe('Native process id (targetKind=native)'),
        titleIncludes: z.string().optional().describe('Native window title substring (targetKind=native)'),
        className: z.string().optional().describe('Native window class name (targetKind=native)'),
        timeoutMs: z.number().int().min(500).max(60000).optional().default(10000),
      },
    },
    async (args) => {
      try {
        if (args.targetKind === 'native') {
          const res = await session.connectNative({
            handle: args.handle,
            pid: args.pid,
            titleIncludes: args.titleIncludes,
            className: args.className,
            timeoutMs: args.timeoutMs,
          });
          const winList = res.windows.map((w) => `  - ${w.id} | pid=${w.pid ?? '?'} | "${w.title}"`).join('\n');
          const liveLine = session.status.liveUrl ? `Live viewer: ${session.status.liveUrl}` : null;
          return okText(
            [
              `Connected to native ${process.platform} surface "${res.window.title}" (${res.window.id})`,
              ...(liveLine ? [liveLine] : []),
              `Matching native windows (${res.windows.length}):\n${winList}`,
              '',
              res.initialSnapshotText,
            ].join('\n')
          );
        }
        const res = await session.connect(args);
        const winList = res.windows.map((w) => `  - ${w.id} | "${w.title}" | ${w.url}`).join('\n');
        const liveLine = session.status.liveUrl ? `Live viewer: ${session.status.liveUrl}` : null;
        return okText(
          [
            `Connected to WebView2 CDP at http://${args.host}:${res.cdpPort}`,
            ...(liveLine ? [liveLine] : []),
            `Attached window: "${res.window.title}" (${res.window.id})`,
            `All windows (${res.windows.length}):\n${winList}`,
            '',
            res.initialSnapshotText,
          ].join('\n')
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 3. app_connect_bridge (cross-platform tauri-plugin-pushme)
  server.registerTool(
    'app_connect_bridge',
    {
      description:
        'Connect to a cross-platform Tauri app running the tauri-plugin-pushme WebSocket bridge (works on macOS WKWebView, Linux WebKitGTK, and Windows without CDP).',
      inputSchema: {
        url: z.string().optional().default('ws://127.0.0.1:19876').describe('Bridge WebSocket URL'),
        windowLabel: z.string().optional().default('main').describe('Tauri WebviewWindow label'),
        timeoutMs: z.number().int().min(500).max(60000).optional().default(10000),
      },
    },
    async (args) => {
      try {
        const res = await session.connectBridge(args);
        const winList = res.windows.map((w) => `  - ${w.id} | "${w.title}" | ${w.url}`).join('\n');
        const liveLine = session.status.liveUrl ? `Live viewer: ${session.status.liveUrl}` : null;
        return okText(
          [
            `Connected to tauri-plugin-pushme bridge at ${res.bridgeUrl} (platform=${res.platform})`,
            ...(liveLine ? [liveLine] : []),
            `Attached window: "${res.window.title}" (${res.window.id})`,
            `All windows (${res.windows.length}):\n${winList}`,
            '',
            res.initialSnapshotText,
          ].join('\n')
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 4. app_close
  server.registerTool(
    'app_close',
    {
      description: 'Disconnect transport, terminate launched Tauri app, and restore sandbox/backup paths.',
      inputSchema: {
        terminateApp: z.boolean().optional().default(true).describe('Kill launched app process and restore sandbox'),
      },
    },
    async (args) => {
      try {
        await session.close(args.terminateApp);
        return okText(`Session closed (terminateApp=${args.terminateApp}).`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 5. app_status
  server.registerTool(
    'app_status',
    {
      description: 'Return connection status, transport kind, active mocks, AppMap status, and recorded step count.',
      inputSchema: {},
    },
    async () => {
      return okText(JSON.stringify(session.status, null, 2));
    }
  );

  // 6. window_list
  server.registerTool(
    'window_list',
    {
      description: 'List all open WebView and native desktop surfaces.',
      inputSchema: {},
    },
    async () => {
      try {
        const surfaces = await session.listSurfaces();
        if (surfaces.length === 0) return okText('No WebView or native surfaces found.');
        const activeId = session.status.activeWindow?.id;
        const lines = surfaces.map(
          (s) =>
            `${s.id === activeId ? '* ' : '  '}[${s.kind}] ${s.id} | "${s.title}" | ${
              s.url ?? `pid=${s.pid ?? '?'}`
            }`
        );
        return okText(`Surfaces (${surfaces.length}):\n${lines.join('\n')}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 7. window_switch
  server.registerTool(
    'window_switch',
    {
      description:
        'Switch active automation focus to another WebView window or native desktop surface and return its semantic UI tree.',
      inputSchema: {
        surface: z.enum(['web', 'native']).optional().describe('Target surface kind ("web" or "native")'),
        targetId: z.string().optional().describe('Exact window id/label from window_list'),
        titleIncludes: z.string().optional().describe('Case-insensitive substring of window title'),
        urlIncludes: z.string().optional().describe('Case-insensitive substring of window URL'),
        handle: z.string().optional().describe('Native window handle (for native surface)'),
        pid: z.number().int().optional().describe('Native process id (for native surface)'),
        className: z.string().optional().describe('Native window class name (for native surface)'),
      },
    },
    async (args) => {
      try {
        if (args.surface || args.handle || args.pid !== undefined || args.className) {
          const res = await session.switchSurface(args);
          return okText(
            `Switched to ${res.surface.kind} surface "${res.surface.title}" (${res.surface.id})\n\n${res.snapshotText}`
          );
        }
        const res = await session.switchWindow(args);
        return okText(
          `Switched to window "${res.window.title}" (${res.window.id})\n\n${res.snapshotText}`
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 8. ui_snapshot
  server.registerTool(
    'ui_snapshot',
    {
      description:
        'Capture zero-screenshot semantic UI tree (roles, labels, values, @e1..@eN DOM refs, @c1..@cN virtual canvas nodes, activeTopLayer, scrollbars, and geometric layout issues). Supports preferTopLayer=true or scope="top-layer" to focus on open dialogs/menus.',
      inputSchema: {
        scope: z.string().optional().describe('CSS selector or "top-layer" to scope snapshot'),
        preferTopLayer: z
          .boolean()
          .optional()
          .default(false)
          .describe('When an active modal dialog or menu is open, automatically scope to that top-layer element'),
        maxElements: z.number().int().min(10).max(600).optional().default(250),
        includeLayoutAudit: z.boolean().optional().default(true),
        diffOnly: z.boolean().optional().default(false),
        mode: z
          .enum(['compact', 'ux'])
          .optional()
          .default('compact')
          .describe('Output detail: "compact" (default, minimal tokens) or "ux" (includes @(x,y wxh) geometry and severity/fix hints)'),
      },
    },
    async (args) => {
      try {
        const snap = await session.captureSnapshot(args);
        if (args.diffOnly) {
          return okText(
            `route: ${snap.raw.route} | interactive: ${snap.raw.stats.totalInteractive}\n${snap.diffText}`
          );
        }
        return okText(snap.formatted);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 9. ui_query
  server.registerTool(
    'ui_query',
    {
      description:
        'Search interactive DOM (@eN) and virtual canvas (@cN) elements in the active window by text, role, data-testid, or CSS selector, with optional zero-screenshot canvas hotspot probing.',
      inputSchema: {
        text: z.string().optional(),
        role: z.string().optional(),
        testId: z.string().optional(),
        css: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional().default(20),
        probeCanvasHotspots: z
          .boolean()
          .optional()
          .default(false)
          .describe('Actively sweep mousemove across an opaque <canvas> (zero screenshots) to discover cursor/tooltip hotspots as @cN nodes'),
        canvasIndex: z.number().int().min(0).max(7).optional().default(0).describe('Target canvas index when probeCanvasHotspots=true'),
      },
    },
    async (args) => {
      try {
        let probedCount = 0;
        if (args.probeCanvasHotspots) {
          const hotspots = await session.probeCanvasHotspots({ canvasIndex: args.canvasIndex });
          probedCount = hotspots.length;
        }
        const res = await session.queryElements(args);
        if (res.error) return errText(res.error);
        if (res.matches.length === 0) {
          return okText(
            probedCount > 0
              ? `Probed ${probedCount} canvas hotspot(s), but none matched query filter.`
              : 'No matching interactive elements found.'
          );
        }
        const lines = res.matches.map((el) => {
          const flags = Object.entries(el.states)
            .filter(([k, v]) => k !== 'inViewport' && v !== undefined && v !== false)
            .map(([k, v]) => (v === true ? k : `${k}=${v}`));
          if (!el.states.inViewport) flags.push('offscreen');
          return `- ${el.ref} ${el.role} "${el.name}"${el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : ''}${
            el.testId ? ` testid=${el.testId}` : ''
          }${flags.length ? ` [${flags.join(', ')}]` : ''}`;
        });
        return okText(
          `Matched ${res.total} element(s) (showing ${res.matches.length}${
            args.probeCanvasHotspots ? `, probedCanvasNodes=${probedCount}` : ''
          }):\n${lines.join('\n')}`
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 10. ui_act
  server.registerTool(
    'ui_act',
    {
      description:
        'Perform a real trusted user action on @eN DOM refs or @cN virtual canvas nodes (including navigate/go_back/go_forward/reload, upload_file, drag_and_drop for @dnd-kit, scroll_until_visible, editor_set, and click_point/drag_point coordinate fallback for unmapped <canvas> graphics). Automatically returns incremental UI Diff + IPC/HTTP traces + errors.',
      inputSchema: {
        action: z.enum([
          'click',
          'dblclick',
          'right_click',
          'hover',
          'fill',
          'type',
          'clear',
          'press_key',
          'select_option',
          'check',
          'uncheck',
          'scroll',
          'focus',
          'drag_and_drop',
          'scroll_until_visible',
          'editor_set',
          'navigate',
          'go_back',
          'go_forward',
          'reload',
          'upload_file',
          'click_point',
          'drag_point',
        ]),
        ref: z.string().optional().describe('Short element ref from ui_snapshot, e.g. "@e5"'),
        locator: locatorSchema.optional(),
        targetRef: z.string().optional().describe('Destination element ref for drag_and_drop'),
        targetLocator: locatorSchema.optional().describe('Destination locator for drag_and_drop or scroll_until_visible'),
        offsetX: z.number().optional().describe('Horizontal drag offset in px when targetRef is omitted'),
        offsetY: z.number().optional().describe('Vertical drag offset in px when targetRef is omitted'),
        url: z.string().optional().describe('Target URL for navigate action'),
        files: z.array(z.string()).optional().describe('Local file path(s) for upload_file action'),
        x: z.number().optional().describe('X coordinate (viewport px for Web, window-relative px for Native) for click_point/drag_point'),
        y: z.number().optional().describe('Y coordinate (viewport px for Web, window-relative px for Native) for click_point/drag_point'),
        toX: z.number().optional().describe('Destination X coordinate for drag_point'),
        toY: z.number().optional().describe('Destination Y coordinate for drag_point'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button for click_point'),
        clickCount: z.number().int().min(1).max(3).optional().describe('Click count (1=single, 2=double) for click_point'),
        value: z.string().optional().describe('Text for fill/type/editor_set, or option for select_option'),
        text: z.string().optional().describe('Visible text target for scroll_until_visible'),
        key: z.string().optional().describe('Key name for press_key, e.g. "Enter", "Escape", "Tab"'),
        modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
        direction: z.enum(['up', 'down', 'left', 'right']).optional(),
        amount: z.number().int().min(10).max(5000).optional(),
        maxScrolls: z.number().int().min(1).max(60).optional(),
        settleMs: z.number().int().min(0).max(5000).optional().default(150),
      },
    },
    async (args) => {
      try {
        const res = await session.act(args);
        if (!res.ok) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Action "${args.action}" failed: ${res.error}\n\nLatest diff:\n${res.diffText}`,
              },
            ],
          };
        }
        const header = `OK: ${res.action}${res.target ? ` -> ${res.target}` : ''}${
          args.value !== undefined ? ` (${JSON.stringify(args.value)})` : ''
        }${args.key ? ` [${args.modifiers?.length ? `${args.modifiers.join('+')}+` : ''}${args.key}]` : ''}`;
        const warnLine = res.warning ? `\nWarning: ${res.warning}` : '';
        return okText(`${header}${warnLine}\n\n${res.diffText}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 11. ui_editor_get
  server.registerTool(
    'ui_editor_get',
    {
      description: 'Read full text content from a CodeMirror 6, Monaco, textarea, or contenteditable editor.',
      inputSchema: {
        ref: z.string().optional(),
        locator: locatorSchema.optional(),
      },
    },
    async (args) => {
      try {
        const res = await session.getEditorContent(args);
        if (!res.ok) return errText(res.error ?? 'Failed to read editor');
        return okText(`Editor (${res.kind}):\n${res.content ?? ''}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 12. ui_wait
  server.registerTool(
    'ui_wait',
    {
      description:
        'Wait for a semantic UI or Tauri IPC condition (text_appear, text_disappear, element_visible, element_hidden, route_change, ipc_call).',
      inputSchema: {
        type: z.enum([
          'text_appear',
          'text_disappear',
          'element_visible',
          'element_hidden',
          'route_change',
          'ipc_call',
        ]),
        text: z.string().optional(),
        ref: z.string().optional(),
        locator: locatorSchema.optional(),
        expected: z.string().optional(),
        command: z.string().optional(),
        timeoutMs: z.number().int().min(200).max(60000).optional().default(8000),
      },
    },
    async (args) => {
      try {
        const res = await session.waitFor(args);
        const status = res.satisfied
          ? `Satisfied (${args.type}) in ${res.elapsedMs}ms.`
          : `Timed out waiting for ${args.type} after ${res.elapsedMs}ms.`;
        return {
          isError: !res.satisfied,
          content: [{ type: 'text' as const, text: `${status}\n\n${res.snapshotText}` }],
        };
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 13. ui_diagnostics
  server.registerTool(
    'ui_diagnostics',
    {
      description:
        'Inspect Tauri/Electron IPC & HTTP call traces, WebView console errors/logs, layout issues, process logs, and optional Core Web Vitals / JS heap / DOM / resilience health.',
      inputSchema: {
        includeAllConsoleLogs: z.boolean().optional().default(false),
        limit: z.number().int().min(5).max(150).optional().default(40),
        includePerformance: z
          .boolean()
          .optional()
          .default(false)
          .describe('Collect Core Web Vitals (LCP/CLS/INP), Long Tasks, JS Heap, DOM nodes, and IPC p50/p95 waterfall'),
        includeResilience: z
          .boolean()
          .optional()
          .default(false)
          .describe('Run white-screen, uncaught error, and stuck-loading resilience health probe'),
      },
    },
    async (args) => {
      try {
        const diag = await session.getDiagnostics({
          includeLogs: args.includeAllConsoleLogs,
          limit: args.limit,
        });
        const sections: string[] = [];

        sections.push(`## Runtime IPC / Network Traces (${diag.ipcTraces.length})`);
        if (diag.ipcTraces.length === 0) {
          sections.push('(none captured)');
        } else {
          for (const t of diag.ipcTraces) {
            sections.push(
              `- #${t.id} ${t.cmd} [${t.transport ? `${t.transport} ` : ''}${t.status}${
                t.statusCode !== undefined ? ` ${t.statusCode}` : ''
              }${t.mocked ? ' mocked' : ''}${
                t.durationMs !== undefined ? ` ${t.durationMs}ms` : ''
              }]${t.argsPreview ? ` args=${t.argsPreview}` : ''}${t.error ? ` ERROR=${t.error}` : ''}`
            );
          }
        }

        sections.push(`\n## Console (${diag.consoleLogs.length})`);
        if (diag.consoleLogs.length === 0) {
          sections.push('(no warnings or errors)');
        } else {
          for (const l of diag.consoleLogs) {
            sections.push(`- [${l.level}] ${l.text}`);
          }
        }

        sections.push(`\n## Layout Issues (${diag.layoutIssues.length})`);
        if (diag.layoutIssues.length === 0) {
          sections.push('(none)');
        } else {
          for (const i of diag.layoutIssues) {
            sections.push(`- [${i.type}] ${i.ref ? `${i.ref} ` : ''}${i.target}: ${i.detail}`);
          }
        }

        if (args.includePerformance) {
          const perf = await session.collectPerformanceMetrics({ collectGc: false });
          const perfLines: string[] = [
            `- LCP: ${perf.lcpMs !== undefined ? `${perf.lcpMs}ms` : 'n/a'} | CLS: ${perf.cls ?? 0} | INP: ${perf.inpMs !== undefined ? `${perf.inpMs}ms` : 'n/a'}`,
            `- Long Tasks: ${perf.longTaskCount} (max=${perf.maxLongTaskMs}ms, TBT=${perf.totalBlockingTimeMs}ms)`,
            `- Memory & DOM: JSHeap=${perf.jsHeapUsedMb !== undefined ? `${perf.jsHeapUsedMb}MB` : 'n/a'} | DOMNodes=${perf.domNodes ?? 'n/a'} | Listeners=${perf.jsEventListeners ?? 'n/a'}`,
            `- IPC Latency: p50=${perf.ipcLatencyP50Ms !== undefined ? `${perf.ipcLatencyP50Ms}ms` : 'n/a'} | p95=${perf.ipcLatencyP95Ms !== undefined ? `${perf.ipcLatencyP95Ms}ms` : 'n/a'}`,
          ];
          sections.push(`\n## Performance & Memory\n${perfLines.join('\n')}`);
        }

        if (args.includeResilience) {
          const res = await session.checkResilienceHealth();
          sections.push(
            `\n## Resilience Health: ${res.healthy ? 'HEALTHY' : 'UNHEALTHY'}\n- whiteScreen=${res.whiteScreen} | stuckLoading=${res.stuckLoading} | uncaughtErrors=${res.uncaughtErrors} | visibleTextLen=${res.visibleTextLength} | interactive=${res.interactiveCount}${
              res.issues.length > 0 ? `\n- Issues: ${res.issues.join('; ')}` : ''
            }`
          );
        }

        if (diag.processLogs && (diag.processLogs.stderr.length > 0 || diag.processLogs.stdout.length > 0)) {
          sections.push(`\n## App Process Output (tail)`);
          if (diag.processLogs.stderr.length > 0) {
            sections.push('stderr:\n' + diag.processLogs.stderr.slice(-12).join('\n'));
          }
          if (diag.processLogs.stdout.length > 0) {
            sections.push('stdout:\n' + diag.processLogs.stdout.slice(-12).join('\n'));
          }
        }

        return okText(sections.join('\n'));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 14. ipc_mock (Zero-intrusive Tauri / Electron IPC & Web fetch/XHR Mock + Chaos Fault Injection)
  server.registerTool(
    'ipc_mock',
    {
      description:
        'Zero-intrusively mock or inject chaos faults (offline, slow_3g, http_500, timeout, empty_list, large_list, malformed_json, or CDP networkProfile) on Tauri invoke(), Electron ipcRenderer.invoke(), or Web fetch/XHR endpoints.',
      inputSchema: {
        command: z
          .string()
          .optional()
          .default('*')
          .describe('IPC command/channel or HTTP endpoint pattern, e.g. "get_providers", "GET /api/tasks", or "*"'),
        transport: z
          .enum(['auto', 'tauri', 'electron', 'fetch'])
          .optional()
          .default('auto')
          .describe('Target transport layer ("fetch" covers both fetch and XHR)'),
        method: z.string().optional().describe('Optional HTTP method filter (e.g. GET, POST) for fetch/XHR mocks'),
        statusCode: z.number().int().min(100).max(599).optional().describe('Optional HTTP status code for mocked fetch/XHR responses'),
        headers: z.record(z.string(), z.string()).optional().describe('Optional HTTP response headers for mocked fetch/XHR responses'),
        response: z.unknown().optional().describe('JSON value or text returned on success'),
        error: z.string().optional().describe('Simulate an IPC or HTTP error response'),
        delayMs: z.number().int().min(0).max(30000).optional().describe('Artificial latency in ms'),
        once: z.boolean().optional().default(false).describe('Remove mock rule after one invocation'),
        matchArgs: z.record(z.string(), z.unknown()).optional().describe('Optional subset of invoke/body args to match'),
        fault: z
          .enum(['offline', 'slow_3g', 'http_500', 'timeout', 'empty_list', 'large_list', 'malformed_json'])
          .optional()
          .describe('Preset chaos fault injection mode'),
        listSize: z.number().int().min(1).max(5000).optional().describe('Synthetic array length when fault="large_list" (default 500)'),
        timeoutMs: z.number().int().min(100).max(60000).optional().describe('Delay before abort/timeout when fault="timeout"'),
        failureRate: z.number().min(0).max(1).optional().describe('Probabilistic fault rate 0..1 (default 1)'),
        networkProfile: z
          .enum(['online', 'offline', 'slow_3g', 'fast_3g'])
          .optional()
          .describe('Apply browser-level CDP network emulation profile'),
        checkResilienceAfterMs: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .describe('Optional wait then run white-screen / uncaught-error / stuck-loading resilience check'),
      },
    },
    async (args) => {
      try {
        const summaryParts: string[] = [];
        if (args.networkProfile) {
          await session.setNetworkProfile(args.networkProfile);
          summaryParts.push(`networkProfile=${args.networkProfile}`);
        }
        if (args.command !== '*' || args.fault || args.response !== undefined || args.error || args.delayMs !== undefined || args.statusCode !== undefined || !args.networkProfile) {
          const { networkProfile: _np, checkResilienceAfterMs: _cr, ...rule } = args;
          const res = await session.mockIpc(rule);
          summaryParts.push(
            `Mocked ${args.transport} "${args.command}" (${
              args.fault ? `fault=${args.fault}` : args.error ? `error=${JSON.stringify(args.error)}` : 'ok'
            }, once=${args.once}). Active mocks: ${res.activeCount}`
          );
        }
        if (args.checkResilienceAfterMs !== undefined) {
          if (args.checkResilienceAfterMs > 0) {
            await new Promise((r) => setTimeout(r, args.checkResilienceAfterMs));
          }
          const health = await session.checkResilienceHealth();
          summaryParts.push(
            `Resilience: ${health.healthy ? 'HEALTHY' : `UNHEALTHY (${health.issues.join('; ')})`}`
          );
        }
        return okText(summaryParts.join(' | '));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 15. ipc_mock_clear
  server.registerTool(
    'ipc_mock_clear',
    {
      description: 'Clear active Tauri IPC mock rules (either for one command or all).',
      inputSchema: {
        command: z.string().optional().describe('If omitted, clears all active IPC mocks'),
      },
    },
    async (args) => {
      try {
        const res = await session.clearIpcMocks(args.command);
        return okText(`Cleared IPC mocks${args.command ? ` for "${args.command}"` : ''}. Remaining: ${res.activeCount}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 16. app_analyze
  server.registerTool(
    'app_analyze',
    {
      description:
        'Statically scan a Web, Electron, or Tauri repository (routes, Rust/Electron IPC/HTTP endpoints, UI navigation/modal graph, bidirectional i18n locale aliases, and data-testid anchors) and load the App Map into session context. Optional — prefer calling after app_launch.',
      inputSchema: {
        projectRoot: z.string().describe('Absolute path to the target project repository root'),
        appType: z
          .enum(['auto', 'tauri', 'electron', 'web'])
          .optional()
          .default('auto')
          .describe('Optional project type override'),
        detail: z
          .enum(['compact', 'full'])
          .optional()
          .default('compact')
          .describe('Markdown summary verbosity: "compact" (default, concise) or "full"'),
        saveToFile: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const res = await analyzeProject(args.projectRoot, {
          saveToFile: args.saveToFile,
          appType: args.appType,
          detail: args.detail,
        });
        session.loadAppMap(res.appMap);
        const footer = res.savedPath ? `\n\nSaved full JSON App Map to: ${res.savedPath}` : '';
        return okText(res.markdownSummary + footer);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 16b. intent_plan (Intent Analysis & Anti-Redundancy Planner)
  server.registerTool(
    'intent_plan',
    {
      description:
        'Analyze a natural-language test or Computer Use intent (plus optional changedFiles and current UI snapshot) to classify scope, identify relevant @eN targets, define early-stop rules, and avoid redundant exploration or actions.',
      inputSchema: {
        intent: z.string().min(1).describe('User test goal or Computer Use task description'),
        changedFiles: z
          .array(z.string())
          .optional()
          .describe('Optional list of recently changed source file paths for change-impact scoping'),
        projectRoot: z
          .string()
          .optional()
          .describe('Optional project root to load AppMap routes & i18n aliases'),
        includeCurrentSnapshot: z
          .boolean()
          .optional()
          .default(true)
          .describe('Score visible @eN elements on the currently connected surface against the intent'),
        activate: z
          .boolean()
          .optional()
          .default(true)
          .describe('Save the analyzed IntentProfile onto the active session for downstream tools'),
      },
    },
    async (args) => {
      try {
        if (args.projectRoot && !session.loadedAppMap) {
          await session.analyzeAndLoadContext(args.projectRoot);
        }
        const snap =
          args.includeCurrentSnapshot && session.isConnected
            ? await session.captureSnapshot({ includeLayoutAudit: false }).catch(() => null)
            : null;
        const plan = await analyzeTestIntent({
          intent: args.intent,
          changedFiles: args.changedFiles,
          appMap: session.loadedAppMap,
          snapshot: snap?.raw ?? null,
        });
        if (args.activate) {
          session.setActiveIntent(plan.profile);
        }
        return okText(formatIntentPlanMarkdown(plan));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 17. app_explore (AI-Driven Dynamic Multi-Level Project Explorer)
  server.registerTool(
    'app_explore',
    {
      description:
        'Autonomously explore the connected Web, Electron, or Tauri app with AI/semantic-driven dynamic drill-down depth (balanced top-level groups, dynamic sub-navigation, tabs, disclosures, popups, detail links, and safe dialogs): clusters isomorphic list items, prunes irrelevant branches by intent, stops early when goals are satisfied, and synthesizes a smoke YAML.',
      inputSchema: {
        projectRoot: z.string().optional().describe('Optional source root for i18n + command context'),
        intent: z
          .string()
          .optional()
          .describe('Optional test intent to prune unrelated branches and enable early-stop'),
        changedFiles: z
          .array(z.string())
          .optional()
          .describe('Optional changed file paths for change-impact scoped exploration'),
        depthMode: z
          .enum(['auto', 'fixed'])
          .optional()
          .default('auto')
          .describe('Dynamic AI/semantic drill-down ("auto", default) or fixed maxDepth ("fixed")'),
        maxDepthBudget: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .default(8)
          .describe('Safety depth ceiling in auto mode (default: 8)'),
        maxViews: z.number().int().min(1).max(80).optional().default(20),
        maxDepth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe('Legacy explicit fixed depth override (when provided, caps depth at maxDepth)'),
        mode: z
          .enum(['autonomous', 'frontier_only'])
          .optional()
          .default('autonomous')
          .describe('"autonomous" clicks and explores dynamically; "frontier_only" returns ranked candidates without clicking'),
        settleMs: z.number().int().min(100).max(5000).optional().default(700),
        allowDestructive: z.boolean().optional().default(false),
        includeDialogs: z
          .boolean()
          .optional()
          .default(true)
          .describe('Probe safe modal/drawer open+close triggers (default: true)'),
        maxPerGroup: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .default(6)
          .describe('First-pass cap per sidebar section so large lists do not starve other modules'),
        auditUx: z
          .boolean()
          .optional()
          .default(false)
          .describe('Run ui_ux_audit automatically on each newly discovered view'),
      },
    },
    async (args) => {
      try {
        const rep = await exploreApp(session, args);
        const cov = rep.coverage;
        const header = cov
          ? `Explored ${cov.visitedViews} unique view(s) (depth<=${cov.maxDepthReached}, nav coverage=${cov.visitedNavCount}/${cov.discoveredNavCount}, errors=${cov.totalErrors}) in ${rep.durationMs}ms:`
          : `Explored ${rep.discoveredViews.length} view(s) in ${rep.durationMs}ms:`;

        const metaLines: string[] = [];
        if (rep.intentSummary) metaLines.push(`Intent: ${rep.intentSummary}`);
        if (rep.stopReason) metaLines.push(`Stop Reason: ${rep.stopReason}`);

        const viewLines = rep.discoveredViews.map((v) => {
          const indent = '  '.repeat(Math.min(4, v.depth ?? 0));
          const display = v.path || v.name;
          const extras = [
            `${v.interactiveCount} interactive`,
            `layoutIssues=${v.layoutIssueCount}`,
            `ipcs=${v.ipcCommands.length}`,
            ...(v.errorCount ? [`errors=${v.errorCount}`] : []),
            ...(v.uxScore !== undefined ? [`ux=${v.uxScore}`] : []),
          ].join(', ');
          return `${indent}- **${display}** (${extras})`;
        });

        const frontierLines: string[] = [];
        if (rep.frontier && rep.frontier.length > 0) {
          frontierLines.push('', `### Drill Frontier (${rep.frontier.length})`);
          for (const f of rep.frontier) {
            frontierLines.push(
              `- \`${f.ref}\` [${f.kind}] ${f.role} "${f.name}" (intentScore=${f.intentScore}${
                f.clusterSize ? `, cluster=${f.clusterSize}` : ''
              }) — ${f.rationale}`
            );
          }
        }

        const prunedLines: string[] = [];
        if (rep.prunedByIntent && rep.prunedByIntent.length > 0) {
          const sample = rep.prunedByIntent
            .slice(0, 10)
            .map((p) => (p.parentView ? `${p.parentView} > ${p.name}` : p.name))
            .join(', ');
          prunedLines.push(
            '',
            `### Pruned by Intent (${rep.prunedByIntent.length}): ${sample}${
              rep.prunedByIntent.length > 10 ? ' …' : ''
            }`
          );
        }

        const unvisitedLines: string[] = [];
        if (rep.unvisitedCandidates && rep.unvisitedCandidates.length > 0) {
          unvisitedLines.push('', `### Unvisited / Remaining Candidates (${rep.unvisitedCandidates.length})`);
          for (const u of rep.unvisitedCandidates) {
            const label = u.parentView ? `${u.parentView} > ${u.name}` : u.name;
            unvisitedLines.push(`- [${u.kind}] **${label}** (${u.reason})`);
          }
        }

        const lines = [
          header,
          ...metaLines,
          ...viewLines,
          ...frontierLines,
          ...prunedLines,
          ...unvisitedLines,
          '',
          '### Generated Smoke Workflow (YAML)',
          '```yaml',
          rep.generatedSmokeYaml.trimEnd(),
          '```',
        ];
        return okText(lines.join('\n'));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 18. flow_export
  server.registerTool(
    'flow_export',
    {
      description:
        'Export the semantic user actions performed in the current session into a reusable YAML workflow or standard Playwright TypeScript (.spec.ts) test.',
      inputSchema: {
        name: z.string(),
        description: z.string().optional(),
        outputPath: z.string().optional(),
        format: z
          .enum(['yaml', 'playwright'])
          .optional()
          .default('yaml')
          .describe('Export format: "yaml" (default) or "playwright" (.spec.ts)'),
        baseUrl: z.string().optional().describe('Optional baseUrl for Playwright page.goto()'),
        seedPath: z.string().optional().describe('Optional Auth/Session Seed path for Playwright storageState'),
        clearAfterExport: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const steps = session.getRecordedSteps();
        if (steps.length === 0) {
          return errText('No recorded steps yet. Perform actions with ui_act first.');
        }
        if (args.format === 'playwright') {
          const flow = recordedStepsToFlow(steps, {
            name: args.name,
            description: args.description,
          });
          let savedPath: string | undefined;
          let code: string;
          if (args.outputPath) {
            const out = await exportFlowToPlaywrightFile(flow, args.outputPath, {
              baseUrl: args.baseUrl,
              seedPath: args.seedPath,
            });
            code = out.code;
            savedPath = out.savedPath;
          } else {
            code = exportFlowToPlaywright(flow, {
              baseUrl: args.baseUrl,
              seedPath: args.seedPath,
            });
          }
          if (args.clearAfterExport) {
            session.clearRecordedSteps();
          }
          const header = savedPath
            ? `Exported ${steps.length} step(s) as Playwright TypeScript to ${savedPath}:\n\n`
            : `Exported ${steps.length} step(s) as Playwright TypeScript:\n\n`;
          return okText(header + '```typescript\n' + code + '```');
        }
        const res = await exportFlowToFile(steps, {
          name: args.name,
          description: args.description,
          outputPath: args.outputPath,
        });
        if (args.clearAfterExport) {
          session.clearRecordedSteps();
        }
        const header = res.savedPath
          ? `Exported ${steps.length} step(s) to ${res.savedPath}:\n\n`
          : `Exported ${steps.length} step(s):\n\n`;
        return okText(header + '```yaml\n' + res.yaml + '```');
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 19. flow_replay (Proactive Auto-Healing + Heal-as-Diff Review Policy)
  server.registerTool(
    'flow_replay',
    {
      description:
        'Replay a YAML workflow (supports deterministic locators, natural-language goal steps, mock_ipc/fault_inject, save_seed/load_seed, and ${VAR} interpolation) with Heal-as-Diff risk classification.',
      inputSchema: {
        filePath: z.string().optional().describe('Path to a YAML workflow file'),
        yaml: z.string().optional().describe('Inline YAML workflow content (alternative to filePath)'),
        variables: z.record(z.string(), z.string()).optional(),
        reportHtmlPath: z.string().optional(),
        stopOnFailure: z.boolean().optional().default(true),
        healPolicy: z
          .enum(['auto', 'safe_only', 'review_all'])
          .optional()
          .default('auto')
          .describe('Heal-as-Diff policy: "auto" (apply & emit diff), "safe_only" (block high-risk heals), or "review_all" (block all heals for human review)'),
        seedPath: z.string().optional().describe('Optional Auth/Session Seed JSON to restore before step 1'),
      },
    },
    async (args) => {
      try {
        if (!args.filePath && !args.yaml) {
          return errText('Provide either "filePath" or "yaml".');
        }
        const rawYaml = args.yaml ?? (await fs.readFile(args.filePath!, 'utf8'));
        const flow = parseFlowYaml(rawYaml);
        const report = await replayFlow(session, flow, {
          stopOnFailure: args.stopOnFailure,
          variables: args.variables,
          captureStepSnapshots: Boolean(args.reportHtmlPath),
          sourceFilePath: args.filePath,
          healPolicy: args.healPolicy,
          seedPath: args.seedPath,
        });

        let savedHtml: string | undefined;
        if (args.reportHtmlPath) {
          savedHtml = await writeHtmlReport(args.reportHtmlPath, renderFlowSuiteHtml([report]));
        }

        const lines: string[] = [
          `Flow "${report.flowName}": ${report.passed ? 'PASSED' : 'FAILED'} (${report.completedSteps}/${report.totalSteps} steps, healed=${report.healedStepsCount}, highRiskHeals=${report.highRiskHealsCount}, ${report.durationMs}ms)`,
          ...(report.healedYamlPath ? [`Auto-healed YAML saved: ${report.healedYamlPath}`] : []),
          ...(report.lockedYamlPath ? [`Goal-locked YAML saved: ${report.lockedYamlPath}`] : []),
          ...(savedHtml ? [`HTML Trace Report: ${savedHtml}`] : []),
          '',
        ];
        for (const o of report.outcomes) {
          lines.push(
            `${o.ok ? 'PASS' : 'FAIL'} #${o.stepIndex} [${o.action}] ${o.name} (${o.durationMs}ms)${
              o.ok && o.detail ? ` — ${o.detail}` : ''
            }${o.error ? ` — ERROR: ${o.error}` : ''}`
          );
        }
        if (report.healDiffText) {
          lines.push('', report.healDiffText);
        }
        if (report.failureSnapshotText) {
          lines.push('\n## Failure UI Snapshot');
          lines.push(report.failureSnapshotText);
        }

        return {
          isError: !report.passed,
          content: [{ type: 'text' as const, text: lines.join('\n') }],
        };
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 20. os_window_list (Windows UIA / macOS AX)
  server.registerTool(
    'os_window_list',
    {
      description:
        'List visible desktop windows and native OS dialogs via Windows UI Automation or macOS Accessibility.',
      inputSchema: {
        pid: z.number().int().optional(),
        titleIncludes: z.string().optional(),
        className: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const wins =
          process.platform === 'darwin'
            ? await listMacosWindows(args)
            : await listOsWindows(args);
        if (wins.length === 0) return okText('No matching visible OS windows found.');
        const lines = wins.map(
          (w) =>
            `- ${w.handle} | pid=${w.pid} | "${w.title}" | class=${w.className} | ${w.bbox.width}x${w.bbox.height}`
        );
        return okText(`OS Windows (${wins.length}):\n${lines.join('\n')}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 21. os_ui_snapshot (Windows UIA / macOS AX)
  server.registerTool(
    'os_ui_snapshot',
    {
      description:
        'Capture a zero-screenshot native accessibility control tree (@os1..@osN) via Windows UIA or macOS AXUIElement.',
      inputSchema: {
        handle: z.string().optional(),
        pid: z.number().int().optional(),
        titleIncludes: z.string().optional(),
        maxElements: z.number().int().min(10).max(400).optional().default(120),
        maxDepth: z.number().int().min(1).max(24).optional().default(8),
        scopeAutomationId: z.string().optional().describe('Optional Windows UIA AutomationId subtree root'),
        scopeName: z.string().optional().describe('Optional Windows UIA Name subtree root'),
        adaptiveDepth: z
          .boolean()
          .optional()
          .default(true)
          .describe('Automatically expand depth up to 24 if shallow UIA tree hits depth limit with few controls'),
      },
    },
    async (args) => {
      try {
        const res =
          process.platform === 'darwin'
            ? await inspectMacosWindow(args)
            : await inspectOsWindow(args);
        return okText(res.formatted);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 22. os_ui_act (Windows UIA / macOS AX)
  server.registerTool(
    'os_ui_act',
    {
      description:
        'Interact with a native desktop control via Windows UIA or macOS AXUIElement patterns (invoke, set_value, toggle, select, focus, send_keys).',
      inputSchema: {
        handle: z.string().optional(),
        pid: z.number().int().optional(),
        titleIncludes: z.string().optional(),
        name: z.string().optional(),
        automationId: z.string().optional(),
        controlType: z.string().optional(),
        action: z.enum(['invoke', 'set_value', 'toggle', 'select', 'focus', 'send_keys']),
        value: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const res =
          process.platform === 'darwin'
            ? await actMacosControl(args)
            : await actOsControl(args);
        return okText(`OK (${args.action}): ${res.matched ?? 'window'} — ${res.detail}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 23. ui_inspect (Deep CSS, Box Model, WCAG Contrast, Alignment & State Diff)
  server.registerTool(
    'ui_inspect',
    {
      description:
        'Inspect computed CSS, box model, flex/grid layout, typography, colors, WCAG 2.1 contrast ratio, hit-target size, relative alignment/overlap vs another element, and real hover/focus state style diffs.',
      inputSchema: {
        ref: z.string().optional().describe('Element ref from ui_snapshot, e.g. "@e3"'),
        locator: locatorSchema.optional(),
        compareWithRef: z.string().optional().describe('Second element ref to compute relative dx/dy/gap/alignment/overlap'),
        compareWithLocator: locatorSchema.optional().describe('Second element locator for relative geometry comparison'),
        checkHover: z.boolean().optional().default(false).describe('Move pointer over element to measure real :hover style changes'),
        checkFocus: z.boolean().optional().default(false).describe('Focus element to measure real :focus/:focus-visible style changes'),
      },
    },
    async (args) => {
      try {
        const compareWith =
          args.compareWithRef || args.compareWithLocator
            ? { ref: args.compareWithRef, locator: args.compareWithLocator }
            : undefined;
        const info = await session.inspectElement({
          ref: args.ref,
          locator: args.locator,
          compareWith,
          checkHover: args.checkHover,
          checkFocus: args.checkFocus,
        });
        if (!info.found) {
          return errText(info.error ?? 'Target element not found');
        }
        return okText(formatStyleInspection(info));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 24. ui_ux_audit (10-Dimension Automated UI/UX Audit + Deep WCAG 2.2 AA)
  server.registerTool(
    'ui_ux_audit',
    {
      description:
        'Run automated UI/UX + WCAG 2.2 AA audit: contrast, overlap, misalignment, truncation, overflow, clipped overlays, hit-target sizing, broken media, typography, keyboard Tab traversal / focus-trap / focus-indicator, prefers-reduced-motion, and forced-colors.',
      inputSchema: {
        scope: z.string().optional().describe('CSS selector or "top-layer" to scope audit'),
        preferTopLayer: z.boolean().optional().default(false).describe('Automatically scope to active modal/menu if open'),
        includeA11yDeep: z
          .boolean()
          .optional()
          .default(true)
          .describe('Run deep WCAG 2.2 AA keyboard Tab traversal, focus-trap, reduced-motion, and high-contrast checks (default: true)'),
        maxTabSteps: z.number().int().min(4).max(50).optional().default(20).describe('Max Tab steps during keyboard focus audit'),
      },
    },
    async (args) => {
      try {
        const report = await session.auditUx(args);
        return okText(formatUxAuditReport(report));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 25. ui_viewport (Responsive Viewport & Theme/Motion/Contrast Emulation)
  server.registerTool(
    'ui_viewport',
    {
      description:
        'Resize/emulate responsive viewport dimensions, deviceScaleFactor, prefers-color-scheme, prefers-reduced-motion, forced-colors, and prefers-contrast, with optional immediate UX audit.',
      inputSchema: {
        width: z.number().int().min(200).max(4096).optional().describe('Viewport width in px'),
        height: z.number().int().min(200).max(4096).optional().describe('Viewport height in px'),
        deviceScaleFactor: z.number().min(0.5).max(4).optional().describe('Device pixel ratio (e.g. 1, 2)'),
        colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('Emulate prefers-color-scheme'),
        reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('Emulate prefers-reduced-motion'),
        forcedColors: z.enum(['active', 'none']).optional().describe('Emulate forced-colors media feature'),
        prefersContrast: z.enum(['more', 'less', 'no-preference']).optional().describe('Emulate prefers-contrast media feature'),
        reset: z.boolean().optional().default(false).describe('Clear viewport and media emulation overrides'),
        auditAfter: z.boolean().optional().default(false).describe('Immediately run ui_ux_audit after applying viewport/theme changes'),
      },
    },
    async (args) => {
      try {
        const vp = await session.setViewport(args);
        const header = `Viewport updated: ${vp.width}x${vp.height} @${vp.deviceScaleFactor}x${
          vp.colorScheme ? ` | colorScheme=${vp.colorScheme}` : ''
        }${vp.reducedMotion ? ` | reducedMotion=${vp.reducedMotion}` : ''}`;
        if (args.auditAfter) {
          const audit = await session.auditUx();
          return okText(`${header}\n\n${formatUxAuditReport(audit)}`);
        }
        return okText(header);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 26. ui_screenshot (On-Demand Visual Verification for Viewport or Element)
  server.registerTool(
    'ui_screenshot',
    {
      description:
        'Capture an on-demand screenshot (full viewport or cropped around a specific element with padding) via CDP for visual UX verification when semantic trees are not enough.',
      inputSchema: {
        ref: z.string().optional().describe('Element ref from ui_snapshot to crop around'),
        locator: locatorSchema.optional().describe('Semantic locator to crop around'),
        padding: z.number().int().min(0).max(200).optional().default(8).describe('Padding in px around target element'),
        format: z.enum(['jpeg', 'png', 'webp']).optional().default('jpeg'),
        quality: z.number().int().min(10).max(100).optional().default(80),
        savePath: z.string().optional().describe('Optional file path to save the screenshot image'),
      },
    },
    async (args) => {
      try {
        const shot = await session.captureScreenshot(args);
        const meta = `Captured ${shot.mimeType} screenshot${
          shot.width && shot.height ? ` (${shot.width}x${shot.height})` : ''
        }${shot.savedPath ? ` -> ${shot.savedPath}` : ''}`;
        return {
          content: [
            { type: 'image' as const, data: shot.base64, mimeType: shot.mimeType },
            { type: 'text' as const, text: meta },
          ],
        };
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 28. session_seed (Auth / Session Seed Save & Restore)
  server.registerTool(
    'session_seed',
    {
      description:
        'Save or restore an Auth/Session Seed (cookies, localStorage/sessionStorage, and optional sandbox user-data snapshot) to skip repetitive login flows.',
      inputSchema: {
        action: z.enum(['save', 'load']).describe('"save" captures current session state; "load" restores it'),
        path: z.string().describe('Path to the session seed JSON file'),
        name: z.string().optional().describe('Optional label when saving a seed'),
        includeSessionStorage: z.boolean().optional().default(true),
        includeSandboxSnapshot: z.boolean().optional().describe('Also snapshot isolated sandbox user dir when saving'),
        reloadAfter: z.boolean().optional().default(true).describe('Reload page after restoring seed so app reads restored auth'),
        navigateToSavedUrl: z.boolean().optional().default(false).describe('Navigate to the saved URL after restoring seed'),
      },
    },
    async (args) => {
      try {
        if (args.action === 'save') {
          const res = await session.saveSessionSeed(args.path, {
            name: args.name,
            includeSessionStorage: args.includeSessionStorage,
            includeSandboxSnapshot: args.includeSandboxSnapshot,
          });
          return okText(
            `Saved session seed to ${res.savedPath} (cookies=${res.bundle.cookies.length}, origins=${res.bundle.origins.length}${
              res.bundle.sandboxSnapshotDir ? `, sandboxSnapshot=${res.bundle.sandboxSnapshotDir}` : ''
            })`
          );
        }
        const res = await session.loadSessionSeed(args.path, {
          reloadAfter: args.reloadAfter,
          navigateToSavedUrl: args.navigateToSavedUrl,
        });
        return okText(
          `Loaded session seed from ${args.path} (cookies=${res.appliedCookies}, origins=${res.appliedOrigins}, reloaded=${res.reloaded})`
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  return { server, session };
}
