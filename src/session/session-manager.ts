import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LiveAgentMeta,
  LiveCursorRole,
  LiveEvent,
  LiveSurfaceMeta,
} from '../live/types.js';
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
  WebSurfaceDriver,
  type DriverActionResult,
  type MacosNativeDriver,
  type SurfaceDriver,
  type SurfaceSelector,
  type WindowsNativeDriver,
} from '../drivers/index.js';
import { PROBE_SCRIPT } from '../probe/probe-script.js';
import {
  computeSnapshotDiff,
  formatSemanticSnapshot,
  formatSnapshotDiff,
} from '../probe/snapshot-formatter.js';
import { collectPerformanceSnapshot } from '../audit/perf-collector.js';
import {
  applySessionSeed,
  captureSessionSeed,
  readSessionSeedFile,
} from './session-seed.js';
import type {
  ActionRequest,
  AppMap,
  BoundingBox,
  CanvasNodeSource,
  CanvasSemanticNode,
  CdpTarget,
  ConsoleLogEntry,
  ElementStyleInspection,
  IntentProfile,
  IpcMockRule,
  IpcTraceEntry,
  NetworkConditionConfig,
  NetworkConditionProfile,
  PerformanceMetricsSnapshot,
  RawUiSnapshot,
  RecordedStep,
  ResilienceHealthReport,
  ScreenshotOptions,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
  SessionSeedBundle,
  SnapshotDiff,
  SurfaceCapabilities,
  SurfaceInfo,
  TestIntentMode,
  UxAuditReport,
  ViewportConfig,
} from '../types.js';

interface PreparedTargetInfo {
  found: boolean;
  isCanvasNode?: boolean;
  isCanvasFallback?: boolean;
  canvasSource?: CanvasNodeSource;
  ref?: string;
  tag?: string;
  role?: string;
  name?: string;
  disabled?: boolean;
  checked?: boolean;
  inViewport?: boolean;
  occludedBy?: string;
  bbox?: BoundingBox;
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

export const NETWORK_PROFILES: Record<NetworkConditionProfile, NetworkConditionConfig> = {
  online: { offline: false, latencyMs: 0, downloadThroughput: -1, uploadThroughput: -1 },
  offline: { offline: true, latencyMs: 0, downloadThroughput: 0, uploadThroughput: 0 },
  slow_3g: {
    offline: false,
    latencyMs: 400,
    downloadThroughput: Math.round((500 * 1024) / 8),
    uploadThroughput: Math.round((500 * 1024) / 8),
  },
  fast_3g: {
    offline: false,
    latencyMs: 150,
    downloadThroughput: Math.round((1500 * 1024) / 8),
    uploadThroughput: Math.round((750 * 1024) / 8),
  },
};

export class SessionManager {
  private launchedApp: LaunchedAppHandle | null = null;
  private cdpHost = '127.0.0.1';
  private cdpPort: number | null = null;
  private activeTarget: CdpTarget | null = null;
  private transport: PageTransport | null = null;
  private nativeDriver: (WindowsNativeDriver | MacosNativeDriver) | null = null;
  private readonly webDriver: WebSurfaceDriver;
  private activeSurfaceKind: 'web' | 'native' = 'web';
  private consoleLogs: ConsoleLogEntry[] = [];
  private lastSnapshot: RawUiSnapshot | null = null;
  private recordedSteps: RecordedStep[] = [];
  private recordingEnabled = true;
  private activeMocks: IpcMockRule[] = [];
  private pendingMockSync: Promise<void> | null = null;
  private appMap: AppMap | null = null;
  private activeIntent: IntentProfile | null = null;
  private recentNoOpSignatures: string[] = [];
  private knownWebTargetIds = new Set<string>();
  private probeReady = false;
  private liveListeners = new Set<(event: LiveEvent) => void>();
  private liveSeq = 0;
  private liveCaptureSeq = 0;
  private liveScreenshotInFlight = false;
  private pendingLiveScreenshot: {
    captureId: string;
    surface: LiveSurfaceMeta;
    agent: LiveAgentMeta;
  } | null = null;
  private liveConfig: {
    enabled: boolean;
    includeTreeBbox: boolean;
    captureScreenshots: boolean;
    agentId: string;
    agentLabel: string;
    color: string;
    sessionId: string;
    liveUrl?: string;
  } = {
    enabled: false,
    includeTreeBbox: false,
    captureScreenshots: process.env.PUSHME_LIVE_SCREENSHOTS !== 'false',
    agentId: process.env.PUSHME_AGENT_ID || `agent-${crypto.randomBytes(3).toString('hex')}`,
    agentLabel: process.env.PUSHME_AGENT_LABEL || 'PushMe Agent',
    color: '#a855f7',
    sessionId: crypto.randomBytes(4).toString('hex'),
  };
  private lastActionMeta: {
    ref?: string;
    bbox?: BoundingBox;
    center?: { x: number; y: number };
    beforeValue?: string;
  } | null = null;

  constructor() {
    this.webDriver = new WebSurfaceDriver({
      getTransport: () => this.transport,
      getTarget: () => this.activeTarget,
      evalProbe: <T>(expr: string, awaitPromise = false) =>
        this.evalProbe<T>(expr, awaitPromise),
      enrichLocator: (loc?: SemanticLocator) => this.enrichLocatorWithI18n(loc),
      executeWebAction: (req: ActionRequest, resolvedLocator?: SemanticLocator) =>
        this.executeWebAction(req, resolvedLocator),
      listWebWindows: () => this.listWindows(),
      switchWebWindow: (selector: SurfaceSelector) => this.switchWindow(selector),
      closeWeb: () => this.disconnectTransportOnly(),
    });
  }

  private get activeDriver(): SurfaceDriver {
    if (this.activeSurfaceKind === 'native' && this.nativeDriver) {
      return this.nativeDriver;
    }
    return this.webDriver;
  }

  get isConnected(): boolean {
    return this.activeDriver.connected;
  }

  get capabilities(): SurfaceCapabilities {
    return this.activeDriver.capabilities;
  }

  get loadedAppMap(): AppMap | null {
    return this.appMap;
  }

  loadAppMap(map: AppMap): void {
    this.appMap = map;
  }

  setActiveIntent(profile: IntentProfile | null): void {
    this.activeIntent = profile;
  }

  getActiveIntent(): IntentProfile | null {
    return this.activeIntent;
  }

  configureLive(opts: {
    enabled?: boolean;
    includeTreeBbox?: boolean;
    captureScreenshots?: boolean;
    agentId?: string;
    agentLabel?: string;
    color?: string;
    liveUrl?: string;
  }): void {
    if (opts.enabled !== undefined) this.liveConfig.enabled = opts.enabled;
    if (opts.includeTreeBbox !== undefined) this.liveConfig.includeTreeBbox = opts.includeTreeBbox;
    if (opts.captureScreenshots !== undefined) this.liveConfig.captureScreenshots = opts.captureScreenshots;
    if (opts.agentId) this.liveConfig.agentId = opts.agentId;
    if (opts.agentLabel) this.liveConfig.agentLabel = opts.agentLabel;
    if (opts.color) this.liveConfig.color = opts.color;
    if (opts.liveUrl !== undefined) this.liveConfig.liveUrl = opts.liveUrl;
  }

  hasLiveListeners(): boolean {
    return this.liveListeners.size > 0;
  }

  getLiveAgentMeta(role: LiveCursorRole = 'agent'): LiveAgentMeta {
    return {
      agentId: this.liveConfig.agentId,
      label: this.liveConfig.agentLabel,
      color: this.liveConfig.color,
      role,
      sessionId: this.liveConfig.sessionId,
    };
  }

  getCurrentSurfaceMeta(): LiveSurfaceMeta {
    if (this.activeSurfaceKind === 'native') {
      const s = this.nativeDriver?.activeSurface;
      return {
        surfaceId: s?.id ?? 'native-main',
        kind: 'native',
        title: s?.title ?? this.lastSnapshot?.title ?? 'Native Window',
        url: s ? `native://${s.className ?? 'window'}/${s.id}` : this.lastSnapshot?.url,
        ...(s?.bbox ? { originOffset: { x: s.bbox.x, y: s.bbox.y } } : {}),
      };
    }
    return {
      surfaceId: this.activeTarget?.id ?? 'main',
      kind: 'web',
      title: this.activeTarget?.title ?? this.lastSnapshot?.title ?? 'Web Target',
      url: this.activeTarget?.url ?? this.lastSnapshot?.url,
    };
  }

  onLiveEvent(listener: (event: LiveEvent) => void): () => void {
    this.liveListeners.add(listener);
    if (!this.liveConfig.enabled) {
      this.liveConfig.enabled = true;
      this.liveConfig.includeTreeBbox = true;
    }
    if (this.isConnected) {
      try {
        listener({
          type: 'session:status',
          connected: this.isConnected,
          targetKind: this.status.targetKind,
          transportKind: this.status.transportKind,
          capabilities: this.capabilities,
          surface: this.getCurrentSurfaceMeta(),
          liveUrl: this.liveConfig.liveUrl,
          agent: this.getLiveAgentMeta('agent'),
          timestamp: Date.now(),
        });
        if (this.lastSnapshot) {
          const captureId = `${this.liveConfig.sessionId}-${++this.liveCaptureSeq}`;
          const surfaceMeta = this.getCurrentSurfaceMeta();
          const agentMeta = this.getLiveAgentMeta('agent');
          listener({
            type: 'snapshot:captured',
            captureId,
            snapshot: this.lastSnapshot,
            formatted: formatSemanticSnapshot(this.lastSnapshot, {
              windowTitle: this.lastSnapshot.title || this.activeTarget?.title,
              includeLayoutAudit: true,
              mode: 'compact',
            }),
            surface: surfaceMeta,
            agent: agentMeta,
            seq: this.liveSeq,
            timestamp: Date.now(),
          });
          this.scheduleLiveScreenshot(captureId, surfaceMeta, agentMeta);
        }
      } catch {}
    }
    return () => {
      this.liveListeners.delete(listener);
    };
  }

  emitLiveEvent(event: LiveEvent): void {
    if (this.liveListeners.size === 0) return;
    for (const listener of this.liveListeners) {
      try {
        listener(event);
      } catch {
        // Live observer errors must never disrupt automation.
      }
    }
  }

  private scheduleLiveScreenshot(
    captureId: string,
    surface: LiveSurfaceMeta,
    agent: LiveAgentMeta
  ): void {
    if (
      this.liveListeners.size === 0 ||
      this.liveConfig.captureScreenshots === false ||
      this.activeSurfaceKind !== 'web'
    ) {
      return;
    }
    const t = this.transport;
    if (!t || !t.connected || !t.captureScreenshot) return;

    if (this.liveScreenshotInFlight) {
      this.pendingLiveScreenshot = { captureId, surface, agent };
      return;
    }

    this.liveScreenshotInFlight = true;
    void (async () => {
      try {
        if (!t.connected || !t.captureScreenshot || this.liveListeners.size === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const base64 = await Promise.race([
          t.captureScreenshot({ format: 'jpeg', quality: 65 }).catch(() => ''),
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve(''), 1500);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });

        if (base64 && this.liveListeners.size > 0) {
          this.emitLiveEvent({
            type: 'frame:screenshot',
            captureId,
            screenshot: { base64, mimeType: 'image/jpeg' },
            surface,
            agent,
            timestamp: Date.now(),
          });
        }
      } catch {
        // Ephemeral live screenshots must never disrupt automation.
      } finally {
        this.liveScreenshotInFlight = false;
        const next = this.pendingLiveScreenshot;
        this.pendingLiveScreenshot = null;
        if (next && this.liveListeners.size > 0 && this.transport?.connected) {
          this.scheduleLiveScreenshot(next.captureId, next.surface, next.agent);
        }
      }
    })();
  }

  emitLiveCursor(params: {
    role: LiveCursorRole;
    ref?: string;
    bbox?: BoundingBox;
    center?: { x: number; y: number };
    label?: string;
    detail?: string;
    status?: 'moving' | 'acting' | 'ok' | 'error' | 'idle';
  }): void {
    if (this.liveListeners.size === 0) return;
    const center =
      params.center ??
      (params.bbox
        ? {
            x: Math.round(params.bbox.x + params.bbox.width / 2),
            y: Math.round(params.bbox.y + params.bbox.height / 2),
          }
        : undefined);
    this.emitLiveEvent({
      type: 'cursor:activity',
      role: params.role,
      ref: params.ref,
      bbox: params.bbox,
      center,
      label: params.label,
      detail: params.detail,
      status: params.status ?? 'moving',
      agent: this.getLiveAgentMeta(params.role),
      surface: this.getCurrentSurfaceMeta(),
      timestamp: Date.now(),
    });
  }

  emitLiveFlowStep(step: {
    flowName: string;
    stepIndex: number;
    totalSteps: number;
    action: string;
    name: string;
    status: 'running' | 'ok' | 'failed' | 'healed';
    durationMs?: number;
    error?: string;
  }): void {
    if (this.liveListeners.size === 0) return;
    this.emitLiveEvent({
      type: 'flow:step',
      ...step,
      agent: this.getLiveAgentMeta('actuator'),
      surface: this.getCurrentSurfaceMeta(),
      timestamp: Date.now(),
    });
  }

  private emitSessionStatus(): void {
    if (this.liveListeners.size === 0) return;
    const s = this.status;
    this.emitLiveEvent({
      type: 'session:status',
      connected: s.connected,
      targetKind: s.targetKind,
      transportKind: s.transportKind,
      capabilities: s.capabilities,
      surface: s.connected ? this.getCurrentSurfaceMeta() : null,
      liveUrl: this.liveConfig.liveUrl,
      agent: this.getLiveAgentMeta('agent'),
      timestamp: Date.now(),
    });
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
    activeIntent?: { mode: TestIntentMode; summary: string; targetKeywords: string[] };
    liveUrl?: string;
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
      ...(this.activeIntent
        ? {
            activeIntent: {
              mode: this.activeIntent.mode,
              summary: this.activeIntent.summary,
              targetKeywords: this.activeIntent.targetKeywords,
            },
          }
        : {}),
      ...(this.liveConfig.liveUrl ? { liveUrl: this.liveConfig.liveUrl } : {}),
    };
  }

  getTransport(): PageTransport | null {
    return this.transport;
  }

  getSandboxRoot(): string | undefined {
    return this.launchedApp?.sandboxRoot;
  }

  async evalProbePublic<T>(expression: string, awaitPromise = false): Promise<T> {
    return await this.evalProbe<T>(expression, awaitPromise);
  }

  async saveSessionSeed(
    outputPath: string,
    options: { name?: string; includeSessionStorage?: boolean; includeSandboxSnapshot?: boolean } = {}
  ): Promise<{ bundle: SessionSeedBundle; savedPath: string }> {
    return await captureSessionSeed(this, outputPath, options);
  }

  async loadSessionSeed(
    seedPath: string,
    options: { reloadAfter?: boolean; navigateToSavedUrl?: boolean } = {}
  ): Promise<{
    bundle: SessionSeedBundle;
    appliedCookies: number;
    appliedOrigins: number;
    reloaded: boolean;
  }> {
    return await applySessionSeed(this, seedPath, options);
  }

  async launch(
    options: LaunchOptions & {
      urlIncludes?: string;
      titleIncludes?: string;
      className?: string;
      seedPath?: string;
    }
  ): Promise<{
    targetKind: 'tauri' | 'electron' | 'web' | 'native';
    pid: number;
    cdpPort: number;
    sandboxRoot?: string;
    launchSummary?: string;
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
      this.emitSessionStatus();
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

    let effectiveOptions = options;
    if (options.seedPath) {
      const seedBundle = await readSessionSeedFile(options.seedPath);
      if (seedBundle.sandboxSnapshotDir) {
        effectiveOptions = {
          ...options,
          sandbox: {
            isolateUserDirs: true,
            ...options.sandbox,
            seedSnapshotDir: seedBundle.sandboxSnapshotDir,
          },
        };
      }
    }

    const handle = await launchTarget(effectiveOptions);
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

    for (const tgt of targets) {
      this.knownWebTargetIds.add(tgt.id);
    }
    await this.attachToTarget(targets[0]);
    if (options.seedPath) {
      await this.loadSessionSeed(options.seedPath, { reloadAfter: true }).catch(() => null);
    }
    this.emitSessionStatus();
    let snap = await this.captureSnapshot({ includeLayoutAudit: true });

    const isBlankOrEmpty = (raw: RawUiSnapshot): boolean =>
      raw.url === 'about:blank' ||
      (raw.stats.totalInteractive === 0 &&
        raw.stats.totalNodes === 0 &&
        !(raw.stats.canvasRegions && raw.stats.canvasRegions.length > 0));

    if (isBlankOrEmpty(snap.raw)) {
      const hydrationDeadline = Date.now() + Math.min(10_000, options.startupTimeoutMs ?? 10_000);
      while (Date.now() < hydrationDeadline) {
        await new Promise((r) => setTimeout(r, 200));
        const hasProbe = await this.transport
          ?.evaluate<boolean>('Boolean(window.__PUSHME__)', false)
          .catch(() => false);
        if (!hasProbe) {
          this.probeReady = false;
          await this.ensureProbe().catch(() => null);
        }
        const next = await this.captureSnapshot({ includeLayoutAudit: false }).catch(() => null);
        if (next && !isBlankOrEmpty(next.raw)) {
          snap = await this.captureSnapshot({ includeLayoutAudit: true });
          break;
        }
      }
    }

    return {
      targetKind: handle.targetKind,
      pid: handle.pid,
      cdpPort: handle.cdpPort,
      sandboxRoot: handle.sandboxRoot,
      launchSummary: handle.launchSummary,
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
    const prevSurface = this.isConnected ? this.getCurrentSurfaceMeta() : null;
    const surface = await driver.connect(selector);
    this.activeSurfaceKind = 'native';
    this.lastSnapshot = null;
    this.emitSessionStatus();
    const nextSurface = this.getCurrentSurfaceMeta();
    if (prevSurface && prevSurface.surfaceId !== nextSurface.surfaceId) {
      this.emitLiveEvent({
        type: 'surface:switch',
        fromSurface: prevSurface,
        toSurface: nextSurface,
        agent: this.getLiveAgentMeta('agent'),
        timestamp: Date.now(),
      });
    }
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

    for (const tgt of targets) {
      this.knownWebTargetIds.add(tgt.id);
    }
    await this.attachToTarget(chosen);
    this.emitSessionStatus();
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

    this.emitSessionStatus();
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
    const prevSurface = this.isConnected ? this.getCurrentSurfaceMeta() : null;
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
        for (const tgt of targets) {
      this.knownWebTargetIds.add(tgt.id);
    }
    await this.attachToTarget(chosen);
      }
    }

    this.lastSnapshot = null;
    this.emitSessionStatus();
    const nextSurface = this.getCurrentSurfaceMeta();
    if (prevSurface && prevSurface.surfaceId !== nextSurface.surfaceId) {
      this.emitLiveEvent({
        type: 'surface:switch',
        fromSurface: prevSurface,
        toSurface: nextSurface,
        agent: this.getLiveAgentMeta('agent'),
        timestamp: Date.now(),
      });
    }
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
    const prev = this.pendingMockSync ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const t = await this.ensureProbe();
        await t.evaluate(`window.__PUSHME__.setIpcMocks(${JSON.stringify(this.activeMocks)})`, false);
        if (t.setIpcMocks) {
          await t.setIpcMocks(this.activeMocks);
        }
      });
    this.pendingMockSync = run;
    try {
      await run;
    } finally {
      if (this.pendingMockSync === run) {
        this.pendingMockSync = null;
      }
    }
  }

  async mockIpc(rule: IpcMockRule): Promise<{ activeCount: number }> {
    if (this.activeSurfaceKind === 'native' || !this.capabilities.networkMock) {
      throw new Error(
        `IPC/network mocking is not supported on the active "${this.activeSurfaceKind}" surface (capabilities.networkMock=false). Switch to a web surface first.`
      );
    }
    // Replace existing non-once mock for same command + matchArgs, or prepend
    this.activeMocks.unshift({ ...rule });
    if (this.isConnected) {
      await this.syncMocksToTransport();
      if ((rule.command === '*' || rule.command === '**/*') && (rule.fault === 'offline' || rule.fault === 'slow_3g')) {
        await this.setNetworkProfile(rule.fault).catch(() => {});
      }
    }
    return { activeCount: this.activeMocks.length };
  }

  async clearIpcMocks(command?: string): Promise<{ activeCount: number }> {
    if (this.activeSurfaceKind === 'native' || !this.capabilities.networkMock) {
      throw new Error(
        `IPC/network mock clearing is not supported on the active "${this.activeSurfaceKind}" surface (capabilities.networkMock=false). Switch to a web surface first.`
      );
    }
    if (!command) {
      this.activeMocks = [];
      if (this.isConnected) {
        await this.setNetworkProfile('online').catch(() => {});
      }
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

  async setNetworkProfile(profile: NetworkConditionProfile): Promise<NetworkConditionConfig> {
    if (this.activeSurfaceKind === 'native' || !this.capabilities.networkMock) {
      throw new Error(
        `Network profile emulation is not supported on the active "${this.activeSurfaceKind}" surface.`
      );
    }
    const cfg = NETWORK_PROFILES[profile];
    const t = this.requireTransport();
    if (t.setNetworkCondition) {
      await t.setNetworkCondition(cfg);
    } else if (profile === 'offline' || profile === 'slow_3g') {
      await this.mockIpc({
        command: '*',
        transport: 'fetch',
        fault: profile,
      });
    } else if (profile === 'online') {
      this.activeMocks = this.activeMocks.filter(
        (m) => !(m.command === '*' && (m.fault === 'offline' || m.fault === 'slow_3g'))
      );
      await this.syncMocksToTransport();
    }
    return cfg;
  }

  async checkResilienceHealth(
    options: { loadingStuckThresholdMs?: number; consoleErrorStartIdx?: number } = {}
  ): Promise<ResilienceHealthReport> {
    const checkedAt = Date.now();
    if (this.activeSurfaceKind === 'native' || !this.isConnected) {
      return {
        checkedAt,
        healthy: true,
        whiteScreen: false,
        uncaughtErrors: 0,
        stuckLoading: false,
        visibleTextLength: 0,
        interactiveCount: 0,
        pendingRequests: 0,
        issues: [],
      };
    }

    const thresholdMs = options.loadingStuckThresholdMs ?? 1200;
    let health = await this.evalProbe<{
      whiteScreen: boolean;
      visibleTextLength: number;
      interactiveCount: number;
      pendingRequests: number;
      loadingActive: boolean;
      loadingIndicators: number;
    }>('window.__PUSHME__.checkResilienceHealth()', false);

    let stuckLoading = false;
    if (health.loadingActive && thresholdMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(thresholdMs, 5000)));
      health = await this.evalProbe<typeof health>('window.__PUSHME__.checkResilienceHealth()', false);
      if (health.loadingActive) {
        stuckLoading = true;
      }
    }

    const logsSlice =
      options.consoleErrorStartIdx !== undefined
        ? this.consoleLogs.slice(options.consoleErrorStartIdx)
        : this.consoleLogs.slice(-30);
    const uncaughtErrors = logsSlice.filter(
      (l) => l.level === 'exception' || l.level === 'error'
    ).length;

    const issues: string[] = [];
    if (health.whiteScreen) {
      issues.push(
        `White screen detected (visibleTextLength=${health.visibleTextLength}, interactiveCount=${health.interactiveCount}).`
      );
    }
    if (stuckLoading) {
      issues.push(
        `Infinite/stuck loading detected after ${thresholdMs}ms (loadingIndicators=${health.loadingIndicators}, pendingRequests=${health.pendingRequests}).`
      );
    }
    if (uncaughtErrors > 0) {
      issues.push(`Uncaught/console error(s) observed (${uncaughtErrors}).`);
    }

    return {
      checkedAt,
      healthy: issues.length === 0,
      whiteScreen: health.whiteScreen,
      uncaughtErrors,
      stuckLoading,
      visibleTextLength: health.visibleTextLength,
      interactiveCount: health.interactiveCount,
      pendingRequests: health.pendingRequests,
      issues,
    };
  }

  async collectPerformanceMetrics(
    options: { collectGc?: boolean; includeWaterfall?: boolean } = {}
  ): Promise<PerformanceMetricsSnapshot> {
    return await collectPerformanceSnapshot(this, options);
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
    const includeTreeBbox = this.liveConfig.includeTreeBbox || this.liveListeners.size > 0;
    const raw = await this.activeDriver.snapshot({
      scope: options.scope,
      preferTopLayer: options.preferTopLayer,
      maxElements: options.maxElements,
      maxTextNodes: options.maxTextNodes,
      includeLayoutAudit: options.includeLayoutAudit ?? true,
      includeTreeBbox,
    });

    const diff = computeSnapshotDiff(this.lastSnapshot, raw);
    const diffText = formatSnapshotDiff(diff);
    const formatted = formatSemanticSnapshot(raw, {
      windowTitle: raw.title || this.activeTarget?.title,
      includeLayoutAudit: options.includeLayoutAudit ?? true,
      mode: options.mode ?? 'compact',
    });

    this.lastSnapshot = raw;
    if (this.liveListeners.size > 0) {
      const captureId = `${this.liveConfig.sessionId}-${++this.liveCaptureSeq}`;
      const surfaceMeta = this.getCurrentSurfaceMeta();
      const agentMeta = this.getLiveAgentMeta('agent');
      this.emitLiveEvent({
        type: 'snapshot:captured',
        captureId,
        snapshot: raw,
        formatted,
        diff,
        surface: surfaceMeta,
        agent: agentMeta,
        seq: ++this.liveSeq,
        timestamp: Date.now(),
      });
      this.scheduleLiveScreenshot(captureId, surfaceMeta, agentMeta);
    }
    return { raw, diff, formatted, diffText };
  }

  async queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    css?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }> {
    return await this.activeDriver.queryElements(query);
  }

  async probeCanvasHotspots(options: {
    canvasIndex?: number;
    gridCols?: number;
    gridRows?: number;
  } = {}): Promise<CanvasSemanticNode[]> {
    if (this.activeSurfaceKind !== 'web' || !this.isConnected) {
      return [];
    }
    const t = this.requireTransport();
    const canvasIndex = options.canvasIndex ?? 0;
    const snap = await this.captureSnapshot({ includeLayoutAudit: false });
    const regions = snap.raw.stats.canvasRegions ?? [];
    const region = regions[canvasIndex];
    if (!region || region.width < 20 || region.height < 20) {
      return [];
    }

    const cols = Math.max(2, Math.min(12, options.gridCols ?? 6));
    const rows = Math.max(2, Math.min(10, options.gridRows ?? 4));
    const interactiveCursors = new Set([
      'pointer',
      'grab',
      'grabbing',
      'move',
      'text',
      'crosshair',
      'col-resize',
      'row-resize',
    ]);

    const hits: Array<{ x: number; y: number; cursor: string; tooltipText: string }> = [];
    const cellW = Math.max(16, Math.round(region.width / cols));
    const cellH = Math.max(16, Math.round(region.height / rows));

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const px = Math.round(region.x + ((c + 0.5) / cols) * region.width);
        const py = Math.round(region.y + ((r + 0.5) / rows) * region.height);
        await t.dispatchMouseMove(px, py);
        await new Promise((res) => setTimeout(res, 12));
        const sample = await this.evalProbe<{ cursor: string; tooltipText: string }>(
          `window.__PUSHME__.sampleCanvasCursorAndTooltip(${canvasIndex})`,
          false
        ).catch(() => ({ cursor: 'default', tooltipText: '' }));
        if (interactiveCursors.has(sample.cursor) || Boolean(sample.tooltipText)) {
          hits.push({ x: px, y: py, cursor: sample.cursor, tooltipText: sample.tooltipText });
        }
      }
    }

    await t.dispatchMouseMove(0, 0).catch(() => {});

    // Cluster hits with identical tooltipText or contiguous coordinates
    const clustered: Array<{
      role: string;
      name: string;
      bbox: BoundingBox;
    }> = [];
    for (const h of hits) {
      const label = h.tooltipText || `hotspot(${h.cursor})`;
      const existing = clustered.find(
        (cl) =>
          cl.name === label &&
          Math.abs(cl.bbox.x + cl.bbox.width / 2 - h.x) <= cellW * 1.4 &&
          Math.abs(cl.bbox.y + cl.bbox.height / 2 - h.y) <= cellH * 1.4
      );
      if (existing) {
        const minX = Math.min(existing.bbox.x, h.x - Math.round(cellW / 2));
        const minY = Math.min(existing.bbox.y, h.y - Math.round(cellH / 2));
        const maxX = Math.max(existing.bbox.x + existing.bbox.width, h.x + Math.round(cellW / 2));
        const maxY = Math.max(existing.bbox.y + existing.bbox.height, h.y + Math.round(cellH / 2));
        existing.bbox = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      } else {
        clustered.push({
          role: h.tooltipText ? 'canvas-hotspot' : `canvas-${h.cursor}`,
          name: label,
          bbox: {
            x: Math.round(h.x - cellW / 2),
            y: Math.round(h.y - cellH / 2),
            width: cellW,
            height: cellH,
          },
        });
      }
    }

    if (clustered.length > 0) {
      await this.evalProbe(
        `window.__PUSHME__.registerProbedCanvasHotspots(${canvasIndex}, ${JSON.stringify(clustered)})`,
        false
      );
    }
    const refreshed = await this.captureSnapshot({ includeLayoutAudit: false });
    return refreshed.raw.canvasNodes ?? [];
  }

  async getEditorContent(target?: { ref?: string; locator?: SemanticLocator }): Promise<{
    ok: boolean;
    kind?: string;
    content?: string;
    error?: string;
  }> {
    if (this.activeSurfaceKind === 'native') {
      throw new Error(
        'Code editor inspection is not supported on the active "native" surface. Switch to a web surface first.'
      );
    }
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
    const info = await this.activeDriver.inspectElement({
      ref: options.ref,
      locator: this.enrichLocatorWithI18n(options.locator),
      compareWith: options.compareWith
        ? {
            ref: options.compareWith.ref,
            locator: this.enrichLocatorWithI18n(options.compareWith.locator),
          }
        : undefined,
      checkHover: options.checkHover,
      checkFocus: options.checkFocus,
    });
    if (info.found && info.bbox && this.liveListeners.size > 0) {
      this.emitLiveCursor({
        role: 'inspector',
        ref: info.ref,
        bbox: info.bbox,
        label: `inspect ${info.ref ?? info.name ?? info.role ?? 'element'}`,
        detail: info.contrast ? `contrast ${info.contrast.ratio}:1` : undefined,
        status: 'ok',
      });
    }
    return info;
  }

  async auditUx(
    options: {
      scope?: string;
      preferTopLayer?: boolean;
      includeA11yDeep?: boolean;
      maxTabSteps?: number;
    } = {}
  ): Promise<UxAuditReport> {
    const report = await this.activeDriver.auditUx(options);
    if (this.liveListeners.size > 0) {
      this.emitLiveEvent({
        type: 'audit:ux',
        report,
        surface: this.getCurrentSurfaceMeta(),
        agent: this.getLiveAgentMeta('auditor'),
        timestamp: Date.now(),
      });
      const firstIssue = report.issues.find((i) => i.bbox);
      if (firstIssue?.bbox) {
        this.emitLiveCursor({
          role: 'auditor',
          ref: firstIssue.ref,
          bbox: firstIssue.bbox,
          label: `UX audit: ${report.score}/100`,
          detail: `${report.issues.length} issue(s)`,
          status: report.issues.some((i) => i.severity === 'error') ? 'error' : 'ok',
        });
      }
    }
    return report;
  }

  async setViewport(config: ViewportConfig): Promise<{
    width: number;
    height: number;
    deviceScaleFactor: number;
    colorScheme?: string;
    reducedMotion?: string;
  }> {
    if (!this.capabilities.viewportEmulation) {
      throw new Error(
        `Viewport emulation is not supported on the active "${this.activeSurfaceKind}" surface (capabilities.viewportEmulation=false). Switch to a web surface first.`
      );
    }
    const t = this.requireTransport();
    if (config.reset) {
      if (t.clearViewport) await t.clearViewport();
      if (t.setEmulatedMedia) {
        await t.setEmulatedMedia({
          colorScheme: 'no-preference',
          reducedMotion: 'no-preference',
          forcedColors: 'none',
          prefersContrast: 'no-preference',
        });
      }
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
      if ((config.colorScheme || config.reducedMotion || config.forcedColors || config.prefersContrast) && t.setEmulatedMedia) {
        await t.setEmulatedMedia({
          colorScheme: config.colorScheme,
          reducedMotion: config.reducedMotion,
          forcedColors: config.forcedColors,
          prefersContrast: config.prefersContrast,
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

  async captureScreenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    if (!this.capabilities.screenshot) {
      throw new Error(
        `Screenshot capture is not supported on the active "${this.activeSurfaceKind}" surface (capabilities.screenshot=false). Switch to a web surface first.`
      );
    }
    return await this.activeDriver.screenshot(options);
  }

  async act(req: ActionRequest): Promise<ActionExecutionResult> {
    if (this.pendingMockSync) {
      await this.pendingMockSync.catch(() => {});
    }
    const prevSnapshot =
      this.lastSnapshot ?? (await this.captureSnapshot({ includeLayoutAudit: false })).raw;
    const beforeConsoleLen = this.consoleLogs.length;
    const enrichedLocator = this.enrichLocatorWithI18n(req.locator);
    this.lastActionMeta = null;

    if (this.activeSurfaceKind === 'native') {
      const matched = resolveNativeElement(prevSnapshot, { ref: req.ref, locator: enrichedLocator });
      const center = matched
        ? {
            x: Math.round(matched.bbox.x + matched.bbox.width / 2),
            y: Math.round(matched.bbox.y + matched.bbox.height / 2),
          }
        : undefined;
      this.lastActionMeta = {
        ref: matched?.ref ?? req.ref,
        bbox: matched?.bbox,
        center,
        beforeValue: matched?.value,
      };
      if (this.liveListeners.size > 0) {
        this.emitLiveEvent({
          type: 'action:start',
          action: req.action,
          ref: matched?.ref ?? req.ref,
          target: matched ? `${matched.role}${matched.name ? ` "${matched.name}"` : ''}` : undefined,
          locator: enrichedLocator ?? matched?.locator,
          bbox: matched?.bbox,
          center,
          value: req.value,
          text: req.text,
          beforeValue: matched?.value,
          key: req.key,
          agent: this.getLiveAgentMeta('actuator'),
          surface: this.getCurrentSurfaceMeta(),
          timestamp: Date.now(),
        });
      }
    }

    const res = await this.activeDriver.act(req, enrichedLocator);
    const newErrors =
      this.activeSurfaceKind === 'native'
        ? []
        : this.consoleLogs
            .slice(beforeConsoleLen)
            .filter((l) => l.level === 'error' || l.level === 'exception');

    const diff = computeSnapshotDiff(prevSnapshot, res.snapshot);
    if (
      this.activeSurfaceKind === 'web' &&
      this.cdpPort &&
      (req.action === 'click' || req.action === 'dblclick' || req.action === 'click_point')
    ) {
      const latestTargets = await listCdpTargets(this.cdpPort, this.cdpHost).catch(() => [] as CdpTarget[]);
      const newSurfaces: NonNullable<SnapshotDiff['newSurfaces']> = [];
      for (const tgt of latestTargets) {
        if (tgt.type === 'page' && !this.knownWebTargetIds.has(tgt.id)) {
          this.knownWebTargetIds.add(tgt.id);
          newSurfaces.push({
            id: tgt.id,
            kind: 'web',
            title: tgt.title || tgt.url || 'New Page',
          });
        }
      }
      if (newSurfaces.length > 0) {
        diff.newSurfaces = newSurfaces;
        diff.hasChanges = true;
      }
    }
    const diffText = formatSnapshotDiff(diff, res.newIpc, newErrors);
    this.lastSnapshot = res.snapshot;

    let actionWarning = res.warning;
    if (res.ok && !diff.hasChanges && res.newIpc.length === 0) {
      const noOpSig = `${prevSnapshot.route}|${prevSnapshot.title}|${req.action}|${
        req.ref ?? JSON.stringify(req.locator ?? '')
      }|${req.value ?? ''}|${req.key ?? ''}`;
      this.recentNoOpSignatures.push(noOpSig);
      if (this.recentNoOpSignatures.length > 10) {
        this.recentNoOpSignatures = this.recentNoOpSignatures.slice(-10);
      }
      const repeatCount = this.recentNoOpSignatures.filter((s) => s === noOpSig).length;
      if (repeatCount >= 2) {
        const noOpWarn = `Redundant no-op detected: "${req.action}" produced no UI or IPC changes ${repeatCount} times consecutively. Stop or adjust target.`;
        actionWarning = actionWarning ? `${actionWarning} | ${noOpWarn}` : noOpWarn;
      }
    } else if (diff.hasChanges || res.newIpc.length > 0) {
      this.recentNoOpSignatures = [];
    }

    if (this.liveListeners.size > 0) {
      const captureId = `${this.liveConfig.sessionId}-${++this.liveCaptureSeq}`;
      const actionMeta = this.lastActionMeta;
      const targetRef = actionMeta?.ref ?? req.ref;
      const postEl = targetRef ? res.snapshot.elements.find((e) => e.ref === targetRef) : undefined;
      const formatted = formatSemanticSnapshot(res.snapshot, {
        windowTitle: res.snapshot.title || this.activeTarget?.title,
        includeLayoutAudit: req.includeLayoutAudit ?? false,
        mode: 'compact',
      });
      const surfaceMeta = this.getCurrentSurfaceMeta();
      const agentMeta = this.getLiveAgentMeta('actuator');
      this.emitLiveEvent({
        type: 'action:end',
        captureId,
        action: req.action,
        ref: targetRef,
        target: res.target,
        ok: res.ok,
        warning: actionWarning,
        error: res.error,
        bbox: postEl?.bbox ?? actionMeta?.bbox,
        center:
          postEl?.bbox
            ? {
                x: Math.round(postEl.bbox.x + postEl.bbox.width / 2),
                y: Math.round(postEl.bbox.y + postEl.bbox.height / 2),
              }
            : actionMeta?.center,
        beforeValue: actionMeta?.beforeValue,
        afterValue: postEl?.value ?? req.value,
        diff,
        diffText,
        newIpc: res.newIpc,
        newErrors,
        snapshot: res.snapshot,
        formatted,
        agent: agentMeta,
        surface: surfaceMeta,
        timestamp: Date.now(),
      });
      this.scheduleLiveScreenshot(captureId, surfaceMeta, agentMeta);
    }
    this.lastActionMeta = null;

    if (res.ok && this.recordingEnabled) {
      const matched =
        this.activeSurfaceKind === 'native'
          ? resolveNativeElement(prevSnapshot, { ref: req.ref, locator: enrichedLocator })
          : null;
      this.recordedSteps.push({
        index: this.recordedSteps.length + 1,
        timestamp: Date.now(),
        routeBefore: prevSnapshot.route,
        routeAfter: res.snapshot.route,
        action: req.action,
        targetDescription: res.target,
        locator: res.locator ?? matched?.locator ?? req.locator,
        targetLocator: req.targetLocator,
        offsetX: req.offsetX,
        offsetY: req.offsetY,
        ...(req.url !== undefined ? { url: req.url } : {}),
        ...(req.files !== undefined ? { files: req.files } : {}),
        ...(req.x !== undefined ? { x: req.x } : {}),
        ...(req.y !== undefined ? { y: req.y } : {}),
        ...(req.toX !== undefined ? { toX: req.toX } : {}),
        ...(req.toY !== undefined ? { toY: req.toY } : {}),
        ...(req.button !== undefined ? { button: req.button } : {}),
        ...(req.clickCount !== undefined ? { clickCount: req.clickCount } : {}),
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
      ok: res.ok,
      action: req.action,
      target: res.target,
      warning: actionWarning,
      error: res.error,
      diff,
      diffText,
      newIpc: res.newIpc,
      newErrors,
      snapshot: res.snapshot,
    };
  }

  private async executeWebAction(
    req: ActionRequest,
    resolvedLocator?: SemanticLocator
  ): Promise<DriverActionResult> {
    const t = await this.ensureProbe();

    const enrichedLocator = resolvedLocator ?? this.enrichLocatorWithI18n(req.locator);
    const enrichedTargetLocator = this.enrichLocatorWithI18n(req.targetLocator);

    let warning: string | undefined;
    let resolvedInfo: PreparedTargetInfo | null = null;

    const needsTarget =
      req.action !== 'press_key' &&
      req.action !== 'scroll_until_visible' &&
      req.action !== 'editor_set' &&
      req.action !== 'navigate' &&
      req.action !== 'go_back' &&
      req.action !== 'go_forward' &&
      req.action !== 'reload' &&
      req.action !== 'click_point' &&
      req.action !== 'drag_point' &&
      req.action !== 'upload_file' &&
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
    let beforeIpcId = prep.lastIpcId;
    resolvedInfo = prep.target;
    let customTargetDesc: string | undefined;
    let activeTransport = t;

    if (needsTarget) {
      if (!resolvedInfo || !resolvedInfo.found || !resolvedInfo.center) {
        const snap = await this.webDriver.snapshot({ includeLayoutAudit: false });
        return {
          ok: false,
          error: `Target element not found (${req.ref ?? JSON.stringify(req.locator)}).`,
          newIpc: [],
          snapshot: snap,
        };
      }

      if (resolvedInfo.disabled && req.action !== 'hover' && req.action !== 'scroll') {
        const snap = await this.webDriver.snapshot({ includeLayoutAudit: false });
        return {
          ok: false,
          target: `${resolvedInfo.role} "${resolvedInfo.name ?? ''}"`,
          error: `Target element is disabled (${resolvedInfo.ref ?? resolvedInfo.name}).`,
          newIpc: [],
          snapshot: snap,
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
    const resolvedRef = resolvedInfo?.ref ?? req.ref;
    const prevEl = resolvedRef
      ? this.lastSnapshot?.elements.find((e) => e.ref === resolvedRef)
      : undefined;
    const prevCanvasEl =
      !prevEl && resolvedRef
        ? this.lastSnapshot?.canvasNodes?.find((c) => c.ref === resolvedRef)
        : undefined;
    const targetDescPreview = resolvedInfo
      ? `${resolvedInfo.role ?? resolvedInfo.tag ?? 'element'}${resolvedInfo.name ? ` "${resolvedInfo.name}"` : ''}`
      : undefined;
    this.lastActionMeta = {
      ref: resolvedRef,
      bbox: resolvedInfo?.bbox ?? prevEl?.bbox ?? prevCanvasEl?.bbox,
      center: resolvedInfo?.center,
      beforeValue: prevEl?.value ?? prevCanvasEl?.value,
    };

    if (this.liveListeners.size > 0 && req.action !== 'drag_and_drop') {
      this.emitLiveEvent({
        type: 'action:start',
        action: req.action,
        ref: resolvedRef,
        target: targetDescPreview,
        locator: resolvedInfo?.locator ?? enrichedLocator,
        bbox: resolvedInfo?.bbox ?? prevEl?.bbox ?? prevCanvasEl?.bbox,
        center: resolvedInfo?.center,
        value: req.value,
        text: req.text,
        beforeValue: prevEl?.value ?? prevCanvasEl?.value,
        key: req.key,
        agent: this.getLiveAgentMeta('actuator'),
        surface: this.getCurrentSurfaceMeta(),
        timestamp: Date.now(),
      });
    }

    switch (req.action) {
      case 'click':
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        if (resolvedInfo?.isCanvasFallback) {
          await this.evalProbe(
            `window.__PUSHME__.activateCanvasFallback(${JSON.stringify({ ref: resolvedRef, locator: enrichedLocator })})`,
            false
          ).catch(() => null);
        }
        if (resolvedInfo?.isCanvasNode && resolvedInfo.canvasSource === 'echarts' && resolvedRef) {
          await this.evalProbe(
            `window.__PUSHME__.dispatchCanvasSemanticAction(${JSON.stringify(resolvedRef)}, "click")`,
            false
          ).catch(() => null);
        }
        break;
      case 'dblclick':
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 2 });
        break;
      case 'right_click':
        await t.dispatchMouseClick(cx, cy, { button: 'right', clickCount: 1 });
        break;
      case 'hover':
        await t.dispatchMouseMove(cx, cy);
        if (resolvedInfo?.isCanvasNode && resolvedInfo.canvasSource === 'echarts' && resolvedRef) {
          await this.evalProbe(
            `window.__PUSHME__.dispatchCanvasSemanticAction(${JSON.stringify(resolvedRef)}, "hover")`,
            false
          ).catch(() => null);
        }
        break;
      case 'focus':
        await this.evalProbe(
          `window.__PUSHME__.focusElement(${JSON.stringify({ ref: req.ref, locator: enrichedLocator })})`,
          false
        );
        break;
      case 'clear': {
        if (resolvedInfo?.isCanvasNode) {
          await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
          await t.dispatchKey('a', ['Control']);
          await t.dispatchKey('Backspace');
          break;
        }
        const res = await this.evalProbe<{ ok: boolean; error?: string }>(
          `window.__PUSHME__.clearInput(${JSON.stringify({ ref: req.ref, locator: enrichedLocator })})`,
          false
        );
        if (!res.ok) throw new Error(res.error || 'Failed to clear input');
        break;
      }
      case 'fill': {
        await t.dispatchMouseClick(cx, cy, { button: 'left', clickCount: 1 });
        const clearRes = resolvedInfo?.isCanvasNode
          ? { ok: false }
          : await this.evalProbe<{ ok: boolean; error?: string }>(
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
            const snap = await this.webDriver.snapshot({ includeLayoutAudit: false });
            return {
              ok: false,
              error: `Drag target not found (${req.targetRef ?? JSON.stringify(req.targetLocator)}).`,
              newIpc: [],
              snapshot: snap,
            };
          }
          toX = destInfo.center.x;
          toY = destInfo.center.y;
        } else if (req.offsetX === undefined && req.offsetY === undefined) {
          throw new Error('drag_and_drop requires targetRef/targetLocator or offsetX/offsetY.');
        }
        if (this.liveListeners.size > 0) {
          this.emitLiveEvent({
            type: 'action:start',
            action: req.action,
            ref: resolvedRef,
            target: targetDescPreview,
            locator: resolvedInfo?.locator ?? enrichedLocator,
            bbox: resolvedInfo?.bbox ?? prevEl?.bbox,
            fromCenter: { x: cx, y: cy },
            center: { x: toX, y: toY },
            agent: this.getLiveAgentMeta('actuator'),
            surface: this.getCurrentSurfaceMeta(),
            timestamp: Date.now(),
          });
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
          const snap = await this.webDriver.snapshot({ includeLayoutAudit: false });
          return {
            ok: false,
            error: `Target did not become visible after scrolling (${searchText ?? JSON.stringify(searchLocator)}).`,
            newIpc: [],
            snapshot: snap,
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
      case 'navigate':
      case 'go_back':
      case 'go_forward':
      case 'reload': {
        if (req.action === 'navigate') {
          if (!req.url) throw new Error('Action "navigate" requires "url".');
          customTargetDesc = req.url;
          if (t.navigate) {
            await t.navigate(req.url);
          } else {
            await t.evaluate(`window.location.href = ${JSON.stringify(req.url)}`, false);
          }
        } else if (req.action === 'go_back') {
          customTargetDesc = 'history.back';
          if (t.goBack) await t.goBack();
          else await t.evaluate('window.history.back()', false);
        } else if (req.action === 'go_forward') {
          customTargetDesc = 'history.forward';
          if (t.goForward) await t.goForward();
          else await t.evaluate('window.history.forward()', false);
        } else {
          customTargetDesc = 'reload';
          if (t.reload) await t.reload();
          else await t.evaluate('window.location.reload()', false);
        }

        const navDeadline = Date.now() + 5000;
        await new Promise((r) => setTimeout(r, 80));
        while (Date.now() < navDeadline) {
          const ready = await t.evaluate<string>('document.readyState', false).catch(() => 'loading');
          if (ready === 'complete' || ready === 'interactive') break;
          await new Promise((r) => setTimeout(r, 60));
        }
        const probeStillAlive = await t
          .evaluate<boolean>('Boolean(window.__PUSHME__)', false)
          .catch(() => false);
        if (!probeStillAlive) {
          this.probeReady = false;
          activeTransport = await this.ensureProbe();
          beforeIpcId = 0;
        }
        break;
      }
      case 'upload_file': {
        if (!req.files || req.files.length === 0) {
          throw new Error('Action "upload_file" requires a non-empty "files" array.');
        }
        if (!t.setFileInputFiles || !t.evaluateObjectId) {
          throw new Error(`File upload via DOM.setFileInputFiles is not supported on transport "${t.kind}".`);
        }
        const absFiles = req.files.map((f) => path.resolve(f));
        const targetPayload =
          req.ref || enrichedLocator ? { ref: req.ref, locator: enrichedLocator } : null;
        const objectId = await t.evaluateObjectId(
          `window.__PUSHME__.resolveElementDomNode(${JSON.stringify(targetPayload)})`
        );
        if (!objectId) {
          const snap = await this.webDriver.snapshot({ includeLayoutAudit: false });
          return {
            ok: false,
            error: `File input element not found (${req.ref ?? JSON.stringify(req.locator ?? 'input[type="file"]')}).`,
            newIpc: [],
            snapshot: snap,
          };
        }
        await t.setFileInputFiles({ objectId }, absFiles);
        customTargetDesc = `upload(${absFiles.map((f) => path.basename(f)).join(', ')})`;
        break;
      }
      case 'click_point': {
        if (typeof req.x !== 'number' || typeof req.y !== 'number') {
          throw new Error('Action "click_point" requires numeric "x" and "y".');
        }
        await t.dispatchMouseClick(req.x, req.y, {
          button: req.button ?? 'left',
          clickCount: req.clickCount ?? 1,
        });
        customTargetDesc = `point(${req.x},${req.y})`;
        break;
      }
      case 'drag_point': {
        if (
          typeof req.x !== 'number' ||
          typeof req.y !== 'number' ||
          typeof req.toX !== 'number' ||
          typeof req.toY !== 'number'
        ) {
          throw new Error('Action "drag_point" requires numeric "x", "y", "toX", and "toY".');
        }
        await t.dispatchDragAndDrop(req.x, req.y, req.toX, req.toY, 8);
        customTargetDesc = `drag(${req.x},${req.y}->${req.toX},${req.toY})`;
        break;
      }
    }

    const settleMs = req.settleMs ?? 150;
    const quietMs = req.quietMs ?? 35;
    void activeTransport;
    const post = await this.evalProbe<{ snapshot: RawUiSnapshot; newIpc: IpcTraceEntry[] }>(
      `window.__PUSHME__.postActionCapture(${JSON.stringify({
        settleMs,
        quietMs,
        beforeIpcId,
        includeLayoutAudit: req.includeLayoutAudit ?? false,
        includeTreeBbox: this.liveConfig.includeTreeBbox || this.liveListeners.size > 0,
      })})`,
      true
    );

    const nextSnapshot = post.snapshot;
    const newIpc = post.newIpc;

    const targetDesc =
      customTargetDesc ??
      (resolvedInfo
        ? `${resolvedInfo.role ?? resolvedInfo.tag ?? 'element'}${resolvedInfo.name ? ` "${resolvedInfo.name}"` : ''}`
        : undefined);

    return {
      ok: true,
      target: targetDesc,
      locator: resolvedInfo?.locator,
      warning,
      newIpc,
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

  isRecording(): boolean {
    return this.recordingEnabled;
  }

  setRecording(enabled: boolean): void {
    this.recordingEnabled = enabled;
  }

  private async disconnectTransportOnly(): Promise<void> {
    this.probeReady = false;
    this.pendingLiveScreenshot = null;
    if (this.transport) {
      await this.transport.close().catch(() => {});
      this.transport = null;
    }
    this.activeTarget = null;
  }

  async close(terminateApp = true): Promise<void> {
    if (this.transport?.connected && this.transport.setNetworkCondition) {
      await this.transport.setNetworkCondition(NETWORK_PROFILES.online).catch(() => {});
    }
    await this.disconnectTransportOnly();
    if (this.nativeDriver) {
      await this.nativeDriver.close().catch(() => {});
      this.nativeDriver = null;
    }
    this.activeSurfaceKind = 'web';
    this.activeMocks = [];
    this.consoleLogs = [];
    this.lastSnapshot = null;
    this.cdpPort = null;
    this.activeIntent = null;
    this.recentNoOpSignatures = [];
    this.knownWebTargetIds.clear();

    if (terminateApp && this.launchedApp) {
      const app = this.launchedApp;
      this.launchedApp = null;
      await app.terminate();
    }
    this.emitSessionStatus();
  }
}
