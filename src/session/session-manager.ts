import fs from 'node:fs/promises';
import path from 'node:path';
import { analyzeProject } from '../analyzer/index.js';
import { BridgeClient } from '../bridge/bridge-client.js';
import { CdpClient } from '../cdp/cdp-client.js';
import {
  launchTarget,
  listCdpTargets,
  waitForCdpTargets,
  type LaunchedAppHandle,
  type LaunchOptions,
} from '../cdp/launcher.js';
import type { PageTransport } from '../cdp/transport.js';
import {
  createPlatformNativeDriver,
  NATIVE_SURFACE_CAPABILITIES,
  resolveNativeElement,
  WEB_SURFACE_CAPABILITIES,
  type MacosNativeDriver,
  type SurfaceSelector,
  type WindowsNativeDriver,
} from '../drivers/index.js';
import { PROBE_SCRIPT } from '../probe/probe-script.js';
import {
  computeSnapshotDiff,
  formatSemanticSnapshot,
  formatSnapshotDiff,
} from '../probe/snapshot-formatter.js';
import type {
  ActionRequest,
  AppMap,
  CdpTarget,
  ConsoleLogEntry,
  ElementStyleInspection,
  IpcMockRule,
  IpcTraceEntry,
  RawUiSnapshot,
  RecordedStep,
  ScreenshotOptions,
  SemanticElement,
  SemanticLocator,
  SnapshotDiff,
  SurfaceCapabilities,
  SurfaceInfo,
  UxAuditReport,
  ViewportConfig,
} from '../types.js';

interface PreparedTargetInfo {
  found: boolean;
  ref?: string;
  tag?: string;
  role?: string;
  name?: string;
  disabled?: boolean;
  checked?: boolean;
  inViewport?: boolean;
  occludedBy?: string;
  center?: { x: number; y: number };
  locator?: SemanticLocator;
}

export interface ActionExecutionResult {
  ok: boolean;
  action: ActionRequest['action'];
  target?: string;
  warning?: string;
  error?: string;
  diff: SnapshotDiff;
  diffText: string;
  newIpc: IpcTraceEntry[];
  newErrors: ConsoleLogEntry[];
  snapshot: RawUiSnapshot;
}

export interface WaitConditionInput {
  type: 'text_appear' | 'text_disappear' | 'element_visible' | 'element_hidden' | 'route_change' | 'ipc_call';
  text?: string;
  ref?: string;
  locator?: SemanticLocator;
  expected?: string;
  command?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

const MAX_CONSOLE_LOGS = 200;

export class SessionManager {
  private launchedApp: LaunchedAppHandle | null = null;
  private cdpHost = '127.0.0.1';
  private cdpPort: number | null = null;
  private activeTarget: CdpTarget | null = null;
  private transport: PageTransport | null = null;
  private nativeDriver: (WindowsNativeDriver | MacosNativeDriver) | null = null;
  private activeSurfaceKind: 'web' | 'native' = 'web';
  private consoleLogs: ConsoleLogEntry[] = [];
  private lastSnapshot: RawUiSnapshot | null = null;
  private recordedSteps: RecordedStep[] = [];
  private recordingEnabled = true;
  private activeMocks: IpcMockRule[] = [];
  private appMap: AppMap | null = null;
  private probeReady = false;

  get isConnected(): boolean {
    if (this.activeSurfaceKind === 'native') {
      return Boolean(this.nativeDriver?.connected);
    }
    return Boolean(this.transport?.connected);
  }

  get capabilities(): SurfaceCapabilities {
    if (this.activeSurfaceKind === 'native') {
      return this.nativeDriver?.capabilities ?? NATIVE_SURFACE_CAPABILITIES;
    }
    return WEB_SURFACE_CAPABILITIES;
  }

  get loadedAppMap(): AppMap | null {
    return this.appMap;
  }

  loadAppMap(map: AppMap): void {
    this.appMap = map;
  }

  async analyzeAndLoadContext(
    projectRoot: string,
    appType?: 'auto' | 'tauri' | 'electron' | 'web'
  ): Promise<AppMap> {
    const { appMap } = await analyzeProject(projectRoot, { saveToFile: false, appType });
    this.appMap = appMap;
    return appMap;
  }

  get status(): {
    connected: boolean;
    activeSurfaceKind: 'web' | 'native';
    nativeConnected: boolean;
    capabilities: SurfaceCapabilities;
    targetKind?: 'tauri' | 'electron' | 'web' | 'native';
    transportKind?: 'cdp' | 'bridge' | 'native-win' | 'native-macos';
    cdpEndpoint?: string;
    bridgeEndpoint?: string;
    activeWindow?: { id: string; title: string; url: string };
    launchedPid?: number;
    recordedStepCount: number;
    activeMockCount: number;
    loadedAppMap: boolean;
  } {
    const activeNative = this.activeSurfaceKind === 'native' ? this.nativeDriver?.activeSurface : null;
    return {
      connected: this.isConnected,
      activeSurfaceKind: this.activeSurfaceKind,
      nativeConnected: Boolean(this.nativeDriver?.connected),
      capabilities: this.capabilities,
      targetKind: this.activeSurfaceKind === 'native' && !this.launchedApp ? 'native' : this.launchedApp?.targetKind,
      transportKind:
        this.activeSurfaceKind === 'native'
          ? this.nativeDriver?.driverKind
          : this.transport?.kind,
      cdpEndpoint:
        this.transport?.kind === 'cdp' && this.cdpPort
          ? `http://${this.cdpHost}:${this.cdpPort}`
          : undefined,
      bridgeEndpoint:
        this.transport?.kind === 'bridge' ? (this.transport as BridgeClient).wsUrl : undefined,
      activeWindow: activeNative
        ? { id: activeNative.id, title: activeNative.title, url: `native://${activeNative.className ?? 'window'}/${activeNative.id}` }
        : this.activeTarget
        ? { id: this.activeTarget.id, title: this.activeTarget.title, url: this.activeTarget.url }
        : undefined,
      launchedPid: this.launchedApp?.pid ?? activeNative?.pid,
      recordedStepCount: this.recordedSteps.length,
      activeMockCount: this.activeMocks.length,
      loadedAppMap: Boolean(this.appMap),
    };
  }

  async launch(options: LaunchOptions & { urlIncludes?: string; titleIncludes?: string; className?: string }): Promise<{
    targetKind: 'tauri' | 'electron' | 'web' | 'native';
    pid: number;
    cdpPort: number;
    sandboxRoot?: string;
    window: CdpTarget;
    windows: CdpTarget[];
    initialSnapshotText: string;
  }> {
    await this.close(true);

    if (options.targetKind === 'native') {
      const driver = createPlatformNativeDriver();
      const launched = await driver.launch({
        exePath: options.exePath,
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        titleIncludes: options.titleIncludes,
        className: options.className,
        startupTimeoutMs: options.startupTimeoutMs,
      });
      this.nativeDriver = driver;
      this.activeSurfaceKind = 'native';
      const snap = await this.captureSnapshot({ includeLayoutAudit: true });
      const toTarget = (s: SurfaceInfo): CdpTarget => ({
        id: s.id,
        type: 'native',
        title: s.title,
        url: `native://${s.className ?? 'window'}/${s.id}`,
      });
      return {
        targetKind: 'native',
        pid: launched.pid,
        cdpPort: 0,
        window: toTarget(launched.surface),
        windows: launched.surfaces.map(toTarget),
        initialSnapshotText: snap.formatted,
      };
    }

    const handle = await launchTarget(options);
    this.launchedApp = handle;
    this.cdpHost = handle.host;
    this.cdpPort = handle.cdpPort;
    this.activeSurfaceKind = 'web';

    const targets =
      handle.targets.length > 0
        ? handle.targets
        : await waitForCdpTargets(handle.cdpPort, {
            host: handle.host,
            timeoutMs: options.startupTimeoutMs ?? 20_000,
            urlIncludes: options.urlIncludes,
          });

    await this.attachToTarget(targets[0]);
    const snap = await this.captureSnapshot({ includeLayoutAudit: true });

    return {
      targetKind: handle.targetKind,
      pid: handle.pid,
      cdpPort: handle.cdpPort,
      sandboxRoot: handle.sandboxRoot,
      window: targets[0],
      windows: targets,
      initialSnapshotText: snap.formatted,
    };
  }

  async connectNative(selector: SurfaceSelector = {}): Promise<{
    window: SurfaceInfo;
    windows: SurfaceInfo[];
    initialSnapshotText: string;
  }> {
    const driver = this.nativeDriver ?? createPlatformNativeDriver();
    this.nativeDriver = driver;
    const surface = await driver.connect(selector);
    this.activeSurfaceKind = 'native';
    this.lastSnapshot = null;
    const snap = await this.captureSnapshot({ includeLayoutAudit: true });
    const windows = await driver.listSurfaces().catch(() => [surface]);
    return {
      window: surface,
      windows,
      initialSnapshotText: snap.formatted,
    };
  }

  async connect(options: {
    port?: number;
    host?: string;
    targetId?: string;
    urlIncludes?: string;
    timeoutMs?: number;
  }): Promise<{
    cdpPort: number;
    window: CdpTarget;
    windows: CdpTarget[];
    initialSnapshotText: string;
  }> {
    await this.disconnectTransportOnly();

    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 9222;
    this.cdpHost = host;
    this.cdpPort = port;

    const targets = await waitForCdpTargets(port, {
      host,
      timeoutMs: options.timeoutMs ?? 10_000,
      urlIncludes: options.urlIncludes,
    });

    const chosen = options.targetId
      ? targets.find((t) => t.id === options.targetId)
      : targets[0];

    if (!chosen) {
      throw new Error(
        `Window target "${options.targetId}" not found. Available: ${targets
          .map((t) => `${t.id} (${t.title})`)
          .join(', ')}`
      );
    }

    await this.attachToTarget(chosen);
    const snap = await this.captureSnapshot({ includeLayoutAudit: true });

    return {
      cdpPort: port,
      window: chosen,
      windows: targets,
      initialSnapshotText: snap.formatted,
    };
  }

  async connectBridge(options: {
    url?: string;
    windowLabel?: string;
    timeoutMs?: number;
  } = {}): Promise<{
    bridgeUrl: string;
    platform: string;
    window: CdpTarget;
    windows: CdpTarget[];
    initialSnapshotText: string;
  }> {
    await this.disconnectTransportOnly();

    const wsUrl = options.url ?? 'ws://127.0.0.1:19876';
    const bridge = new BridgeClient(wsUrl, options.windowLabel ?? 'main');
    await bridge.connect(options.timeoutMs ?? 10_000);
    const pong = await bridge.ping();
    const bridgeWins = await bridge.listWindows();

    const chosen =
      (options.windowLabel ? bridgeWins.find((w) => w.label === options.windowLabel) : undefined) ??
      bridgeWins[0];

    if (!chosen) {
      await bridge.close();
      throw new Error('No Tauri WebviewWindow exposed by tauri-plugin-pushme bridge.');
    }

    bridge.setWindowLabel(chosen.label);
    await bridge.addInitScript(PROBE_SCRIPT);
    await bridge.evaluate(PROBE_SCRIPT, false);
    this.probeReady = true;

    this.transport = bridge;
    this.cdpPort = null;
    this.activeTarget = {
      id: chosen.label,
      type: 'page',
      title: chosen.title,
      url: chosen.url,
    };

    if (this.activeMocks.length > 0) {
      await this.syncMocksToTransport();
    }

    const snap = await this.captureSnapshot({ includeLayoutAudit: true });
    return {
      bridgeUrl: wsUrl,
      platform: pong.platform,
      window: this.activeTarget,
      windows: bridgeWins.map((w) => ({ id: w.label, type: 'page', title: w.title, url: w.url })),
      initialSnapshotText: snap.formatted,
    };
  }

  async listSurfaces(): Promise<SurfaceInfo[]> {
    const surfaces: SurfaceInfo[] = [];
    if (this.transport?.kind === 'bridge') {
      const wins = await (this.transport as BridgeClient).listWindows();
      for (const w of wins) {
        surfaces.push({ id: w.label, kind: 'web', title: w.title, url: w.url });
      }
    } else if (this.cdpPort) {
      const wins = await listCdpTargets(this.cdpPort, this.cdpHost).catch(() => []);
      for (const w of wins) {
        surfaces.push({ id: w.id, kind: 'web', title: w.title, url: w.url });
      }
    }
    if (this.nativeDriver) {
      const nativeWins = await this.nativeDriver.listSurfaces().catch(() => []);
      surfaces.push(...nativeWins);
    }
    return surfaces;
  }

  async listWindows(): Promise<CdpTarget[]> {
    if (this.activeSurfaceKind === 'native' && !this.transport && this.nativeDriver) {
      const wins = await this.nativeDriver.listSurfaces();
      return wins.map((w) => ({
        id: w.id,
        type: 'native',
        title: w.title,
        url: `native://${w.className ?? 'window'}/${w.id}`,
      }));
    }
    if (this.transport?.kind === 'bridge') {
      const wins = await (this.transport as BridgeClient).listWindows();
      return wins.map((w) => ({ id: w.label, type: 'page', title: w.title, url: w.url }));
    }
    if (!this.cdpPort) {
      throw new Error('No active session. Call app_launch, app_connect, or app_connect_bridge first.');
    }
    return await listCdpTargets(this.cdpPort, this.cdpHost);
  }

  async switchSurface(selector: SurfaceSelector): Promise<{
    surface: SurfaceInfo;
    snapshotText: string;
  }> {
    const wantsNative =
      selector.surface === 'native' ||
      Boolean(selector.handle || selector.className) ||
      (selector.surface !== 'web' && !this.transport && (this.activeSurfaceKind === 'native' || Boolean(selector.pid)));

    if (wantsNative) {
      const res = await this.connectNative(selector);
      return { surface: res.window, snapshotText: res.initialSnapshotText };
    }

    if (!this.transport || !this.transport.connected) {
      throw new Error('No active Web/WebView session to switch to.');
    }
    this.activeSurfaceKind = 'web';

    if (selector.targetId || selector.titleIncludes || selector.urlIncludes) {
      const targets = await this.listWindows();
      const chosen = targets.find((t) => {
        if (selector.targetId && t.id === selector.targetId) return true;
        if (selector.titleIncludes && t.title.toLowerCase().includes(selector.titleIncludes.toLowerCase())) {
          return true;
        }
        if (selector.urlIncludes && t.url.toLowerCase().includes(selector.urlIncludes.toLowerCase())) {
          return true;
        }
        return false;
      });
      if (!chosen) {
        throw new Error(
          `No matching Web window found. Available windows:\n${targets
            .map((t) => `- ${t.id} | "${t.title}" | ${t.url}`)
            .join('\n')}`
        );
      }
      if (this.transport.kind === 'bridge') {
        const bridge = this.transport as BridgeClient;
        await bridge.focusWindow(chosen.id, { activate: false });
        await bridge.evaluate(PROBE_SCRIPT, false);
        this.probeReady = true;
        this.activeTarget = chosen;
      } else if (chosen.id !== this.activeTarget?.id) {
        await this.attachToTarget(chosen);
      }
    }

    this.lastSnapshot = null;
    const snap = await this.captureSnapshot({ includeLayoutAudit: true });
    const win = this.activeTarget ?? { id: 'main', type: 'page', title: snap.raw.title, url: snap.raw.url };
    return {
      surface: { id: win.id, kind: 'web', title: win.title, url: win.url },
      snapshotText: snap.formatted,
    };
  }

  async switchWindow(selector: SurfaceSelector): Promise<{
    window: CdpTarget;
    snapshotText: string;
  }> {
    const res = await this.switchSurface(selector);
    return {
      window: {
        id: res.surface.id,
        type: res.surface.kind === 'native' ? 'native' : 'page',
        title: res.surface.title,
        url: res.surface.url ?? `native://${res.surface.className ?? 'window'}/${res.surface.id}`,
      },
      snapshotText: res.snapshotText,
    };
  }

  private async attachToTarget(target: CdpTarget): Promise<void> {
    await this.disconnectTransportOnly();

    if (!target.webSocketDebuggerUrl) {
      throw new Error(`Target "${target.id}" does not expose a webSocketDebuggerUrl.`);
    }

    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect(10_000);
    await client.enableDomains();

    client.onConsole((entry) => {
      this.pushConsole(entry);
    });
    client.onNavigate(() => {
      this.probeReady = false;
    });

    await client.addInitScript(PROBE_SCRIPT);
    await this.waitForDocumentReady(client, target.url);
    await client.evaluate(PROBE_SCRIPT, false);
    this.probeReady = true;

    this.transport = client;
    this.activeTarget = target;

    if (this.activeMocks.length > 0) {
      await this.syncMocksToTransport();
    }
  }

  private async waitForDocumentReady(
    client: CdpClient,
    expectedUrl: string,
    timeoutMs = 10_000
  ): Promise<void> {
    const expectNonBlank = Boolean(expectedUrl) && !/^about:blank(?:[?#].*)?$/i.test(expectedUrl);
    const deadline = Date.now() + timeoutMs;
    let interactiveSince: number | null = null;

    while (Date.now() < deadline && client.connected) {
      try {
        const state = await client.evaluate<{
          href?: string;
          readyState?: string;
          hasBody?: boolean;
        }>('({ href: window.location.href, readyState: document.readyState, hasBody: Boolean(document.body) })', false);

        const isBlank = !state?.href || /^about:blank(?:[?#].*)?$/i.test(state.href);
        if (!expectNonBlank || !isBlank) {
          if (state?.readyState === 'complete' && state?.hasBody) {
            return;
          }
          if (state?.readyState === 'interactive' && state?.hasBody) {
            interactiveSince ??= Date.now();
            if (Date.now() - interactiveSince >= 1_500) {
              return;
            }
          }
        }
      } catch {
        // Ignore transient execution context errors while navigation commits.
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  private pushConsole(entry: ConsoleLogEntry): void {
    this.consoleLogs.push(entry);
    if (this.consoleLogs.length > MAX_CONSOLE_LOGS) {
      this.consoleLogs.shift();
    }
  }

  private requireTransport(): PageTransport {
    if (!this.transport || !this.transport.connected) {
      throw new Error(
        'Not connected to any Tauri window. Call app_launch, app_connect, or app_connect_bridge first.'
      );
    }
    return this.transport;
  }

  private async ensureProbe(): Promise<PageTransport> {
    const t = this.requireTransport();
    if (!this.probeReady) {
      await t.evaluate(PROBE_SCRIPT, false);
      if (this.activeMocks.length > 0) {
        await t.evaluate(`window.__PUSHME__.setIpcMocks(${JSON.stringify(this.activeMocks)})`, false);
      }
      this.probeReady = true;
    }
    return t;
  }

  private async evalProbe<T>(expression: string, awaitPromise = false): Promise<T> {
    const t = await this.ensureProbe();
    try {
      return await t.evaluate<T>(expression, awaitPromise);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Cannot read properties of undefined|__PUSHME__|is not defined|Execution context was destroyed|Cannot find context/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 50));
        this.probeReady = false;
        await this.ensureProbe();
        return await t.evaluate<T>(expression, awaitPromise);
      }
      throw err;
    }
  }

  private enrichLocatorWithI18n(locator?: SemanticLocator): SemanticLocator | undefined {
    if (!locator) return undefined;
    if (!locator.name || !this.appMap?.i18nAliases) return locator;
    const aliases = this.appMap.i18nAliases[locator.name.trim().toLowerCase()];
    if (!aliases || aliases.length === 0) return locator;
    return {
      ...locator,
      nameAliases: [...new Set([...(locator.nameAliases ?? []), ...aliases])],
    };
  }

  private async syncMocksToTransport(): Promise<void> {
    const t = await this.ensureProbe();
    await t.evaluate(`window.__PUSHME__.setIpcMocks(${JSON.stringify(this.activeMocks)})`, false);
    if (t.setIpcMocks) {
      await t.setIpcMocks(this.activeMocks);
    }
  }

  async mockIpc(rule: IpcMockRule): Promise<{ activeCount: number }> {
    // Replace existing non-once mock for same command + matchArgs, or prepend
    this.activeMocks.unshift({ ...rule });
    if (this.isConnected) {
      await this.syncMocksToTransport();
    }
    return { activeCount: this.activeMocks.length };
  }

  async clearIpcMocks(command?: string): Promise<{ activeCount: number }> {
    if (!command) {
      this.activeMocks = [];
    } else {
      this.activeMocks = this.activeMocks.filter((m) => m.command !== command);
    }
    if (this.isConnected) {
      await this.syncMocksToTransport();
    }
    return { activeCount: this.activeMocks.length };
  }

  listIpcMocks(): IpcMockRule[] {
    return [...this.activeMocks];
  }

  async captureSnapshot(
    options: {
      scope?: string;
      preferTopLayer?: boolean;
      maxElements?: number;
      maxTextNodes?: number;
      includeLayoutAudit?: boolean;
      diffOnly?: boolean;
      mode?: 'compact' | 'ux';
    } = {}
  ): Promise<{
    raw: RawUiSnapshot;
    diff: SnapshotDiff;
    formatted: string;
    diffText: string;
  }> {
    const raw =
      this.activeSurfaceKind === 'native' && this.nativeDriver
        ? await this.nativeDriver.snapshot({
            maxElements: options.maxElements,
            maxTextNodes: options.maxTextNodes,
            includeLayoutAudit: options.includeLayoutAudit ?? true,
          })
        : await this.evalProbe<RawUiSnapshot>(
            `window.__PUSHME__.snapshot(${JSON.stringify({
              scope: options.scope,
              preferTopLayer: options.preferTopLayer,
              maxElements: options.maxElements,
              maxTextNodes: options.maxTextNodes,
              includeLayoutAudit: options.includeLayoutAudit ?? true,
            })})`,
            false
          );

    const diff = computeSnapshotDiff(this.lastSnapshot, raw);
    const diffText = formatSnapshotDiff(diff);
    const formatted = formatSemanticSnapshot(raw, {
      windowTitle: raw.title || this.activeTarget?.title,
      includeLayoutAudit: options.includeLayoutAudit ?? true,
      mode: options.mode ?? 'compact',
    });

    this.lastSnapshot = raw;
    return { raw, diff, formatted, diffText };
  }

  async queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    css?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }> {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      return await this.nativeDriver.queryElements(query);
    }
    return await this.evalProbe(
      `window.__PUSHME__.queryElements(${JSON.stringify(query)})`,
      false
    );
  }

  async getEditorContent(target?: { ref?: string; locator?: SemanticLocator }): Promise<{
    ok: boolean;
    kind?: string;
    content?: string;
    error?: string;
  }> {
    return await this.evalProbe(
      `window.__PUSHME__.getEditorContent(${JSON.stringify({
        ref: target?.ref,
        locator: this.enrichLocatorWithI18n(target?.locator),
      })})`,
      false
    );
  }

  async getDiagnostics(options: { includeLogs?: boolean; limit?: number } = {}): Promise<{
    ipcTraces: IpcTraceEntry[];
    consoleLogs: ConsoleLogEntry[];
    layoutIssues: RawUiSnapshot['layoutIssues'];
    processLogs?: { stdout: string[]; stderr: string[] };
  }> {
    if (this.activeSurfaceKind === 'native') {
      return {
        ipcTraces: [],
        consoleLogs: [],
        layoutIssues: this.lastSnapshot?.layoutIssues ?? [],
        processLogs: this.launchedApp?.getLogs(),
      };
    }
    const limit = options.limit ?? 40;
    const ipcTraces = await this.evalProbe<IpcTraceEntry[]>(
      `window.__PUSHME__.getIpcTraces(0, ${limit})`,
      false
    );
    const logs = options.includeLogs
      ? this.consoleLogs.slice(-limit)
      : this.consoleLogs
          .filter((l) => l.level === 'error' || l.level === 'warn' || l.level === 'exception')
          .slice(-limit);

    const layoutIssues = this.lastSnapshot?.layoutIssues ?? [];
    const processLogs = this.launchedApp?.getLogs();

    return {
      ipcTraces,
      consoleLogs: logs,
      layoutIssues,
      processLogs,
    };
  }

  async fastCheckText(text: string): Promise<boolean> {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      const snap = await this.captureSnapshot({ includeLayoutAudit: false });
      const needle = text.toLowerCase();
      if (snap.formatted.toLowerCase().includes(needle)) return true;
      return snap.raw.elements.some(
        (e) =>
          e.name.toLowerCase().includes(needle) ||
          (e.value ?? '').toLowerCase().includes(needle)
      );
    }
    return await this.evalProbe<boolean>(`window.__PUSHME__.fastCheckText(${JSON.stringify(text)})`, false);
  }

  async getRoute(): Promise<string> {
    if (this.activeSurfaceKind === 'native') {
      return this.lastSnapshot?.route ?? '/native';
    }
    return await this.evalProbe<string>('window.__PUSHME__.getRoute()', false);
  }

  async inspectElement(options: {
    ref?: string;
    locator?: SemanticLocator;
    compareWith?: { ref?: string; locator?: SemanticLocator };
    checkHover?: boolean;
    checkFocus?: boolean;
  }): Promise<ElementStyleInspection> {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      return await this.nativeDriver.inspectElement({
        ref: options.ref,
        locator: this.enrichLocatorWithI18n(options.locator),
        compareWith: options.compareWith
          ? {
              ref: options.compareWith.ref,
              locator: this.enrichLocatorWithI18n(options.compareWith.locator),
            }
          : undefined,
      });
    }
    const targetPayload = {
      ref: options.ref,
      locator: this.enrichLocatorWithI18n(options.locator),
    };
    const comparePayload = options.compareWith
      ? {
          ref: options.compareWith.ref,
          locator: this.enrichLocatorWithI18n(options.compareWith.locator),
        }
      : undefined;

    const info = await this.evalProbe<ElementStyleInspection>(
      `window.__PUSHME__.inspectElement(${JSON.stringify(targetPayload)}, ${JSON.stringify({
        compareWith: comparePayload,
      })})`,
      false
    );

    if (!info.found || !info.bbox) {
      return info;
    }

    const t = this.requireTransport();
    const cx = Math.round(info.bbox.x + info.bbox.width / 2);
    const cy = Math.round(info.bbox.y + info.bbox.height / 2);

    if (options.checkHover) {
      const before = await this.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await t.dispatchMouseMove(cx, cy);
      await new Promise((r) => setTimeout(r, 40));
      const after = await this.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await t.dispatchMouseMove(0, 0).catch(() => {});
      const diff: Record<string, { before: string; after: string }> = {};
      if (before && after) {
        for (const k of Object.keys(before)) {
          if (before[k] !== after[k]) {
            diff[k] = { before: before[k], after: after[k] };
          }
        }
      }
      info.hoverDiff = diff;
    }

    if (options.checkFocus) {
      const before = await this.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await this.evalProbe(
        `window.__PUSHME__.focusElement(${JSON.stringify(targetPayload)})`,
        false
      );
      await new Promise((r) => setTimeout(r, 30));
      const after = await this.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      const diff: Record<string, { before: string; after: string }> = {};
      if (before && after) {
        for (const k of Object.keys(before)) {
          if (before[k] !== after[k]) {
            diff[k] = { before: before[k], after: after[k] };
          }
        }
      }
      info.focusDiff = diff;
    }

    return info;
  }

  async auditUx(options: { scope?: string; preferTopLayer?: boolean } = {}): Promise<UxAuditReport> {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      return await this.nativeDriver.auditUx();
    }
    return await this.evalProbe<UxAuditReport>(
      `window.__PUSHME__.auditUx(${JSON.stringify({
        scope: options.scope,
        preferTopLayer: options.preferTopLayer,
      })})`,
      false
    );
  }

  async setViewport(config: ViewportConfig): Promise<{
    width: number;
    height: number;
    deviceScaleFactor: number;
    colorScheme?: string;
    reducedMotion?: string;
  }> {
    const t = this.requireTransport();
    if (config.reset) {
      if (t.clearViewport) await t.clearViewport();
      if (t.setEmulatedMedia) await t.setEmulatedMedia({ colorScheme: 'no-preference', reducedMotion: 'no-preference' });
    } else {
      if (config.width && config.height) {
        if (!t.setViewport) {
          throw new Error(`Current transport (${t.kind}) does not support viewport resizing.`);
        }
        await t.setViewport({
          width: config.width,
          height: config.height,
          deviceScaleFactor: config.deviceScaleFactor ?? 1,
        });
      }
      if ((config.colorScheme || config.reducedMotion) && t.setEmulatedMedia) {
        await t.setEmulatedMedia({
          colorScheme: config.colorScheme,
          reducedMotion: config.reducedMotion,
        });
      }
    }

    await new Promise((r) => setTimeout(r, 40));
    const dims = await this.evalProbe<{ width: number; height: number; devicePixelRatio: number }>(
      '({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 })',
      false
    );
    return {
      width: dims.width,
      height: dims.height,
      deviceScaleFactor: dims.devicePixelRatio,
      colorScheme: config.colorScheme,
      reducedMotion: config.reducedMotion,
    };
  }

  async captureScreenshot(options: ScreenshotOptions = {}): Promise<{
    base64: string;
    mimeType: string;
    width?: number;
    height?: number;
    savedPath?: string;
  }> {
    const t = this.requireTransport();
    if (!t.captureScreenshot) {
      throw new Error(`Screenshot capture is not supported on transport "${t.kind}".`);
    }

    const format = options.format ?? 'jpeg';
    const quality = format === 'png' ? undefined : (options.quality ?? 80);
    let clip = options.clip;

    if (!clip && (options.ref || options.locator)) {
      const info = await this.evalProbe<PreparedTargetInfo & { bbox?: { x: number; y: number; width: number; height: number } }>(
        `window.__PUSHME__.prepareForInteraction(${JSON.stringify({
          ref: options.ref,
          locator: this.enrichLocatorWithI18n(options.locator),
        })})`,
        false
      );
      if (!info.found || !info.bbox) {
        throw new Error(`Screenshot target not found (${options.ref ?? JSON.stringify(options.locator)}).`);
      }
      const pad = options.padding ?? 8;
      const vp = await this.evalProbe<{ w: number; h: number }>(
        '({ w: window.innerWidth, h: window.innerHeight })',
        false
      );
      const x = Math.max(0, Math.floor(info.bbox.x - pad));
      const y = Math.max(0, Math.floor(info.bbox.y - pad));
      const right = Math.min(vp.w, Math.ceil(info.bbox.x + info.bbox.width + pad));
      const bottom = Math.min(vp.h, Math.ceil(info.bbox.y + info.bbox.height + pad));
      clip = {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      };
    }

    const base64 = await t.captureScreenshot({
      format,
      quality,
      clip: clip ? { ...clip, scale: 1 } : undefined,
    });

    let savedPath: string | undefined;
    if (options.savePath) {
      savedPath = path.resolve(options.savePath);
      await fs.mkdir(path.dirname(savedPath), { recursive: true });
      await fs.writeFile(savedPath, Buffer.from(base64, 'base64'));
    }

    return {
      base64,
      mimeType: format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg',
      width: clip ? clip.width : undefined,
      height: clip ? clip.height : undefined,
      savedPath,
    };
  }

  async act(req: ActionRequest): Promise<ActionExecutionResult> {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      const prevSnapshot =
        this.lastSnapshot ?? (await this.captureSnapshot({ includeLayoutAudit: false })).raw;
      const enrichedLocator = this.enrichLocatorWithI18n(req.locator);
      const res = await this.nativeDriver.act(req, enrichedLocator);
      const diff = computeSnapshotDiff(prevSnapshot, res.snapshot);
      const diffText = formatSnapshotDiff(diff, res.newIpc, []);
      this.lastSnapshot = res.snapshot;
      if (res.ok && this.recordingEnabled) {
        const matched = resolveNativeElement(prevSnapshot, { ref: req.ref, locator: enrichedLocator });
        this.recordedSteps.push({
          index: this.recordedSteps.length + 1,
          timestamp: Date.now(),
          routeBefore: prevSnapshot.route,
          routeAfter: res.snapshot.route,
          action: req.action,
          targetDescription: res.target,
          locator: matched?.locator ?? req.locator,
          value: req.value,
          key: req.key,
          direction: req.direction,
        });
      }
      return {
        ok: res.ok,
        action: req.action,
        target: res.target,
        warning: res.warning,
        error: res.error,
        diff,
        diffText,
        newIpc: res.newIpc,
        newErrors: [],
        snapshot: res.snapshot,
      };
    }

    const t = await this.ensureProbe();
    const prevSnapshot =
      this.lastSnapshot ?? (await this.captureSnapshot({ includeLayoutAudit: false })).raw;
    const beforeConsoleLen = this.consoleLogs.length;

    const enrichedLocator = this.enrichLocatorWithI18n(req.locator);
    const enrichedTargetLocator = this.enrichLocatorWithI18n(req.targetLocator);

    let warning: string | undefined;
    let resolvedInfo: PreparedTargetInfo | null = null;

    const needsTarget =
      req.action !== 'press_key' &&
      req.action !== 'scroll_until_visible' &&
      req.action !== 'editor_set' &&
      !(req.action === 'scroll' && !req.ref && !enrichedLocator);

    if (needsTarget && !req.ref && !enrichedLocator) {
      throw new Error(`Action "${req.action}" requires either "ref" (e.g. "@e3") or "locator".`);
    }

    const prep = await this.evalProbe<{ lastIpcId: number; target: PreparedTargetInfo | null }>(
      `window.__PUSHME__.prepareAndGetIpc(${JSON.stringify(
        needsTarget ? { ref: req.ref, locator: enrichedLocator } : null
      )})`,
      false
    );
    const beforeIpcId = prep.lastIpcId;
    resolvedInfo = prep.target;

    if (needsTarget) {
      if (!resolvedInfo || !resolvedInfo.found || !resolvedInfo.center) {
        const fresh = await this.captureSnapshot({ includeLayoutAudit: false });
        return {
          ok: false,
          action: req.action,
          error: `Target element not found (${req.ref ?? JSON.stringify(req.locator)}).`,
          diff: fresh.diff,
          diffText: fresh.diffText,
          newIpc: [],
          newErrors: [],
          snapshot: fresh.raw,
        };
      }

      if (resolvedInfo.disabled && req.action !== 'hover' && req.action !== 'scroll') {
        const fresh = await this.captureSnapshot({ includeLayoutAudit: false });
        return {
          ok: false,
          action: req.action,
          target: `${resolvedInfo.role} "${resolvedInfo.name ?? ''}"`,
          error: `Target element is disabled (${resolvedInfo.ref ?? resolvedInfo.name}).`,
          diff: fresh.diff,
          diffText: fresh.diffText,
          newIpc: [],
          newErrors: [],
          snapshot: fresh.raw,
        };
      }

      if (
        resolvedInfo.occludedBy &&
        (req.action === 'click' || req.action === 'dblclick' || req.action === 'right_click')
      ) {
        warning = `Element appeared occluded by "${resolvedInfo.occludedBy}" at center (${resolvedInfo.center.x}, ${resolvedInfo.center.y}).`;
      }
    }

    const cx = resolvedInfo?.center?.x ?? 0;
    const cy = resolvedInfo?.center?.y ?? 0;

    switch (req.action) {
      case 'click':
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        break;
      case 'dblclick':
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 2 });
        break;
      case 'right_click':
        await t.dispatchMouseClick(cx, cy, { button: 'right', clickCount: 1 });
        break;
      case 'hover':
        await t.dispatchMouseMove(cx, cy);
        break;
      case 'focus':
        await this.evalProbe(
          `window.__PUSHME__.focusElement(${JSON.stringify({ ref: req.ref, locator: enrichedLocator })})`,
          false
        );
        break;
      case 'clear': {
        const res = await this.evalProbe<{ ok: boolean; error?: string }>(
          `window.__PUSHME__.clearInput(${JSON.stringify({ ref: req.ref, locator: enrichedLocator })})`,
          false
        );
        if (!res.ok) throw new Error(res.error || 'Failed to clear input');
        break;
      }
      case 'fill': {
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        const clearRes = await this.evalProbe<{ ok: boolean; error?: string }>(
          `window.__PUSHME__.clearInput(${JSON.stringify({ ref: req.ref, locator: enrichedLocator })})`,
          false
        );
        if (!clearRes.ok) {
          await t.dispatchKey('a', ['Control']);
          await t.dispatchKey('Backspace');
        }
        if (req.value) {
          await t.dispatchInsertText(req.value);
        }
        break;
      }
      case 'type': {
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        if (req.value) {
          await t.dispatchInsertText(req.value);
        }
        break;
      }
      case 'press_key': {
        if (!req.key) throw new Error('Action "press_key" requires "key" (e.g. "Enter", "Escape", "Tab").');
        if (resolvedInfo?.center) {
          await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        }
        await t.dispatchKey(req.key, req.modifiers);
        break;
      }
      case 'select_option': {
        if (req.value === undefined) throw new Error('Action "select_option" requires "value".');
        let res = await this.evalProbe<{ ok: boolean; isCustomSelect?: boolean; error?: string }>(
          `window.__PUSHME__.setSelectOption(${JSON.stringify({
            ref: req.ref,
            locator: enrichedLocator,
          })}, ${JSON.stringify(req.value)})`,
          false
        );
        if (!res.ok && res.isCustomSelect) {
          res = await this.evalProbe<{ ok: boolean; error?: string }>(
            `window.__PUSHME__.selectCustomOption(${JSON.stringify({
              ref: req.ref,
              locator: enrichedLocator,
            })}, ${JSON.stringify(req.value)})`,
            true
          );
        }
        if (!res.ok) throw new Error(res.error || 'Failed to select option');
        break;
      }
      case 'check': {
        if (!resolvedInfo?.checked) {
          await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        }
        break;
      }
      case 'uncheck': {
        if (resolvedInfo?.checked) {
          await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        }
        break;
      }
      case 'scroll': {
        const dir = req.direction ?? 'down';
        const amt = req.amount ?? 400;
        await this.evalProbe(
          `window.__PUSHME__.scrollTarget(${JSON.stringify(
            req.ref || enrichedLocator ? { ref: req.ref, locator: enrichedLocator } : null
          )}, ${JSON.stringify(dir)}, ${amt})`,
          false
        );
        break;
      }
      case 'drag_and_drop': {
        let toX = cx + (req.offsetX ?? 0);
        let toY = cy + (req.offsetY ?? 0);
        if (req.targetRef || enrichedTargetLocator) {
          const destInfo = await this.evalProbe<PreparedTargetInfo>(
            `window.__PUSHME__.prepareForInteraction(${JSON.stringify({
              ref: req.targetRef,
              locator: enrichedTargetLocator,
            })})`,
            false
          );
          if (!destInfo.found || !destInfo.center) {
            const fresh = await this.captureSnapshot({ includeLayoutAudit: false });
            return {
              ok: false,
              action: req.action,
              error: `Drag target not found (${req.targetRef ?? JSON.stringify(req.targetLocator)}).`,
              diff: fresh.diff,
              diffText: fresh.diffText,
              newIpc: [],
              newErrors: [],
              snapshot: fresh.raw,
            };
          }
          toX = destInfo.center.x;
          toY = destInfo.center.y;
        } else if (req.offsetX === undefined && req.offsetY === undefined) {
          throw new Error('drag_and_drop requires targetRef/targetLocator or offsetX/offsetY.');
        }
        await t.dispatchDragAndDrop(cx, cy, toX, toY, 8);
        break;
      }
      case 'scroll_until_visible': {
        const maxScrolls = req.maxScrolls ?? 15;
        const dir = req.direction ?? 'down';
        const amt = req.amount ?? 360;
        const searchLocator = enrichedTargetLocator ?? enrichedLocator;
        const searchText = req.text ?? req.value;
        if (!searchLocator && !searchText) {
          throw new Error('scroll_until_visible requires targetLocator/locator or text.');
        }

        const scrollRes = await this.evalProbe<{ found: boolean; scrollsDone: number }>(
          `window.__PUSHME__.scrollUntilVisibleAsync(${JSON.stringify({
            containerTarget: req.ref || enrichedLocator ? { ref: req.ref, locator: enrichedLocator } : null,
            searchLocator,
            searchText,
            direction: dir,
            amount: amt,
            maxScrolls,
          })})`,
          true
        );

        if (!scrollRes.found) {
          const fresh = await this.captureSnapshot({ includeLayoutAudit: false });
          return {
            ok: false,
            action: req.action,
            error: `Target did not become visible after scrolling (${searchText ?? JSON.stringify(searchLocator)}).`,
            diff: fresh.diff,
            diffText: fresh.diffText,
            newIpc: [],
            newErrors: [],
            snapshot: fresh.raw,
          };
        }
        break;
      }
      case 'editor_set': {
        const res = await this.evalProbe<{
          ok: boolean;
          error?: string;
          needsCdpReplace?: boolean;
          center?: { x: number; y: number };
        }>(
          `window.__PUSHME__.setEditorContent(${JSON.stringify({
            ref: req.ref,
            locator: enrichedLocator,
          })}, ${JSON.stringify(req.value ?? '')})`,
          false
        );
        if (!res.ok) {
          throw new Error(res.error || 'Editor element not found');
        }
        if (res.needsCdpReplace && res.center) {
          await t.dispatchMouseClick(res.center.x, res.center.y, { button: 'left', clickCount: 1 });
          await t.dispatchKey('a', ['Control']);
          await t.dispatchKey('Backspace');
          if (req.value) {
            await t.dispatchInsertText(req.value);
          }
        }
        break;
      }
    }

    const settleMs = req.settleMs ?? 150;
    const quietMs = req.quietMs ?? 35;
    const post = await this.evalProbe<{ snapshot: RawUiSnapshot; newIpc: IpcTraceEntry[] }>(
      `window.__PUSHME__.postActionCapture(${JSON.stringify({
        settleMs,
        quietMs,
        beforeIpcId,
        includeLayoutAudit: req.includeLayoutAudit ?? false,
      })})`,
      true
    );

    const nextSnapshot = post.snapshot;
    const newIpc = post.newIpc;
    const newErrors = this.consoleLogs
      .slice(beforeConsoleLen)
      .filter((l) => l.level === 'error' || l.level === 'exception');

    const diff = computeSnapshotDiff(prevSnapshot, nextSnapshot);
    const diffText = formatSnapshotDiff(diff, newIpc, newErrors);
    this.lastSnapshot = nextSnapshot;

    const targetDesc = resolvedInfo
      ? `${resolvedInfo.role ?? resolvedInfo.tag ?? 'element'}${resolvedInfo.name ? ` "${resolvedInfo.name}"` : ''}`
      : undefined;

    if (this.recordingEnabled) {
      this.recordedSteps.push({
        index: this.recordedSteps.length + 1,
        timestamp: Date.now(),
        routeBefore: prevSnapshot.route,
        routeAfter: nextSnapshot.route,
        action: req.action,
        targetDescription: targetDesc,
        locator: resolvedInfo?.locator ?? req.locator,
        targetLocator: req.targetLocator,
        offsetX: req.offsetX,
        offsetY: req.offsetY,
        value: req.value,
        text: req.text,
        key: req.key,
        modifiers: req.modifiers,
        direction: req.direction,
        amount: req.amount,
        maxScrolls: req.maxScrolls,
      });
    }

    return {
      ok: true,
      action: req.action,
      target: targetDesc,
      warning,
      diff,
      diffText,
      newIpc,
      newErrors,
      snapshot: nextSnapshot,
    };
  }

  async waitFor(cond: WaitConditionInput): Promise<{
    satisfied: boolean;
    elapsedMs: number;
    snapshotText: string;
  }> {
    const timeoutMs = cond.timeoutMs ?? 8000;
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      const start = Date.now();
      const deadline = start + timeoutMs;
      const initialRoute = this.lastSnapshot?.route ?? '';
      let lastFormatted = '';
      while (Date.now() < deadline) {
        const snap = await this.captureSnapshot({ includeLayoutAudit: false });
        lastFormatted = snap.formatted;
        let ok = false;
        if (cond.type === 'text_appear' && cond.text) {
          ok = snap.formatted.toLowerCase().includes(cond.text.toLowerCase());
        } else if (cond.type === 'text_disappear' && cond.text) {
          ok = !snap.formatted.toLowerCase().includes(cond.text.toLowerCase());
        } else if (cond.type === 'element_visible') {
          ok = Boolean(resolveNativeElement(snap.raw, { ref: cond.ref, locator: this.enrichLocatorWithI18n(cond.locator) }));
        } else if (cond.type === 'element_hidden') {
          ok = !resolveNativeElement(snap.raw, { ref: cond.ref, locator: this.enrichLocatorWithI18n(cond.locator) });
        } else if (cond.type === 'route_change') {
          ok = snap.raw.route !== initialRoute && (!cond.expected || snap.raw.route.includes(cond.expected));
        }
        if (ok) {
          return { satisfied: true, elapsedMs: Date.now() - start, snapshotText: snap.formatted };
        }
        await new Promise((r) => setTimeout(r, cond.pollIntervalMs ?? 60));
      }
      return { satisfied: false, elapsedMs: Date.now() - start, snapshotText: lastFormatted };
    }

    const initialRoute = this.lastSnapshot?.route ?? '';
    const sinceIpcId = await this.evalProbe<number>('window.__PUSHME__.getLastIpcId()', false);
    const enrichedLoc = this.enrichLocatorWithI18n(cond.locator);

    const res = await this.evalProbe<{ satisfied: boolean; elapsedMs: number }>(
      `window.__PUSHME__.waitForConditionAsync(${JSON.stringify({
        type: cond.type,
        text: cond.text,
        ref: cond.ref,
        locator: enrichedLoc,
        expected: cond.expected,
        command: cond.command,
        initialRoute,
        sinceIpcId,
      })}, ${timeoutMs})`,
      true
    );

    const snap = await this.captureSnapshot({ includeLayoutAudit: false });
    return {
      satisfied: res.satisfied,
      elapsedMs: res.elapsedMs,
      snapshotText: snap.formatted,
    };
  }

  getRecordedSteps(): RecordedStep[] {
    return [...this.recordedSteps];
  }

  clearRecordedSteps(): void {
    this.recordedSteps = [];
  }

  setRecording(enabled: boolean): void {
    this.recordingEnabled = enabled;
  }

  private async disconnectTransportOnly(): Promise<void> {
    this.probeReady = false;
    if (this.transport) {
      await this.transport.close().catch(() => {});
      this.transport = null;
    }
    this.activeTarget = null;
  }

  async close(terminateApp = true): Promise<void> {
    await this.disconnectTransportOnly();
    if (this.nativeDriver) {
      await this.nativeDriver.close().catch(() => {});
      this.nativeDriver = null;
    }
    this.activeSurfaceKind = 'web';
    this.consoleLogs = [];
    this.lastSnapshot = null;
    this.cdpPort = null;

    if (terminateApp && this.launchedApp) {
      const app = this.launchedApp;
      this.launchedApp = null;
      await app.terminate();
    }
  }
}
