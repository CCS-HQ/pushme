import type {
  ActionType,
  BoundingBox,
  ConsoleLogEntry,
  IpcTraceEntry,
  RawUiSnapshot,
  SemanticLocator,
  SnapshotDiff,
  SurfaceCapabilities,
  UxAuditReport,
} from '../types.js';

export type LiveCursorRole = 'actuator' | 'healer' | 'explorer' | 'auditor' | 'inspector' | 'agent';

export interface LiveAgentMeta {
  agentId: string;
  label: string;
  color: string;
  role: LiveCursorRole;
  sessionId: string;
}

export interface LiveEphemeralScreenshot {
  base64: string;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface LiveSurfaceMeta {
  surfaceId: string;
  kind: 'web' | 'native';
  title: string;
  url?: string;
  originOffset?: { x: number; y: number };
}

export interface LiveCursorPoint {
  x: number;
  y: number;
  bbox?: BoundingBox;
  ref?: string;
  label?: string;
  action?: string;
  role: LiveCursorRole;
  agentId: string;
  agentLabel: string;
  color: string;
  status: 'moving' | 'acting' | 'ok' | 'error' | 'idle';
  detail?: string;
  fromPoint?: { x: number; y: number };
  textPreview?: {
    before?: string;
    after?: string;
    input?: string;
  };
  surfaceId?: string;
  surfaceKey?: string;
  contendedWith?: string[];
  timestamp: number;
}

export interface LiveSessionStatusPayload {
  type: 'session:status';
  connected: boolean;
  targetKind?: 'tauri' | 'electron' | 'web' | 'native';
  transportKind?: 'cdp' | 'bridge' | 'native-win' | 'native-macos';
  capabilities?: SurfaceCapabilities;
  surface: LiveSurfaceMeta | null;
  liveUrl?: string;
  agent: LiveAgentMeta;
  timestamp: number;
}

export interface LiveSurfaceSwitchPayload {
  type: 'surface:switch';
  fromSurface: LiveSurfaceMeta | null;
  toSurface: LiveSurfaceMeta;
  agent: LiveAgentMeta;
  timestamp: number;
}

export interface LiveSnapshotCapturedPayload {
  type: 'snapshot:captured';
  captureId?: string;
  snapshot: RawUiSnapshot;
  formatted: string;
  diff?: SnapshotDiff;
  surface: LiveSurfaceMeta;
  agent: LiveAgentMeta;
  seq: number;
  timestamp: number;
}

export interface LiveActionStartPayload {
  type: 'action:start';
  action: ActionType;
  ref?: string;
  target?: string;
  locator?: SemanticLocator;
  bbox?: BoundingBox;
  center?: { x: number; y: number };
  fromCenter?: { x: number; y: number };
  value?: string;
  text?: string;
  beforeValue?: string;
  key?: string;
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  timestamp: number;
}

export interface LiveActionEndPayload {
  type: 'action:end';
  captureId?: string;
  action: ActionType;
  ref?: string;
  target?: string;
  ok: boolean;
  warning?: string;
  error?: string;
  bbox?: BoundingBox;
  center?: { x: number; y: number };
  beforeValue?: string;
  afterValue?: string;
  diff: SnapshotDiff;
  diffText: string;
  newIpc: IpcTraceEntry[];
  newErrors: ConsoleLogEntry[];
  snapshot: RawUiSnapshot;
  formatted: string;
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  timestamp: number;
}

export interface LiveCursorActivityPayload {
  type: 'cursor:activity';
  role: LiveCursorRole;
  ref?: string;
  bbox?: BoundingBox;
  center?: { x: number; y: number };
  label?: string;
  detail?: string;
  status: 'moving' | 'acting' | 'ok' | 'error' | 'idle';
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  timestamp: number;
}

export interface LiveFlowStepPayload {
  type: 'flow:step';
  flowName: string;
  stepIndex: number;
  totalSteps: number;
  action: string;
  name: string;
  status: 'running' | 'ok' | 'failed' | 'healed';
  durationMs?: number;
  error?: string;
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  timestamp: number;
}

export interface LiveAuditUxPayload {
  type: 'audit:ux';
  report: UxAuditReport;
  surface: LiveSurfaceMeta;
  agent: LiveAgentMeta;
  timestamp: number;
}

export interface LiveDiagnosticsUpdatePayload {
  type: 'diagnostics:update';
  ipcTraces: IpcTraceEntry[];
  consoleLogs: ConsoleLogEntry[];
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  timestamp: number;
}

export interface LiveFrameScreenshotPayload {
  type: 'frame:screenshot';
  captureId: string;
  screenshot: LiveEphemeralScreenshot;
  surface: LiveSurfaceMeta;
  agent: LiveAgentMeta;
  timestamp: number;
}

export type LiveEvent =
  | LiveSessionStatusPayload
  | LiveSurfaceSwitchPayload
  | LiveSnapshotCapturedPayload
  | LiveActionStartPayload
  | LiveActionEndPayload
  | LiveCursorActivityPayload
  | LiveFlowStepPayload
  | LiveAuditUxPayload
  | LiveDiagnosticsUpdatePayload
  | LiveFrameScreenshotPayload;

export interface LiveTimelineFrame {
  seq: number;
  timestamp: number;
  kind:
    | 'snapshot'
    | 'action:start'
    | 'action:end'
    | 'cursor'
    | 'flow:step'
    | 'surface:switch'
    | 'audit:ux';
  summary: string;
  surfaceKey: string;
  agent: LiveAgentMeta;
  surface: LiveSurfaceMeta;
  snapshot?: RawUiSnapshot;
  formatted?: string;
  diff?: SnapshotDiff;
  diffText?: string;
  cursor?: LiveCursorPoint;
  newIpc?: IpcTraceEntry[];
  newErrors?: ConsoleLogEntry[];
  flowStep?: Omit<LiveFlowStepPayload, 'type' | 'agent' | 'surface' | 'timestamp'>;
  uxReport?: UxAuditReport;
  pageKey?: string;
  pageTitle?: string;
  ok?: boolean;
  error?: string;
  screenshotId?: string;
}

export interface LiveDiscoveredNavItem {
  name: string;
  kind: 'nav' | 'tab';
  parentTitle?: string;
  visited: boolean;
  pageKey?: string;
}

export interface LivePageCoverageEntry {
  pageKey: string;
  title: string;
  segments: string[];
  depth: number;
  route: string;
  surfaceKey: string;
  firstSeq: number;
  lastSeq: number;
  firstFrameIndex: number;
  lastFrameIndex: number;
  visitCount: number;
  actionCount: number;
  interactiveCount: number;
  ipcCount: number;
  errorCount: number;
  layoutIssueCount: number;
  uxScore?: number;
  lastAction?: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface LiveSurfaceState {
  surfaceKey: string;
  surface: LiveSurfaceMeta;
  snapshot?: RawUiSnapshot;
  formatted?: string;
  diff?: SnapshotDiff;
  diffText?: string;
  ipcTraces: IpcTraceEntry[];
  consoleLogs: ConsoleLogEntry[];
  uxReport?: UxAuditReport;
  uxReportPageKey?: string;
  screenshotId?: string;
  updatedAt: number;
}

export interface LiveHydratedState {
  mode: 'live' | 'replay';
  exportedAt?: string;
  serverUrl?: string;
  activeSurfaceKey?: string;
  agents: LiveAgentMeta[];
  cursors: Record<string, LiveCursorPoint>;
  surfaces: Record<string, LiveSurfaceState>;
  timeline: LiveTimelineFrame[];
  pages?: LivePageCoverageEntry[];
  unvisitedNavItems?: LiveDiscoveredNavItem[];
}

export interface LiveServerOptions {
  host?: string;
  port?: number;
  maxTimelineFrames?: number;
  maxScreenshots?: number;
  maxScreenshotBytes?: number;
  agentId?: string;
  agentLabel?: string;
}

export type LiveIngestMessage =
  | { type: 'register'; agent: LiveAgentMeta }
  | { type: 'event'; event: LiveEvent }
  | { type: 'unregister'; agentId: string };

export type LiveViewerServerMessage =
  | { type: 'init'; state: LiveHydratedState }
  | { type: 'frame'; frame: LiveTimelineFrame; statePatch: { surfaceState?: LiveSurfaceState; cursor?: LiveCursorPoint; activeSurfaceKey?: string; agent?: LiveAgentMeta; flowStep?: LiveFlowStepPayload; surfaceSwitch?: LiveSurfaceSwitchPayload; pages?: LivePageCoverageEntry[]; unvisitedNavItems?: LiveDiscoveredNavItem[] } }
  | { type: 'frame:screenshot'; seq: number; surfaceKey: string; screenshotId: string }
  | { type: 'event'; event: LiveEvent }
  | { type: 'agent:left'; agentId: string; timestamp: number };
