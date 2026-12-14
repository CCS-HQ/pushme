import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { findLocalSemanticCandidate } from '../src/ai/auto-healer.js';
import { exploreApp } from '../src/ai/explorer.js';
import { analyzeProject, detectProjectType, formatAppMapMarkdown } from '../src/analyzer/index.js';
import { analyzeTauriProject } from '../src/analyzer/tauri-analyzer.js';
import { compareAuditReports, formatBaselineDiffMarkdown } from '../src/audit/baseline-diff.js';
import { BridgeClient } from '../src/bridge/bridge-client.js';
import {
  filterAndSortCdpTargets,
  findFreePort,
  inspectTauriBinaryFreshness,
  parseTauriProjectLaunchMeta,
  resolveTargetKind,
} from '../src/cdp/launcher.js';
import { parseFlowYaml, recordedStepsToFlow, serializeFlowYaml } from '../src/flow/flow-engine.js';
import { exportFlowToPlaywright } from '../src/flow/playwright-exporter.js';
import {
  extractLogicalPageInfo,
  isNavNoiseLabel,
  isTransientLoadingSnapshot,
} from '../src/live/page-tracker.js';
import { createPushmeMcpServer, PUSHME_MCP_INSTRUCTIONS } from '../src/mcp/server.js';
import {
  PROBE_SCRIPT,
} from '../src/probe/probe-script.js';
import {
  computeSnapshotDiff,
  formatSemanticSnapshot,
  formatSnapshotDiff,
  formatStyleInspection,
  formatUxAuditReport,
} from '../src/probe/snapshot-formatter.js';
import { renderAuditHtml, renderFlowSuiteHtml } from '../src/report/html-report.js';
import { createSandbox } from '../src/sandbox/sandbox-manager.js';
import type { AppAuditReport, AppMap, RawUiSnapshot, RecordedStep } from '../src/types.js';

describe('snapshot-formatter', () => {
  const baseSnap: RawUiSnapshot = {
    capturedAt: 1000,
    title: 'Demo Tauri App',
    url: 'http://localhost:1420/settings',
    route: '/settings',
    viewport: { width: 1280, height: 800 },
    activeElementRef: '@e2',
    tree: [
      {
        kind: 'landmark',
        role: 'navigation',
        name: '侧边栏',
        children: [
          { kind: 'interactive', role: 'link', ref: '@e1', name: '首页' },
          { kind: 'interactive', role: 'link', ref: '@e2', name: '设置', flags: ['current=page', 'focused'] },
        ],
      },
      {
        kind: 'landmark',
        role: 'main',
        children: [
          { kind: 'heading', role: 'heading', level: 1, text: '代理设置' },
          { kind: 'interactive', role: 'switch', ref: '@e3', name: '启用代理', flags: ['unchecked'] },
        ],
      },
    ],
    elements: [
      {
        ref: '@e1',
        role: 'link',
        tag: 'a',
        name: '首页',
        states: { inViewport: true },
        bbox: { x: 10, y: 10, width: 80, height: 32 },
        locator: { role: 'link', name: '首页', tag: 'a' },
      },
      {
        ref: '@e2',
        role: 'link',
        tag: 'a',
        name: '设置',
        states: { inViewport: true, current: 'page', focused: true },
        bbox: { x: 10, y: 50, width: 80, height: 32 },
        locator: { role: 'link', name: '设置', tag: 'a' },
      },
      {
        ref: '@e3',
        role: 'switch',
        tag: 'button',
        name: '启用代理',
        states: { inViewport: true, checked: false },
        bbox: { x: 200, y: 100, width: 44, height: 24 },
        locator: { role: 'switch', name: '启用代理', tag: 'button' },
      },
    ],
    scrollables: [],
    layoutIssues: [
      { type: 'truncated', ref: '@e1', target: 'link "首页"', detail: 'Text overflows width' },
    ],
    stats: { totalInteractive: 3, visibleInteractive: 3, totalNodes: 10 },
  };

  it('formats a compact semantic snapshot with layout audit', () => {
    const text = formatSemanticSnapshot(baseSnap);
    expect(text).toContain('window: "Demo Tauri App" (1280x800) | route: /settings');
    expect(text).toContain('switch "启用代理" [@e3, unchecked]');
    expect(text).toContain('layout_issues (1):');
    expect(text).toContain('[truncated] @e1');
  });

  it('computes accurate incremental diff between snapshots', () => {
    const nextSnap: RawUiSnapshot = {
      ...baseSnap,
      capturedAt: 2000,
      tree: [
        ...baseSnap.tree,
        { kind: 'alert', role: 'alert', text: '代理已开启' },
      ],
      elements: [
        baseSnap.elements[0],
        baseSnap.elements[1],
        {
          ...baseSnap.elements[2],
          states: { inViewport: true, checked: true },
        },
      ],
    };

    const diff = computeSnapshotDiff(baseSnap, nextSnap);
    expect(diff.hasChanges).toBe(true);
    expect(diff.changedElements.length).toBe(1);
    expect(diff.changedElements[0]).toContain('checked=true');
    expect(diff.newAlerts).toEqual(['代理已开启']);

    const diffText = formatSnapshotDiff(diff, [
      { id: 1, cmd: 'set_proxy_enabled', transport: 'tauri', status: 'ok', mocked: true, durationMs: 8, timestamp: 1500 },
      { id: 2, cmd: 'GET /api/tasks', transport: 'fetch', method: 'GET', statusCode: 200, status: 'ok', durationMs: 12, timestamp: 1505 },
    ]);
    expect(diffText).toContain('! alerts: "代理已开启"');
    expect(diffText).toContain('set_proxy_enabled [ok mocked 8ms]');
    expect(diffText).toContain('GET /api/tasks [ok fetch 200 12ms]');
  });
});

describe('tauri-analyzer (with i18n and navigation graph)', () => {
  it('scans a Tauri v2 project and extracts commands, routes, i18n bidirectional aliases, and navigation graph', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-analyzer-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'src', 'pages'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'src', 'i18n', 'locales'), { recursive: true });

      await fs.writeFile(
        path.join(tmpDir, 'src-tauri', 'tauri.conf.json'),
        JSON.stringify({
          productName: 'SampleTauriApp',
          app: {
            windows: [{ label: 'main', title: 'Sample Main', width: 1200, height: 800 }],
          },
        }),
        'utf8'
      );

      await fs.writeFile(
        path.join(tmpDir, 'src-tauri', 'src', 'commands.rs'),
        `
#[tauri::command]
pub async fn list_providers(state: tauri::State<'_, AppState>) -> Result<Vec<Provider>, String> {
    Ok(vec![])
}

#[tauri::command]
fn save_settings(enabled: bool) -> Result<(), String> {
    Ok(())
}
`,
        'utf8'
      );

      await fs.writeFile(
        path.join(tmpDir, 'src', 'i18n', 'locales', 'zh.json'),
        JSON.stringify({ nav: { settings: '设置', providers: '供应商' } }),
        'utf8'
      );
      await fs.writeFile(
        path.join(tmpDir, 'src', 'i18n', 'locales', 'en.json'),
        JSON.stringify({ nav: { settings: 'Settings', providers: 'Providers' } }),
        'utf8'
      );

      await fs.writeFile(
        path.join(tmpDir, 'src', 'App.tsx'),
        `
export function App() {
  const go = () => setActiveView("mcp");
  return (
    <Routes>
      <Route path="/" element={<HomePage />} />
      <Route path="/settings" element={<SettingsPage />} />
    </Routes>
  );
}
`,
        'utf8'
      );

      await fs.writeFile(
        path.join(tmpDir, 'src', 'pages', 'SettingsDialog.tsx'),
        `
import { invoke } from '@tauri-apps/api/core';
export function SettingsDialog() {
  const onSave = () => invoke('save_settings', { enabled: true });
  return <div role="dialog"><button data-testid="save-settings-btn" onClick={onSave}>Save</button></div>;
}
`,
        'utf8'
      );

      const { appMap, markdownSummary, savedPath } = await analyzeTauriProject(tmpDir, {
        saveToFile: true,
      });

      expect(appMap.appName).toBe('SampleTauriApp');
      expect(appMap.projectType).toBe('tauri');
      expect(appMap.framework).toBe('tauri-v2');
      expect(appMap.windows).toHaveLength(1);
      expect(appMap.commands.map((c) => c.name)).toEqual(['list_providers', 'save_settings']);
      expect(appMap.routes.map((r) => r.path)).toEqual(['/', '/settings']);
      expect(appMap.testIds.map((t) => t.id)).toEqual(['save-settings-btn']);
      expect(appMap.invokeEdges.map((e) => e.command)).toEqual(['save_settings']);
      expect(appMap.i18nLocales).toEqual(['en', 'zh']);
      expect(appMap.i18nAliases['设置']).toContain('Settings');
      expect(appMap.i18nAliases['settings']).toContain('设置');
      expect(appMap.navigationGraph.some((n) => n.kind === 'modal' && n.label === 'SettingsDialog')).toBe(true);
      expect(appMap.navigationGraph.some((n) => n.kind === 'view' && n.label === 'mcp')).toBe(true);
      expect(savedPath).toBeTruthy();
      expect(markdownSummary).toContain('i18n Locales & Bidirectional Aliases');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-detects and analyzes Web monorepo and Electron projects via analyzeProject()', async () => {
    const webDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-web-analyzer-'));
    const electronDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-electron-analyzer-'));
    try {
      // Web monorepo (Next.js / TanStack + apps/web/src + locales)
      await fs.mkdir(path.join(webDir, 'apps', 'web', 'src', 'routes'), { recursive: true });
      await fs.mkdir(path.join(webDir, 'apps', 'web', 'public', 'locales'), { recursive: true });
      await fs.writeFile(
        path.join(webDir, 'package.json'),
        JSON.stringify({ name: 'sample-web-monorepo', dependencies: { react: '^19.0.0', '@tanstack/react-router': '^1.0.0' } }),
        'utf8'
      );
      await fs.writeFile(
        path.join(webDir, 'apps', 'web', 'src', 'routes', 'projects.tsx'),
        `
export const Route = createFileRoute('/projects')({ component: ProjectsPage });
export function ProjectsPage() {
  const load = () => fetch('/api/projects');
  return <button data-testid="new-project-btn" onClick={load}>New Project</button>;
}
`,
        'utf8'
      );
      await fs.writeFile(
        path.join(webDir, 'apps', 'web', 'public', 'locales', 'en.json'),
        JSON.stringify({ projects: 'Projects' }),
        'utf8'
      );
      await fs.writeFile(
        path.join(webDir, 'apps', 'web', 'public', 'locales', 'zh.json'),
        JSON.stringify({ projects: '项目' }),
        'utf8'
      );

      expect(await detectProjectType(webDir)).toBe('web');
      const webRes = await analyzeProject(webDir);
      expect(webRes.appMap.projectType).toBe('web');
      expect(webRes.appMap.framework).toBe('tanstack-router');
      expect(webRes.appMap.routes.some((r) => r.path === '/projects')).toBe(true);
      expect(webRes.appMap.commands.some((c) => c.kind === 'http' && c.name === 'FETCH /api/projects')).toBe(true);
      expect(webRes.appMap.i18nAliases['项目']).toContain('Projects');

      // Electron project
      await fs.mkdir(path.join(electronDir, 'src', 'main'), { recursive: true });
      await fs.mkdir(path.join(electronDir, 'src', 'renderer'), { recursive: true });
      await fs.writeFile(
        path.join(electronDir, 'package.json'),
        JSON.stringify({ name: 'sample-electron', devDependencies: { electron: '^33.0.0' } }),
        'utf8'
      );
      await fs.writeFile(
        path.join(electronDir, 'src', 'main', 'index.ts'),
        `
const win = new BrowserWindow({ width: 1024, height: 768, title: 'Electron Demo' });
ipcMain.handle('app:get-version', async () => '1.0.0');
`,
        'utf8'
      );
      await fs.writeFile(
        path.join(electronDir, 'src', 'renderer', 'App.tsx'),
        `
export function App() {
  const load = () => ipcRenderer.invoke('app:get-version');
  return <button data-testid="version-btn" onClick={load}>Version</button>;
}
`,
        'utf8'
      );

      expect(await detectProjectType(electronDir)).toBe('electron');
      const elRes = await analyzeProject(electronDir);
      expect(elRes.appMap.projectType).toBe('electron');
      expect(elRes.appMap.windows[0]?.title).toBe('Electron Demo');
      expect(elRes.appMap.commands.some((c) => c.kind === 'electron' && c.name === 'app:get-version')).toBe(true);
      expect(elRes.appMap.invokeEdges.some((e) => e.command === 'app:get-version')).toBe(true);
    } finally {
      await fs.rm(webDir, { recursive: true, force: true });
      await fs.rm(electronDir, { recursive: true, force: true });
    }
  });
});

describe('multi-target launcher helpers', () => {
  it('resolves targetKind accurately for web, tauri, electron, and cdp', async () => {
    expect(await resolveTargetKind({ url: 'http://localhost:3000' })).toBe('web');
    expect(await resolveTargetKind({ cdpPort: 9222 })).toBe('cdp');
    expect(await resolveTargetKind({ command: 'npx electron .' })).toBe('electron');

    const tauriDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-kind-tauri-'));
    try {
      await fs.mkdir(path.join(tauriDir, 'src-tauri'), { recursive: true });
      await fs.writeFile(path.join(tauriDir, 'src-tauri', 'tauri.conf.json'), '{}', 'utf8');
      expect(await resolveTargetKind({ command: 'pnpm tauri dev', cwd: tauriDir })).toBe('tauri');
    } finally {
      await fs.rm(tauriDir, { recursive: true, force: true });
    }
  });

  it('filters out devtools/extension CDP targets and sorts real pages before about:blank', () => {
    const filtered = filterAndSortCdpTargets([
      { id: '1', type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://1' },
      { id: '2', type: 'page', title: 'Ext', url: 'chrome-extension://abc/bg.html', webSocketDebuggerUrl: 'ws://2' },
      { id: '3', type: 'page', title: 'Blank', url: 'about:blank', webSocketDebuggerUrl: 'ws://3' },
      { id: '4', type: 'page', title: 'App', url: 'http://127.0.0.1:3000/', webSocketDebuggerUrl: 'ws://4' },
    ]);
    expect(filtered.map((t) => t.id)).toEqual(['4', '3']);
  });
});

describe('sandbox-manager', () => {
  it('isolates env directories, seeds fixtures, and restores mutated host paths cleanly', async () => {
    const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-host-cfg-'));
    const seedFile = path.join(hostDir, 'seed-src.json');
    const hostConfig = path.join(hostDir, 'config.json');
    await fs.writeFile(seedFile, '{"seeded":true}', 'utf8');
    await fs.writeFile(hostConfig, '{"original":true}', 'utf8');

    const sandbox = await createSandbox({
      isolateUserDirs: true,
      sandboxEnvDirs: { CUSTOM_CFG: 'custom' },
      seedPaths: { [seedFile]: 'custom/imported.json' },
      backupPaths: [hostConfig],
    });

    try {
      expect(sandbox.rootDir).toBeTruthy();
      expect(sandbox.envOverrides.HOME).toContain('home');
      expect(sandbox.envOverrides.CUSTOM_CFG).toContain('custom');

      const seededContent = await fs.readFile(path.join(sandbox.rootDir!, 'custom', 'imported.json'), 'utf8');
      expect(seededContent).toBe('{"seeded":true}');

      // Mutate hostConfig during test
      await fs.writeFile(hostConfig, '{"corrupted_by_test":true}', 'utf8');
    } finally {
      await sandbox.restore();
    }

    // Verify original hostConfig was restored and sandbox dir removed
    const restored = await fs.readFile(hostConfig, 'utf8');
    expect(restored).toBe('{"original":true}');
    await expect(fs.access(sandbox.rootDir!)).rejects.toThrow();
    await fs.rm(hostDir, { recursive: true, force: true });
  });

  it('preserves USERPROFILE while isolating HOME/APPDATA/LOCALAPPDATA when preserveUserProfile is true', async () => {
    const sandbox = await createSandbox({
      isolateUserDirs: true,
      preserveUserProfile: true,
      sandboxEnvDirs: { APP_TEST_HOME: 'home' },
    });
    try {
      expect(sandbox.envOverrides.HOME).toContain('home');
      expect(sandbox.envOverrides.APPDATA).toContain('appdata');
      expect(sandbox.envOverrides.LOCALAPPDATA).toContain('localappdata');
      expect(sandbox.envOverrides.APP_TEST_HOME).toContain('home');
      expect(sandbox.envOverrides.USERPROFILE).toBeUndefined();
    } finally {
      await sandbox.restore();
    }
  });
});

describe('audit baseline-diff and CI gates', () => {
  const makeAudit = (overrides: Partial<AppAuditReport> = {}): AppAuditReport => ({
    target: 'CC Switch',
    auditedAt: '2026-12-01T00:00:00Z',
    durationMs: 1000,
    startupIpcCalls: Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      cmd: 'get_providers',
      transport: 'tauri' as const,
      status: 'ok' as const,
      timestamp: 1000,
    })),
    startupDuplicateIpcBursts: [{ cmd: 'get_providers', count: 10 }],
    processStderr: [],
    processStdoutWarnings: [],
    views: [
      {
        viewName: 'MCP',
        clicked: true,
        durationMs: 200,
        route: '/',
        interactiveCount: 20,
        unlabeledInteractive: [],
        layoutIssues: [],
        ipcCalls: [{ id: 20, cmd: 'get_mcp', transport: 'tauri' as const, status: 'ok', timestamp: 2000 }],
        ipcErrors: [],
        slowIpcCalls: [],
        duplicateIpcBursts: [],
        consoleErrors: [],
        consoleWarnings: [],
        snapshotText: '',
      },
    ],
    ...overrides,
  });

  it('passes CI gate when IPC bursts are resolved and counts decrease', () => {
    const base = makeAudit();
    const improved = makeAudit({
      auditedAt: '2026-12-01T01:00:00Z',
      startupIpcCalls: [{ id: 1, cmd: 'get_providers', transport: 'tauri' as const, status: 'ok', timestamp: 1000 }],
      startupDuplicateIpcBursts: [],
    });

    const diff = compareAuditReports(base, improved);
    expect(diff.gatePassed).toBe(true);
    expect(diff.startupIpcDeltaPct).toBe(-90);
    expect(diff.startupResolvedBursts).toEqual([{ cmd: 'get_providers', count: 10 }]);
    expect(formatBaselineDiffMarkdown(diff)).toContain('CI 门禁结论: **PASS**');
  });

  it('fails CI gate when regression introduces new IPC errors or duplicate bursts', () => {
    const base = makeAudit();
    const regressed = makeAudit({
      startupIpcCalls: Array.from({ length: 20 }, (_, i) => ({
        id: i + 1,
        cmd: 'get_providers',
        transport: 'tauri' as const,
        status: 'ok' as const,
        timestamp: 1000,
      })),
      views: [
        {
          ...base.views[0],
          ipcErrors: [{ id: 21, cmd: 'list_plugins', transport: 'tauri' as const, status: 'error', error: 'boom', timestamp: 2000 }],
          duplicateIpcBursts: [{ cmd: 'get_config_dir', count: 22 }],
        },
      ],
    });

    const diff = compareAuditReports(base, regressed);
    expect(diff.gatePassed).toBe(false);
    expect(diff.violations.length).toBeGreaterThanOrEqual(2);
    expect(formatBaselineDiffMarkdown(diff)).toContain('CI 门禁结论: **FAIL**');
  });
});

describe('proactive local auto-healer', () => {
  const snap: RawUiSnapshot = {
    capturedAt: 1,
    title: 'App',
    url: 'http://localhost/',
    route: '/',
    viewport: { width: 1000, height: 600 },
    tree: [],
    elements: [
      {
        ref: '@e1',
        role: 'button',
        tag: 'button',
        name: 'Settings',
        states: { inViewport: true },
        bbox: { x: 0, y: 0, width: 80, height: 30 },
        locator: { role: 'button', name: 'Settings', tag: 'button' },
      },
      {
        ref: '@e2',
        role: 'button',
        tag: 'button',
        name: 'Save Configuration',
        testId: 'save-config-btn',
        states: { inViewport: true },
        bbox: { x: 0, y: 40, width: 120, height: 30 },
        locator: { role: 'button', name: 'Save Configuration', testId: 'save-config-btn', tag: 'button' },
      },
    ],
    scrollables: [],
    layoutIssues: [],
    stats: { totalInteractive: 2, visibleInteractive: 2, totalNodes: 5 },
  };

  it('heals cross-locale labels via i18nAliases and fuzzy similarity without an LLM key', () => {
    const i18nHit = findLocalSemanticCandidate(
      { role: 'button', name: '设置' },
      undefined,
      snap,
      {
        projectRoot: '.',
        scannedAt: '',
        projectType: 'tauri',
        framework: 'tauri-v2',
        windows: [],
        commands: [],
        routes: [],
        pagesAndComponents: [],
        invokeEdges: [],
        testIds: [],
        i18nLocales: ['en', 'zh'],
        i18nEntries: [],
        i18nAliases: { 设置: ['Settings'] },
        navigationGraph: [],
      }
    );
    expect(i18nHit?.element.ref).toBe('@e1');
    expect(i18nHit?.layer).toBe('local-i18n');

    const fuzzyHit = findLocalSemanticCandidate(
      { role: 'button', name: 'Save Config' },
      undefined,
      snap
    );
    expect(fuzzyHit?.element.ref).toBe('@e2');
    expect(fuzzyHit?.layer).toBe('local-fuzzy');
  });
});

describe('bridge-client (cross-platform tauri-plugin-pushme protocol)', () => {
  it('connects over WebSocket, lists windows, and evaluates JS via JSON-RPC', async () => {
    const port = await findFreePort('127.0.0.1');
    const wss = new WebSocketServer({ host: '127.0.0.1', port });
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const req = JSON.parse(data.toString('utf8')) as { id: number; method: string; params: Record<string, unknown> };
        if (req.method === 'ping') {
          ws.send(JSON.stringify({ id: req.id, ok: true, result: { version: '0.1.0', platform: 'macos' } }));
        } else if (req.method === 'window_list') {
          ws.send(
            JSON.stringify({
              id: req.id,
              ok: true,
              result: [{ label: 'main', title: 'CC Switch', url: 'tauri://localhost', visible: true, focused: true }],
            })
          );
        } else if (req.method === 'eval') {
          ws.send(JSON.stringify({ id: req.id, ok: true, result: { evaluated: req.params.expression } }));
        }
      });
    });

    const client = new BridgeClient(`ws://127.0.0.1:${port}`);
    try {
      await client.connect(5000);
      const pong = await client.ping();
      expect(pong.platform).toBe('macos');
      const wins = await client.listWindows();
      expect(wins[0].label).toBe('main');
      const res = await client.evaluate<{ evaluated: string }>('document.title');
      expect(res.evaluated).toBe('document.title');
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});

describe('flow-engine serialization and html-report', () => {
  it('converts recorded steps to YAML and renders HTML reports safely', () => {
    const recorded: RecordedStep[] = [
      {
        index: 1,
        timestamp: 1000,
        routeBefore: '/',
        routeAfter: '/settings',
        action: 'click',
        targetDescription: 'link "设置"',
        locator: { role: 'link', name: '设置', testId: 'nav-settings' },
      },
      {
        index: 2,
        timestamp: 2000,
        routeBefore: '/settings',
        routeAfter: '/settings',
        action: 'fill',
        targetDescription: 'textbox "名称"',
        locator: { role: 'textbox', name: '名称' },
        value: 'MyProxy',
      },
    ];

    const flow = recordedStepsToFlow(recorded, { name: 'settings-test' });
    const yaml = serializeFlowYaml(flow);
    const parsed = parseFlowYaml(yaml);
    expect(parsed.name).toBe('settings-test');
    expect(parsed.steps).toHaveLength(2);

    const html = renderFlowSuiteHtml([
      {
        flowName: 'demo-flow',
        startedAt: '2026-12-01T00:00:00Z',
        passed: true,
        completedSteps: 1,
        totalSteps: 1,
        healedStepsCount: 0,
        durationMs: 42,
        outcomes: [
          {
            stepIndex: 1,
            name: 'click <Save>',
            action: 'click',
            ok: true,
            durationMs: 42,
            diffText: '! alerts: "Saved"',
            ipcTraces: [{ id: 1, cmd: 'save_item', transport: 'tauri', status: 'ok', durationMs: 5, timestamp: 1 }],
          },
        ],
      },
    ]);
    expect(html).toContain('ALL PASSED');
    expect(html).toContain('click &lt;Save&gt;');

    const auditHtml = renderAuditHtml({
      target: 'CC Switch',
      auditedAt: '2026-12-01T00:00:00Z',
      durationMs: 500,
      views: [],
      startupIpcCalls: [],
      startupDuplicateIpcBursts: [{ cmd: 'get_providers', count: 7 }],
      processStderr: [],
      processStdoutWarnings: ['[WARN] tray icon failed'],
    });
    expect(auditHtml).toContain('get_providers: 7x');
  });

  it('validates PROBE_SCRIPT syntax and formats ux snapshot, inspection, and ux audit reports', () => {
    expect(() => new Function(PROBE_SCRIPT)).not.toThrow();

    const uxSnap = formatSemanticSnapshot(
      {
        capturedAt: 1,
        title: 'UX App',
        url: 'http://localhost/',
        route: '/',
        viewport: { width: 1280, height: 800 },
        tree: [{ kind: 'interactive', role: 'button', ref: '@e1', name: 'Submit' }],
        elements: [
          {
            ref: '@e1',
            role: 'button',
            tag: 'button',
            name: 'Submit',
            states: { inViewport: true },
            bbox: { x: 20, y: 40, width: 90, height: 36 },
            locator: { role: 'button', name: 'Submit', tag: 'button' },
          },
        ],
        scrollables: [],
        layoutIssues: [
          {
            type: 'low_contrast',
            severity: 'error',
            ref: '@e1',
            target: 'button "Submit"',
            detail: 'Contrast 2.1:1 < 4.5:1',
            suggestion: 'Darken text color.',
          },
        ],
        stats: { totalInteractive: 1, visibleInteractive: 1, totalNodes: 4 },
      },
      { mode: 'ux' }
    );
    expect(uxSnap).toContain('@(20,40 90x36)');
    expect(uxSnap).toContain('[error] [low_contrast]');
    expect(uxSnap).toContain('fix: Darken text color.');

    const inspectMd = formatStyleInspection({
      found: true,
      ref: '@e1',
      role: 'button',
      name: 'Submit',
      bbox: { x: 20, y: 40, width: 90, height: 36 },
      typography: {
        fontFamily: 'Inter',
        fontSize: '14px',
        fontWeight: '600',
        lineHeight: '20px',
        letterSpacing: '0px',
        textAlign: 'center',
        whiteSpace: 'nowrap',
        textOverflow: 'ellipsis',
        isTruncated: false,
      },
      contrast: {
        foreground: 'rgb(17, 24, 39)',
        background: 'rgb(255, 255, 255)',
        ratio: 16.7,
        isLargeText: false,
        aa: true,
        aaa: true,
      },
      hitTarget: { width: 90, height: 36, meetsMin24: true, meetsMin32: true },
    });
    expect(inspectMd).toContain('WCAG Contrast');
    expect(inspectMd).toContain('16.7:1');
    expect(inspectMd).toContain('AA: PASS');

    const auditMd = formatUxAuditReport({
      auditedAt: 1,
      viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
      detectedTheme: 'light',
      score: 88,
      issueCounts: { low_contrast: 1 },
      issues: [
        {
          type: 'low_contrast',
          severity: 'warning',
          ref: '@e2',
          target: 'span "Muted"',
          detail: 'Contrast 2.8:1 < WCAG AA 4.5:1',
        },
      ],
      typography: {
        fontFamilies: ['Inter'],
        fontSizes: [{ size: '14px', count: 10 }],
        headingHierarchy: [{ level: 1, text: 'Dashboard' }],
        headingIssues: [],
      },
      summary: {
        totalInteractive: 10,
        unlabeledInteractive: 0,
        lowContrastCount: 1,
        overlapCount: 0,
        truncatedCount: 0,
        smallTargetCount: 0,
        misalignedCount: 0,
        horizontalOverflow: false,
      },
    });
    expect(auditMd).toContain('Score: 88/100');
    expect(auditMd).toContain('light theme');
    expect(auditMd).toContain('low_contrast=1');
  });
});

describe('fast tauri launch, compact app_analyze & MCP instructions', () => {
  it('parses Tauri launch meta, resolves cwd-only targetKind, and tracks Rust-only binary freshness', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pushme-fast-tauri-'));
    try {
      const tauriDir = path.join(tmpDir, 'src-tauri');
      const rustSrcDir = path.join(tauriDir, 'src');
      const debugDir = path.join(tauriDir, 'target', 'debug');
      const frontendDir = path.join(tmpDir, 'src');
      await fs.mkdir(rustSrcDir, { recursive: true });
      await fs.mkdir(debugDir, { recursive: true });
      await fs.mkdir(frontendDir, { recursive: true });

      await fs.writeFile(
        path.join(tauriDir, 'tauri.conf.json'),
        JSON.stringify({
          productName: 'Demo App',
          build: {
            devUrl: 'http://localhost:3000',
            beforeDevCommand: 'pnpm run dev:renderer',
          },
        }),
        'utf8'
      );
      await fs.writeFile(
        path.join(tauriDir, 'Cargo.toml'),
        '[package]\nname = "demo-app"\nversion = "0.1.0"\n',
        'utf8'
      );
      const rustMain = path.join(rustSrcDir, 'main.rs');
      await fs.writeFile(rustMain, 'fn main() {}', 'utf8');

      expect(await resolveTargetKind({ cwd: tmpDir })).toBe('tauri');

      const meta = await parseTauriProjectLaunchMeta(tmpDir);
      expect(meta).not.toBeNull();
      expect(meta!.binName).toBe('demo-app');
      expect(meta!.devUrl).toBe('http://localhost:3000');
      expect(meta!.beforeDevCommand).toBe('pnpm run dev:renderer');

      // Missing binary -> fresh=false
      const missing = await inspectTauriBinaryFreshness(tmpDir, meta!.debugExePath);
      expect(missing.exists).toBe(false);
      expect(missing.fresh).toBe(false);

      // Create binary newer than Rust sources
      const tOld = new Date(Date.now() - 10_000);
      const tBin = new Date(Date.now() - 4_000);
      const tFrontend = new Date(Date.now() - 1_000);
      await fs.utimes(rustMain, tOld, tOld);
      await fs.utimes(path.join(tauriDir, 'Cargo.toml'), tOld, tOld);
      await fs.utimes(path.join(tauriDir, 'tauri.conf.json'), tOld, tOld);
      await fs.writeFile(meta!.debugExePath, 'fake-exe', 'utf8');
      await fs.utimes(meta!.debugExePath, tBin, tBin);

      // Newer frontend file must NOT mark Rust binary stale
      const appTsx = path.join(frontendDir, 'App.tsx');
      await fs.writeFile(appTsx, 'export function App() {}', 'utf8');
      await fs.utimes(appTsx, tFrontend, tFrontend);

      const freshCheck = await inspectTauriBinaryFreshness(tmpDir, meta!.debugExePath);
      expect(freshCheck.exists).toBe(true);
      expect(freshCheck.fresh).toBe(true);

      // Newer Rust source MUST mark binary stale
      const tNewRust = new Date(Date.now());
      await fs.utimes(rustMain, tNewRust, tNewRust);
      const staleCheck = await inspectTauriBinaryFreshness(tmpDir, meta!.debugExePath);
      expect(staleCheck.exists).toBe(true);
      expect(staleCheck.fresh).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('formats compact AppMap summary significantly shorter than full mode', () => {
    const map: AppMap = {
      projectRoot: 'd:/Projects/demo',
      scannedAt: '2026-12-10T00:00:00Z',
      appName: 'Large Demo',
      projectType: 'tauri',
      framework: 'tauri-v2',
      windows: [{ label: 'main', title: 'Main', width: 1000, height: 650 }],
      commands: Array.from({ length: 100 }, (_, i) => ({
        name: `cmd_${i}`,
        kind: 'tauri' as const,
        file: `src-tauri/src/cmd_${i}.rs`,
        line: i + 1,
        params: 'app: AppHandle, state: State<AppState>, payload: LongPayloadStruct',
      })),
      routes: Array.from({ length: 40 }, (_, i) => ({
        path: `/route-${i}`,
        file: `src/pages/Page${i}.tsx`,
        component: `Page${i}`,
      })),
      pagesAndComponents: [],
      invokeEdges: Array.from({ length: 30 }, (_, i) => ({
        command: `cmd_${i}`,
        file: `src/views/View${i % 18}.tsx`,
        line: 10,
      })),
      testIds: Array.from({ length: 60 }, (_, i) => ({
        id: `test-id-${i}`,
        file: `src/views/View${i}.tsx`,
      })),
      i18nLocales: ['en', 'zh'],
      i18nEntries: [{ key: 'save', translations: { en: 'Save', zh: '保存' } }],
      i18nAliases: { save: ['保存'] },
      navigationGraph: Array.from({ length: 50 }, (_, i) => ({
        id: `view:v${i}`,
        label: `View ${i}`,
        kind: 'view' as const,
        file: `src/views/View${i}.tsx`,
        invokedCommands: ['cmd_0', 'cmd_1', 'cmd_2', 'cmd_3'],
        triggers: [],
      })),
    };

    const compact = formatAppMapMarkdown(map);
    const full = formatAppMapMarkdown(map, { detail: 'full' });

    expect(compact).toContain('i18n Locales & Bidirectional Aliases');
    expect(compact).toContain('+80 more');
    expect(compact).toContain('Compact summary');
    expect(compact).not.toContain('LongPayloadStruct');
    expect(full).toContain('LongPayloadStruct');
    expect(compact.length).toBeLessThan(full.length * 0.55);
  });

  it('advertises concise Launch-First instructions on PushMe MCP server', async () => {
    const { server, session } = createPushmeMcpServer();
    const client = new Client({ name: 'instructions-test', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const instructions = client.getInstructions();
      expect(instructions).toBeTruthy();
      expect(instructions).toBe(PUSHME_MCP_INSTRUCTIONS);
      expect(instructions).toContain('LAUNCH-FIRST');
      expect(instructions).toContain('Fast Tauri Launch');
      expect(instructions).toContain('INTENT-FIRST');
      expect(instructions).toContain('intent_plan');
      expect(instructions).toContain('click_point');
      expect(instructions).toContain('depthMode');
      expect(instructions).toContain('DEEP COVERAGE');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await session.close(false).catch(() => {});
    }
  });
});

describe('page-tracker & multi-level exploreApp', () => {
  it('extracts logical SPA page hierarchy, tabs, modals, loading states, and filters nav noise', () => {
    expect(isNavNoiseLabel('跳到主要内容')).toBe(true);
    expect(isNavNoiseLabel('收起侧栏')).toBe(true);
    expect(isNavNoiseLabel('关闭窗口')).toBe(true);
    expect(isNavNoiseLabel('Claude Code')).toBe(false);

    const topSnap: RawUiSnapshot = {
      capturedAt: 1,
      title: 'CC Switch',
      url: 'http://localhost:3000/',
      route: '/',
      viewport: { width: 984, height: 631 },
      tree: [
        {
          kind: 'landmark',
          role: 'navigation',
          children: [
            { kind: 'interactive', role: 'link', ref: '@e1', name: '跳到主要内容' },
            { kind: 'interactive', role: 'button', ref: '@e2', name: '收起侧栏' },
            { kind: 'interactive', role: 'button', ref: '@e3', name: 'Claude Code', flags: ['current=page'] },
            { kind: 'interactive', role: 'button', ref: '@e4', name: '设置' },
          ],
        },
        {
          kind: 'landmark',
          role: 'main',
          children: [{ kind: 'heading', role: 'heading', level: 1, text: 'Claude Code' }],
        },
      ],
      elements: [
        {
          ref: '@e1',
          role: 'link',
          tag: 'a',
          name: '跳到主要内容',
          states: { inViewport: false },
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          locator: { role: 'link', name: '跳到主要内容' },
        },
        {
          ref: '@e2',
          role: 'button',
          tag: 'button',
          name: '收起侧栏',
          states: { inViewport: true },
          bbox: { x: 10, y: 10, width: 28, height: 28 },
          locator: { role: 'button', name: '收起侧栏' },
        },
        {
          ref: '@e3',
          role: 'button',
          tag: 'button',
          name: 'Claude Code',
          states: { inViewport: true, current: 'page' },
          bbox: { x: 10, y: 48, width: 160, height: 28 },
          locator: { role: 'button', name: 'Claude Code' },
        },
        {
          ref: '@e4',
          role: 'button',
          tag: 'button',
          name: '设置',
          states: { inViewport: true },
          bbox: { x: 10, y: 300, width: 160, height: 28 },
          locator: { role: 'button', name: '设置' },
        },
      ],
      scrollables: [],
      layoutIssues: [],
      stats: { totalInteractive: 4, visibleInteractive: 3, totalNodes: 6 },
    };

    const topInfo = extractLogicalPageInfo(topSnap);
    expect(topInfo.title).toBe('Claude Code');
    expect(topInfo.depth).toBe(0);
    expect(topInfo.isLoading).toBe(false);
    expect(topInfo.discoveredNavItems.map((i) => i.name)).toEqual(['Claude Code', '设置']);

    const settingsSubSnap: RawUiSnapshot = {
      ...topSnap,
      tree: [
        {
          kind: 'landmark',
          role: 'navigation',
          children: [
            { kind: 'interactive', role: 'button', ref: '@e3', name: '返回' },
            { kind: 'text', role: 'text', text: '设置' },
            { kind: 'interactive', role: 'button', ref: '@e4', name: '通用' },
            { kind: 'interactive', role: 'button', ref: '@e5', name: '本地路由', flags: ['current=page'] },
          ],
        },
        {
          kind: 'landmark',
          role: 'main',
          children: [{ kind: 'heading', role: 'heading', level: 1, text: '本地路由' }],
        },
      ],
      elements: [
        {
          ref: '@e5',
          role: 'button',
          tag: 'button',
          name: '本地路由',
          states: { inViewport: true, current: 'page' },
          bbox: { x: 10, y: 90, width: 160, height: 28 },
          locator: { role: 'button', name: '本地路由' },
        },
      ],
    };
    const subInfo = extractLogicalPageInfo(settingsSubSnap);
    expect(subInfo.title).toBe('设置 > 本地路由');
    expect(subInfo.depth).toBe(1);

    const skillsTabSnap: RawUiSnapshot = {
      ...topSnap,
      tree: [
        {
          kind: 'landmark',
          role: 'navigation',
          children: [{ kind: 'interactive', role: 'button', ref: '@e3', name: 'Skills', flags: ['current=page'] }],
        },
        {
          kind: 'landmark',
          role: 'main',
          children: [
            { kind: 'heading', role: 'heading', level: 1, text: 'Skills' },
            {
              kind: 'landmark',
              role: 'tablist',
              children: [
                { kind: 'interactive', role: 'tab', ref: '@e10', name: '已安装 0' },
                { kind: 'interactive', role: 'tab', ref: '@e11', name: '仓库', flags: ['selected'] },
              ],
            },
          ],
        },
      ],
      elements: [
        {
          ref: '@e11',
          role: 'tab',
          tag: 'button',
          name: '仓库',
          states: { inViewport: true, selected: true },
          bbox: { x: 260, y: 120, width: 80, height: 28 },
          locator: { role: 'tab', name: '仓库' },
        },
      ],
    };
    const tabInfo = extractLogicalPageInfo(skillsTabSnap);
    expect(tabInfo.title).toBe('Skills > 仓库');
    expect(tabInfo.depth).toBe(1);

    const modalSnap: RawUiSnapshot = {
      ...topSnap,
      activeTopLayer: { role: 'dialog', name: '欢迎使用 CC Switch' },
    };
    const modalInfo = extractLogicalPageInfo(modalSnap);
    expect(modalInfo.title).toBe('Claude Code > 欢迎使用 CC Switch');

    const loadingSnap: RawUiSnapshot = {
      ...topSnap,
      tree: [
        {
          kind: 'landmark',
          role: 'main',
          children: [{ kind: 'alert', role: 'status', text: '加载中...' }],
        },
      ],
      elements: [],
      stats: { totalInteractive: 0, visibleInteractive: 0, totalNodes: 3 },
    };
    expect(isTransientLoadingSnapshot(loadingSnap)).toBe(true);
    expect(extractLogicalPageInfo(loadingSnap).isLoading).toBe(true);
  });

  it('explores balanced sidebar sections, level-2 sub-navs, tabs, loading transients, and modals', async () => {
    const appItems = Array.from({ length: 8 }, (_, i) => `App-${i + 1}`);
    let view = 'App-1';
    let settingsTab = '通用';
    let skillsTab = '已安装 0';
    let modalOpen = false;
    let loadingCounter = 0;

    const makeEl = (
      ref: string,
      role: string,
      name: string,
      y: number,
      extra: Partial<RawUiSnapshot['elements'][number]['states']> = {}
    ): RawUiSnapshot['elements'][number] => ({
      ref,
      role,
      tag: role === 'link' ? 'a' : 'button',
      name,
      states: { inViewport: true, ...extra },
      bbox: { x: 12, y, width: 140, height: 24 },
      locator: { role, name },
    });

    const buildSnap = (): RawUiSnapshot => {
      if (view === 'Skills' && loadingCounter > 0) {
        loadingCounter--;
        return {
          capturedAt: Date.now(),
          title: 'CC Switch',
          url: 'http://localhost:3000/',
          route: '/',
          viewport: { width: 1000, height: 650 },
          tree: [
            {
              kind: 'landmark',
              role: 'main',
              children: [{ kind: 'alert', role: 'status', text: '加载中...' }],
            },
          ],
          elements: [],
          scrollables: [],
          layoutIssues: [],
          stats: { totalInteractive: 0, visibleInteractive: 0, totalNodes: 2 },
        };
      }

      if (view === '设置') {
        const subItems = ['通用', '本地路由', '网络'];
        const navChildren = [
          { kind: 'interactive' as const, role: 'button', ref: '@e1', name: '返回' },
          { kind: 'text' as const, role: 'text', text: '设置' },
          ...subItems.map((name, idx) => ({
            kind: 'interactive' as const,
            role: 'button',
            ref: `@e${idx + 2}`,
            name,
            ...(name === settingsTab ? { flags: ['current=page'] } : {}),
          })),
        ];
        const elements = [
          makeEl('@e1', 'button', '返回', 40),
          ...subItems.map((name, idx) =>
            makeEl(`@e${idx + 2}`, 'button', name, 80 + idx * 30, name === settingsTab ? { current: 'page' } : {})
          ),
        ];
        return {
          capturedAt: Date.now(),
          title: 'CC Switch',
          url: 'http://localhost:3000/',
          route: '/',
          viewport: { width: 1000, height: 650 },
          tree: [
            { kind: 'landmark', role: 'navigation', children: navChildren },
            {
              kind: 'landmark',
              role: 'main',
              children: [{ kind: 'heading', role: 'heading', level: 1, text: settingsTab }],
            },
          ],
          elements,
          scrollables: [],
          layoutIssues: [],
          stats: { totalInteractive: elements.length, visibleInteractive: elements.length, totalNodes: 8 },
        };
      }

      const navTree: RawUiSnapshot['tree'] = [
        {
          kind: 'landmark',
          role: 'navigation',
          children: [
            { kind: 'interactive', role: 'link', ref: '@e1', name: '跳到主要内容' },
            { kind: 'interactive', role: 'button', ref: '@e2', name: '收起侧栏' },
            ...appItems.map((name, idx) => ({
              kind: 'interactive' as const,
              role: 'button',
              ref: `@e${10 + idx}`,
              name,
              ...(name === view ? { flags: ['current=page'] } : {}),
            })),
            {
              kind: 'interactive',
              role: 'button',
              ref: '@e30',
              name: 'Skills',
              ...(view === 'Skills' ? { flags: ['current=page'] } : {}),
            },
            {
              kind: 'interactive',
              role: 'button',
              ref: '@e31',
              name: '插件',
              ...(view === '插件' ? { flags: ['current=page'] } : {}),
            },
            { kind: 'interactive', role: 'button', ref: '@e32', name: '设置' },
          ],
        },
      ];

      const elements: RawUiSnapshot['elements'] = [
        makeEl('@e1', 'link', '跳到主要内容', 0, { inViewport: false }),
        makeEl('@e2', 'button', '收起侧栏', 10),
        ...appItems.map((name, idx) =>
          makeEl(`@e${10 + idx}`, 'button', name, 40 + idx * 28, name === view ? { current: 'page' } : {})
        ),
        makeEl('@e30', 'button', 'Skills', 360, view === 'Skills' ? { current: 'page' } : {}),
        makeEl('@e31', 'button', '插件', 388, view === '插件' ? { current: 'page' } : {}),
        makeEl('@e32', 'button', '设置', 416),
      ];

      const mainChildren: NonNullable<RawUiSnapshot['tree'][number]['children']> = [
        { kind: 'heading', role: 'heading', level: 1, text: view },
      ];

      if (view === 'Skills') {
        const tabs = ['已安装 0', '仓库', 'skills.sh'];
        mainChildren.push({
          kind: 'landmark',
          role: 'tablist',
          children: tabs.map((t, idx) => ({
            kind: 'interactive' as const,
            role: 'tab',
            ref: `@e4${idx}`,
            name: t,
            ...(t === skillsTab ? { flags: ['selected'] } : {}),
          })),
        });
        for (const [idx, t] of tabs.entries()) {
          elements.push(makeEl(`@e4${idx}`, 'tab', t, 140, t === skillsTab ? { selected: true } : {}));
        }
      } else if (view === '插件') {
        mainChildren.push({ kind: 'interactive', role: 'button', ref: '@e50', name: '添加插件' });
        elements.push(makeEl('@e50', 'button', '添加插件', 140));
      }

      const tree: RawUiSnapshot['tree'] = [
        ...navTree,
        { kind: 'landmark', role: 'main', children: mainChildren },
      ];
      if (modalOpen) {
        tree.push({
          kind: 'dialog',
          role: 'dialog',
          name: '添加插件弹窗',
          children: [{ kind: 'interactive', role: 'button', ref: '@e60', name: '取消' }],
        });
        elements.push(makeEl('@e60', 'button', '取消', 320));
      }

      return {
        capturedAt: Date.now(),
        title: 'CC Switch',
        url: 'http://localhost:3000/',
        route: '/',
        viewport: { width: 1000, height: 650 },
        ...(modalOpen ? { activeTopLayer: { role: 'dialog', name: '添加插件弹窗' } } : {}),
        tree,
        elements,
        scrollables: [],
        layoutIssues: [],
        stats: { totalInteractive: elements.length, visibleInteractive: elements.length - 1, totalNodes: 20 },
      };
    };

    const mockSession = {
      loadedAppMap: null,
      setRecording: () => {},
      emitLiveCursor: () => {},
      getDiagnostics: async () => ({ ipcTraces: [], consoleLogs: [], layoutIssues: [] }),
      captureSnapshot: async () => {
        const raw = buildSnap();
        return { raw, formatted: formatSemanticSnapshot(raw) };
      },
      act: async (req: { action: string; locator?: { name?: string }; key?: string }) => {
        const name = req.locator?.name;
        if (req.action === 'press_key' && req.key === 'Escape') {
          modalOpen = false;
        } else if (name === '取消') {
          modalOpen = false;
        } else if (name === '返回') {
          view = 'App-1';
        } else if (name === '收起侧栏' || name === '跳到主要内容') {
          // no-op
        } else if (name === 'Skills') {
          view = 'Skills';
          loadingCounter = 1;
        } else if (name === '已安装 0' || name === '仓库' || name === 'skills.sh') {
          skillsTab = name;
        } else if (name === '添加插件') {
          modalOpen = true;
        } else if (name === '通用' || name === '本地路由' || name === '网络') {
          settingsTab = name;
        } else if (name) {
          view = name;
        }
        const raw = buildSnap();
        return {
          ok: true,
          snapshot: raw,
          newIpc: [{ id: 1, cmd: `nav_${name ?? req.key}`, transport: 'tauri', status: 'ok', timestamp: Date.now() }],
          newErrors: [],
          diff: {
            addedElements: [],
            removedElements: [],
            changedElements: [],
            newAlerts: [],
            newDialogs: modalOpen ? ['添加插件弹窗'] : [],
            closedDialogs: [],
            hasChanges: true,
          },
        };
      },
    };

    const report = await exploreApp(mockSession as never, {
      maxViews: 15,
      maxDepth: 2,
      maxPerGroup: 2,
      settleMs: 100,
    });

    const paths = report.discoveredViews.map((v) => v.path);
    expect(report.skippedNoise).toContain('跳到主要内容');
    expect(report.skippedNoise).toContain('收起侧栏');
    // Balanced sampling ensures bottom functional group (Skills, 插件, 设置) is visited despite 8 App-* items
    expect(paths.some((p) => p?.startsWith('Skills'))).toBe(true);
    expect(paths).toContain('Skills > 仓库');
    expect(paths).toContain('插件');
    expect(paths).toContain('插件 > 添加插件弹窗');
    expect(paths).toContain('设置 > 本地路由');
    expect(paths).toContain('设置 > 网络');
    // Should not record transient "加载中..." as a view
    expect(paths.every((p) => !p?.includes('加载中'))).toBe(true);
    expect(report.coverage?.maxDepthReached).toBeGreaterThanOrEqual(1);
    expect(report.unvisitedCandidates?.some((u) => u.name.startsWith('App-'))).toBe(true);
  });

  it('avoids duplicating action name in step labels for reload and go_back', () => {
    const flow = recordedStepsToFlow(
      [
        {
          index: 1,
          timestamp: 1000,
          routeBefore: '/',
          routeAfter: '/',
          action: 'reload',
          targetDescription: 'reload',
        },
        {
          index: 2,
          timestamp: 1100,
          routeBefore: '/a',
          routeAfter: '/',
          action: 'go_back',
          targetDescription: 'go_back',
        },
      ],
      { name: 'clean-step-labels' }
    );
    expect(flow.steps.map((s) => s.name)).toEqual(['reload', 'go_back']);
    const pw = exportFlowToPlaywright(flow);
    expect(pw).toContain('// Step 1. reload');
    expect(pw).toContain('// Step 2. go_back');
    expect(pw).not.toContain('reload reload');
    expect(pw).not.toContain('go_back go_back');
  });
});
