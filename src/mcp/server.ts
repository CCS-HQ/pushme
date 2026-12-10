import fs from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { exploreApp } from '../ai/explorer.js';
import { analyzeProject } from '../analyzer/index.js';
import { exportFlowToFile, parseFlowYaml, replayFlow } from '../flow/flow-engine.js';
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
  '5. Live Viewer & Replay: enabled by default at http://127.0.0.1:19888 (check app_status.liveUrl) with a Tested Pages coverage panel. Avoid ui_screenshot unless visually verifying pixels.',
  '',
  'DEEP COVERAGE & REPORTING RULE (fast launch != shallow test):',
  '1. After launching & dismissing any onboarding modal, run app_explore({ maxViews: 25, maxDepth: 2 }) to traverse top-level groups, sub-navs, tabs, and safe dialogs.',
  '2. Check "Unvisited / Remaining Candidates" returned by app_explore; manually visit any remaining core functional modules, Level-2 sub-pages/tabs, and execute at least 1-2 sandbox-safe form/toggle round-trips (fill -> submit -> verify -> cleanup, not just cancel).',
  '3. Run ui_ux_audit on 3-4 distinct core pages (plus settings) and ui_diagnostics before app_close({ terminateApp: true }).',
  '4. Final test report MUST include a Markdown Page Coverage Matrix (Page Path | Depth | Verified Flows | UX Score | Issues), list unvisited nav entries, and share the Live Viewer Tested Pages URL.',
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
        'Capture zero-screenshot semantic UI tree (roles, labels, values, @e1..@eN refs, activeTopLayer, scrollbars, and geometric layout issues). Supports preferTopLayer=true or scope="top-layer" to focus on open dialogs/menus.',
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
        'Search interactive elements in the active window by text, role, data-testid, or CSS selector.',
      inputSchema: {
        text: z.string().optional(),
        role: z.string().optional(),
        testId: z.string().optional(),
        css: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional().default(20),
      },
    },
    async (args) => {
      try {
        const res = await session.queryElements(args);
        if (res.error) return errText(res.error);
        if (res.matches.length === 0) return okText('No matching interactive elements found.');
        const lines = res.matches.map((el) => {
          const flags = Object.entries(el.states)
            .filter(([k, v]) => k !== 'inViewport' && v !== undefined && v !== false)
            .map(([k, v]) => (v === true ? k : `${k}=${v}`));
          if (!el.states.inViewport) flags.push('offscreen');
          return `- ${el.ref} ${el.role} "${el.name}"${el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : ''}${
            el.testId ? ` testid=${el.testId}` : ''
          }${flags.length ? ` [${flags.join(', ')}]` : ''}`;
        });
        return okText(`Matched ${res.total} element(s) (showing ${res.matches.length}):\n${lines.join('\n')}`);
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
        'Perform a real trusted user action (including drag_and_drop for @dnd-kit, scroll_until_visible for virtualized lists, and editor_set for CodeMirror/Monaco). Automatically returns incremental UI Diff + Tauri IPC traces + errors.',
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
        ]),
        ref: z.string().optional().describe('Short element ref from ui_snapshot, e.g. "@e5"'),
        locator: locatorSchema.optional(),
        targetRef: z.string().optional().describe('Destination element ref for drag_and_drop'),
        targetLocator: locatorSchema.optional().describe('Destination locator for drag_and_drop or scroll_until_visible'),
        offsetX: z.number().optional().describe('Horizontal drag offset in px when targetRef is omitted'),
        offsetY: z.number().optional().describe('Vertical drag offset in px when targetRef is omitted'),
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
        'Inspect Tauri invoke() IPC call traces (command, mocked flag, latency, errors), WebView console errors/logs, layout issues, and process logs.',
      inputSchema: {
        includeAllConsoleLogs: z.boolean().optional().default(false),
        limit: z.number().int().min(5).max(150).optional().default(40),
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

  // 14. ipc_mock (Zero-intrusive Tauri / Electron IPC & Web fetch/XHR Mock)
  server.registerTool(
    'ipc_mock',
    {
      description:
        'Zero-intrusively mock any Tauri invoke(), Electron ipcRenderer.invoke(), or Web fetch/XHR endpoint (supports exact paths, "METHOD /path", and * wildcards) without editing target source code.',
      inputSchema: {
        command: z
          .string()
          .describe('IPC command/channel or HTTP endpoint pattern, e.g. "get_providers", "GET /api/tasks", or "/api/projects/*"'),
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
      },
    },
    async (args) => {
      try {
        const res = await session.mockIpc(args);
        return okText(
          `Mocked ${args.transport} "${args.command}" (${args.error ? `error=${JSON.stringify(args.error)}` : 'ok'}, once=${args.once}). Active mocks: ${res.activeCount}`
        );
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

  // 17. app_explore (Autonomous Multi-Level Project Explorer)
  server.registerTool(
    'app_explore',
    {
      description:
        'Autonomously explore the connected Web, Electron, or Tauri app across multiple levels (balanced top-level groups, dynamic sub-navigation, in-page tabs, and safe dialogs): filters nav noise, deduplicates views, checks layout/errors, reports unvisited candidates, and synthesizes a smoke YAML.',
      inputSchema: {
        projectRoot: z.string().optional().describe('Optional source root for i18n + command context'),
        maxViews: z.number().int().min(1).max(60).optional().default(20),
        maxDepth: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .default(2)
          .describe('Traversal depth: 1=top-level only, 2=top + sub-nav/tabs/dialogs (default), 3=deeper'),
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

        const viewLines = rep.discoveredViews.map((v) => {
          const indent = '  '.repeat(Math.min(3, v.depth ?? 0));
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
          ...viewLines,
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
        'Export the semantic user actions performed in the current session into a reusable YAML test workflow.',
      inputSchema: {
        name: z.string(),
        description: z.string().optional(),
        outputPath: z.string().optional(),
        clearAfterExport: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const steps = session.getRecordedSteps();
        if (steps.length === 0) {
          return errText('No recorded steps yet. Perform actions with ui_act first.');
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

  // 19. flow_replay (Proactive Auto-Healing enabled by default)
  server.registerTool(
    'flow_replay',
    {
      description:
        'Replay a YAML workflow (supports deterministic locators, natural-language goal steps, mock_ipc steps, and ${VAR} interpolation). Proactively auto-heals broken locators using i18n/semantic matching and optional LLM without requiring any extra flag.',
      inputSchema: {
        filePath: z.string().optional().describe('Path to a YAML workflow file'),
        yaml: z.string().optional().describe('Inline YAML workflow content (alternative to filePath)'),
        variables: z.record(z.string(), z.string()).optional(),
        reportHtmlPath: z.string().optional(),
        stopOnFailure: z.boolean().optional().default(true),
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
        });

        let savedHtml: string | undefined;
        if (args.reportHtmlPath) {
          savedHtml = await writeHtmlReport(args.reportHtmlPath, renderFlowSuiteHtml([report]));
        }

        const lines: string[] = [
          `Flow "${report.flowName}": ${report.passed ? 'PASSED' : 'FAILED'} (${report.completedSteps}/${report.totalSteps} steps, healed=${report.healedStepsCount}, ${report.durationMs}ms)`,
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
        maxDepth: z.number().int().min(1).max(16).optional().default(8),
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

  // 24. ui_ux_audit (10-Dimension Automated UI/UX Audit)
  server.registerTool(
    'ui_ux_audit',
    {
      description:
        'Run a 10-dimension automated UI/UX audit: WCAG 2.1 contrast, element overlap, sibling misalignment, text truncation, horizontal overflow, clipped overlays, hit-target sizing (<24px), broken/empty media, theme & heading hierarchy, and UX score (0-100).',
      inputSchema: {
        scope: z.string().optional().describe('CSS selector or "top-layer" to scope audit'),
        preferTopLayer: z.boolean().optional().default(false).describe('Automatically scope to active modal/menu if open'),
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

  // 25. ui_viewport (Responsive Viewport & Theme/Motion Emulation)
  server.registerTool(
    'ui_viewport',
    {
      description:
        'Resize/emulate responsive viewport dimensions, deviceScaleFactor, prefers-color-scheme (light/dark), and prefers-reduced-motion, with optional immediate UX audit.',
      inputSchema: {
        width: z.number().int().min(200).max(4096).optional().describe('Viewport width in px'),
        height: z.number().int().min(200).max(4096).optional().describe('Viewport height in px'),
        deviceScaleFactor: z.number().min(0.5).max(4).optional().describe('Device pixel ratio (e.g. 1, 2)'),
        colorScheme: z.enum(['light', 'dark', 'no-preference']).optional().describe('Emulate prefers-color-scheme'),
        reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('Emulate prefers-reduced-motion'),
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

  return { server, session };
}
