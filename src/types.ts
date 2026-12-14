export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
  description?: string;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SemanticLocator {
  role?: string;
  name?: string;
  nameAliases?: string[];
  testId?: string;
  tag?: string;
  css?: string;
  index?: number;
}

export interface ElementStates {
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  hasPopup?: string;
  readonly?: boolean;
  required?: boolean;
  invalid?: boolean;
  focused?: boolean;
  current?: string;
  pressed?: boolean;
  inViewport: boolean;
  occludedBy?: string;
  truncated?: boolean;
}

export interface SemanticElement {
  ref: string;
  role: string;
  tag: string;
  name: string;
  value?: string;
  placeholder?: string;
  href?: string;
  testId?: string;
  states: ElementStates;
  bbox: BoundingBox;
  locator: SemanticLocator;
}

export type CanvasNodeSource =
  | 'fallback-dom'
  | 'flutter-semantics'
  | 'echarts'
  | 'chartjs'
  | 'konva'
  | 'fabric'
  | 'pixi'
  | 'three'
  | 'canvas2d-stream'
  | 'custom-adapter'
  | 'cursor-probe';

export interface CanvasSemanticNode {
  ref: string;
  role: string;
  name: string;
  source: CanvasNodeSource;
  canvasLabel?: string;
  bbox: BoundingBox;
  interactive?: boolean;
  value?: string;
  meta?: Record<string, unknown>;
}

export interface SemanticTreeNode {
  kind: 'landmark' | 'heading' | 'interactive' | 'text' | 'dialog' | 'alert' | 'group' | 'table' | 'row' | 'canvas-node';
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  level?: number;
  value?: string;
  placeholder?: string;
  testId?: string;
  flags?: string[];
  bbox?: BoundingBox;
  children?: SemanticTreeNode[];
}

export interface ScrollableArea {
  ref?: string;
  label: string;
  scrollTop: number;
  maxScrollTop: number;
  scrollLeft: number;
  maxScrollLeft: number;
}

export type LayoutIssueType =
  | 'occluded'
  | 'truncated'
  | 'broken_image'
  | 'offscreen_focused'
  | 'overlap'
  | 'horizontal_overflow'
  | 'clipped_overlay'
  | 'low_contrast'
  | 'small_target'
  | 'misaligned'
  | 'empty_media'
  | 'focus_trap'
  | 'missing_focus_indicator'
  | 'keyboard_unreachable'
  | 'reduced_motion_violation'
  | 'high_contrast_failure';

export interface LayoutIssue {
  type: LayoutIssueType;
  severity?: 'error' | 'warning' | 'info';
  ref?: string;
  target: string;
  detail: string;
  bbox?: BoundingBox;
  suggestion?: string;
}

export interface ContrastResult {
  foreground: string;
  background: string;
  ratio: number;
  isLargeText: boolean;
  aa: boolean;
  aaa: boolean;
}

export interface ElementRelationMetrics {
  targetRef?: string;
  targetName: string;
  dx: number;
  dy: number;
  gapX: number;
  gapY: number;
  alignedTop: boolean;
  alignedCenterY: boolean;
  alignedBottom: boolean;
  alignedLeft: boolean;
  alignedCenterX: boolean;
  alignedRight: boolean;
  overlaps: boolean;
  overlapAreaPx: number;
}

export interface ElementStyleInspection {
  found: boolean;
  ref?: string;
  tag?: string;
  role?: string;
  name?: string;
  bbox?: BoundingBox;
  boxModel?: {
    padding: string;
    margin: string;
    borderWidth: string;
    boxSizing: string;
  };
  layout?: {
    display: string;
    position: string;
    flexDirection?: string;
    justifyContent?: string;
    alignItems?: string;
    gap?: string;
    gridTemplateColumns?: string;
    overflowX: string;
    overflowY: string;
    zIndex: string;
    opacity: string;
    pointerEvents: string;
  };
  typography?: {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
    letterSpacing: string;
    textAlign: string;
    whiteSpace: string;
    textOverflow: string;
    isTruncated: boolean;
  };
  visual?: {
    color: string;
    backgroundColor: string;
    effectiveBackgroundColor: string;
    borderColor: string;
    borderRadius: string;
    boxShadow: string;
    backdropFilter: string;
    cursor: string;
    transition: string;
    transform: string;
  };
  contrast?: ContrastResult;
  hitTarget?: {
    width: number;
    height: number;
    meetsMin24: boolean;
    meetsMin32: boolean;
  };
  relation?: ElementRelationMetrics;
  hoverDiff?: Record<string, { before: string; after: string }>;
  focusDiff?: Record<string, { before: string; after: string }>;
  error?: string;
}

export interface UxA11yAuditSummary {
  tabOrderCount: number;
  tabOrderSample: string[];
  focusTrapDetected: boolean;
  focusTrapElements: string[];
  missingFocusIndicatorCount: number;
  keyboardUnreachableCount: number;
  reducedMotionViolations: number;
  highContrastViolations: number;
  wcag22AaPassed: boolean;
}

export interface UxAuditReport {
  auditedAt: number;
  viewport: { width: number; height: number; devicePixelRatio: number };
  detectedTheme: 'light' | 'dark' | 'unknown';
  score: number;
  issueCounts: Record<string, number>;
  issues: LayoutIssue[];
  typography: {
    fontFamilies: string[];
    fontSizes: Array<{ size: string; count: number }>;
    headingHierarchy: Array<{ level: number; text: string }>;
    headingIssues: string[];
  };
  summary: {
    totalInteractive: number;
    unlabeledInteractive: number;
    lowContrastCount: number;
    overlapCount: number;
    truncatedCount: number;
    smallTargetCount: number;
    misalignedCount: number;
    horizontalOverflow: boolean;
  };
  a11y?: UxA11yAuditSummary;
}

export interface ViewportConfig {
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  colorScheme?: 'light' | 'dark' | 'no-preference';
  reducedMotion?: 'reduce' | 'no-preference';
  forcedColors?: 'active' | 'none';
  prefersContrast?: 'more' | 'less' | 'no-preference';
  reset?: boolean;
}

export interface ScreenshotOptions {
  ref?: string;
  locator?: SemanticLocator;
  padding?: number;
  clip?: { x: number; y: number; width: number; height: number };
  format?: 'jpeg' | 'png' | 'webp';
  quality?: number;
  fullPage?: boolean;
  savePath?: string;
}

export interface ScreenshotResult {
  base64: string;
  mimeType: string;
  width?: number;
  height?: number;
  savedPath?: string;
}

export type TargetKind = 'auto' | 'tauri' | 'electron' | 'web' | 'cdp' | 'native';

export interface SurfaceCapabilities {
  cssInspect: boolean;
  wcagContrast: boolean;
  networkMock: boolean;
  viewportEmulation: boolean;
  screenshot: boolean;
  focusFreeActions: boolean;
}

export interface SurfaceInfo {
  id: string;
  kind: 'web' | 'native';
  title: string;
  url?: string;
  pid?: number;
  className?: string;
  handle?: string;
  bbox?: BoundingBox;
}

export type RuntimeTransportKind = 'tauri' | 'electron' | 'fetch' | 'xhr';

export type ProjectType = 'tauri' | 'electron' | 'web' | 'unknown';

export interface IpcTraceEntry {
  id: number;
  cmd: string;
  transport: RuntimeTransportKind;
  method?: string;
  url?: string;
  statusCode?: number;
  argsPreview?: string;
  status: 'ok' | 'error' | 'pending';
  mocked?: boolean;
  durationMs?: number;
  error?: string;
  timestamp: number;
}

export type ChaosFaultKind =
  | 'offline'
  | 'slow_3g'
  | 'http_500'
  | 'timeout'
  | 'empty_list'
  | 'large_list'
  | 'malformed_json';

export type NetworkConditionProfile = 'online' | 'offline' | 'slow_3g' | 'fast_3g';

export interface NetworkConditionConfig {
  offline: boolean;
  latencyMs: number;
  downloadThroughput: number;
  uploadThroughput: number;
}

export interface ResilienceHealthReport {
  checkedAt: number;
  healthy: boolean;
  whiteScreen: boolean;
  uncaughtErrors: number;
  stuckLoading: boolean;
  visibleTextLength: number;
  interactiveCount: number;
  pendingRequests: number;
  issues: string[];
}

export interface IpcMockRule {
  command: string;
  transport?: 'auto' | 'tauri' | 'electron' | 'fetch';
  method?: string;
  statusCode?: number;
  headers?: Record<string, string>;
  response?: unknown;
  error?: string;
  delayMs?: number;
  once?: boolean;
  matchArgs?: Record<string, unknown>;
  fault?: ChaosFaultKind;
  listSize?: number;
  timeoutMs?: number;
  failureRate?: number;
}

export interface SessionSeedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface SessionSeedOriginStorage {
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage?: Record<string, string>;
}

export interface SessionSeedBundle {
  version: 1;
  name?: string;
  savedAt: string;
  url?: string;
  route?: string;
  cookies: SessionSeedCookie[];
  origins: SessionSeedOriginStorage[];
  sandboxSnapshotDir?: string;
}

export interface SandboxConfig {
  /** Create a clean isolated temp root and override HOME / APPDATA / LOCALAPPDATA (and USERPROFILE unless preserveUserProfile is true) */
  isolateUserDirs?: boolean;
  /** Keep host USERPROFILE unchanged (required on Windows EdgeWebView2 158+ so --remote-debugging-port is not suppressed) */
  preserveUserProfile?: boolean;
  /** Additional env vars whose values resolve relative to the sandbox root */
  sandboxEnvDirs?: Record<string, string>;
  /** Copy fixture files/dirs into sandbox root before launch: { srcPath: relativeDestInSandbox } */
  seedPaths?: Record<string, string>;
  /** Restore a previously captured sandbox directory snapshot before launch */
  seedSnapshotDir?: string;
  /** Backup existing host paths before test and restore them automatically on close */
  backupPaths?: string[];
}

export interface ConsoleLogEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'exception';
  text: string;
  source?: string;
  timestamp: number;
}

export interface RawUiSnapshot {
  capturedAt: number;
  title: string;
  url: string;
  route: string;
  viewport: { width: number; height: number };
  activeElementRef?: string;
  activeTopLayer?: { role: string; name?: string };
  tree: SemanticTreeNode[];
  elements: SemanticElement[];
  canvasNodes?: CanvasSemanticNode[];
  scrollables: ScrollableArea[];
  layoutIssues: LayoutIssue[];
  stats: {
    totalInteractive: number;
    visibleInteractive: number;
    totalNodes: number;
    omittedTextNodes?: number;
    canvasNodeCount?: number;
    flutterSemanticsActivated?: boolean;
    canvasRegions?: Array<{ x: number; y: number; width: number; height: number; tag: string; label?: string }>;
    coordinateFallbackHint?: string;
  };
}

export interface SnapshotDiff {
  routeChanged?: { from: string; to: string };
  titleChanged?: { from: string; to: string };
  addedElements: string[];
  removedElements: string[];
  changedElements: string[];
  newAlerts: string[];
  newDialogs: string[];
  closedDialogs: string[];
  newSurfaces?: Array<{ id: string; kind: 'web' | 'native'; title: string }>;
  hasChanges: boolean;
}

export type ActionType =
  | 'click'
  | 'dblclick'
  | 'right_click'
  | 'hover'
  | 'fill'
  | 'type'
  | 'clear'
  | 'press_key'
  | 'select_option'
  | 'check'
  | 'uncheck'
  | 'scroll'
  | 'focus'
  | 'drag_and_drop'
  | 'scroll_until_visible'
  | 'editor_set'
  | 'navigate'
  | 'go_back'
  | 'go_forward'
  | 'reload'
  | 'upload_file'
  | 'click_point'
  | 'drag_point';

export interface ActionRequest {
  action: ActionType;
  ref?: string;
  locator?: SemanticLocator;
  targetRef?: string;
  targetLocator?: SemanticLocator;
  offsetX?: number;
  offsetY?: number;
  url?: string;
  files?: string[];
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  value?: string;
  text?: string;
  key?: string;
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  maxScrolls?: number;
  settleMs?: number;
  quietMs?: number;
  includeLayoutAudit?: boolean;
}

export interface RecordedStep {
  index: number;
  timestamp: number;
  routeBefore: string;
  routeAfter: string;
  action: ActionType;
  targetDescription?: string;
  locator?: SemanticLocator;
  targetLocator?: SemanticLocator;
  offsetX?: number;
  offsetY?: number;
  url?: string;
  files?: string[];
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  value?: string;
  text?: string;
  key?: string;
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  maxScrolls?: number;
}

export type HealRiskLevel = 'safe' | 'high_risk';

export type HealPolicy = 'auto' | 'safe_only' | 'review_all';

export type HealRiskCategory =
  | 'i18n_alias'
  | 'copy_tweak'
  | 'scroll_reveal'
  | 'dom_structure'
  | 'role_change'
  | 'semantic_drift'
  | 'assertion_failure'
  | 'llm_retarget';

export interface HealReviewEntry {
  stepIndex: number;
  stepName: string;
  action: FlowStep['action'];
  layer: 'local-i18n' | 'local-fuzzy' | 'local-scroll' | 'llm';
  risk: HealRiskLevel;
  category: HealRiskCategory;
  confidence: number;
  applied: boolean;
  reason: string;
  riskRationale: string;
  originalLocator?: SemanticLocator;
  healedLocator?: SemanticLocator;
  unifiedDiff: string;
}

export interface FlowStep {
  name?: string;
  surface?: 'web' | 'native';
  titleIncludes?: string;
  urlIncludes?: string;
  handle?: string;
  pid?: number;
  className?: string;
  action:
    | ActionType
    | 'wait'
    | 'goal'
    | 'switch_surface'
    | 'mock_ipc'
    | 'clear_ipc_mocks'
    | 'save_seed'
    | 'load_seed'
    | 'fault_inject'
    | 'assert_resilience'
    | 'assert_a11y'
    | 'assert_text'
    | 'assert_no_text'
    | 'assert_route'
    | 'assert_element'
    | 'assert_ipc'
    | 'assert_no_errors'
    | 'assert_no_layout_issues'
    | 'set_viewport'
    | 'assert_style'
    | 'assert_contrast'
    | 'assert_ux';
  locator?: SemanticLocator;
  targetLocator?: SemanticLocator;
  offsetX?: number;
  offsetY?: number;
  url?: string;
  files?: string[];
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  value?: string;
  text?: string;
  goal?: string;
  key?: string;
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  maxScrolls?: number;
  expected?: string;
  command?: string;
  mock?: IpcMockRule;
  seedPath?: string;
  networkProfile?: NetworkConditionProfile;
  loadingStuckThresholdMs?: number;
  includeA11yDeep?: boolean;
  expectedState?: {
    disabled?: boolean;
    checked?: boolean;
    pressed?: boolean;
    selected?: boolean;
    expanded?: boolean;
    current?: string;
    value?: string;
  };
  timeoutMs?: number;
  settleMs?: number;
  viewport?: ViewportConfig;
  expectedStyle?: Record<string, string>;
  minContrast?: number;
  contrastLevel?: 'AA' | 'AAA';
  maxUxIssues?: number;
  failOnTypes?: LayoutIssueType[];
}

export interface FlowDefinition {
  name: string;
  description?: string;
  generatedAt?: string;
  startRoute?: string;
  seedPath?: string;
  variables?: Record<string, string>;
  steps: FlowStep[];
}

export interface ProjectCommandInfo {
  name: string;
  kind: 'tauri' | 'electron' | 'http';
  file: string;
  line: number;
  params?: string;
  returnType?: string;
  isAsync?: boolean;
}

export interface FrontendRouteInfo {
  path: string;
  file: string;
  component?: string;
}

export interface FrontendInvokeEdge {
  command: string;
  file: string;
  line: number;
}

export interface I18nEntry {
  key: string;
  translations: Record<string, string>;
}

export interface NavigationNode {
  id: string;
  label?: string;
  kind: 'route' | 'view' | 'modal';
  file: string;
  invokedCommands: string[];
  triggers: string[];
}

export interface AppMap {
  projectRoot: string;
  scannedAt: string;
  appName?: string;
  projectType: ProjectType;
  framework?: string;
  windows: Array<{
    label: string;
    title?: string;
    url?: string;
    width?: number;
    height?: number;
  }>;
  commands: ProjectCommandInfo[];
  routes: FrontendRouteInfo[];
  pagesAndComponents: Array<{
    file: string;
    testIds: string[];
    invokedCommands: string[];
  }>;
  invokeEdges: FrontendInvokeEdge[];
  testIds: Array<{ id: string; file: string }>;
  i18nLocales: string[];
  i18nEntries: I18nEntry[];
  /** Bidirectional lowercase phrase -> equivalent phrases across locales */
  i18nAliases: Record<string, string[]>;
  navigationGraph: NavigationNode[];
}

export interface OsWindowInfo {
  handle: string;
  pid: number;
  title: string;
  className: string;
  controlType: string;
  bbox: BoundingBox;
  isTopMost?: boolean;
}

export interface OsUiaElement {
  ref: string;
  controlType: string;
  name: string;
  automationId?: string;
  className?: string;
  value?: string;
  enabled: boolean;
  offscreen: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  hasPopup?: string;
  readonly?: boolean;
  focused?: boolean;
  patterns: string[];
  bbox: BoundingBox;
  depth: number;
}

export interface PerformanceMetricsSnapshot {
  capturedAt: number;
  lcpMs?: number;
  cls?: number;
  inpMs?: number;
  longTaskCount: number;
  maxLongTaskMs: number;
  totalBlockingTimeMs: number;
  jsHeapUsedMb?: number;
  domNodes?: number;
  jsEventListeners?: number;
  documents?: number;
  ipcLatencyP50Ms?: number;
  ipcLatencyP95Ms?: number;
  ipcWaterfall?: Array<{
    cmd: string;
    transport: RuntimeTransportKind;
    startOffsetMs: number;
    durationMs: number;
    status: string;
  }>;
}

export interface MemoryGrowthSummary {
  beforeHeapMb: number;
  afterHeapMb: number;
  heapGrowthMb: number;
  beforeDomNodes: number;
  afterDomNodes: number;
  domNodeGrowth: number;
  viewsNavigated: number;
}

export interface AuditViewReport {
  viewName: string;
  clicked: boolean;
  error?: string;
  durationMs: number;
  route: string;
  interactiveCount: number;
  unlabeledInteractive: Array<{ ref: string; role: string; tag: string; testId?: string; css?: string }>;
  layoutIssues: LayoutIssue[];
  ipcCalls: IpcTraceEntry[];
  ipcErrors: IpcTraceEntry[];
  slowIpcCalls: IpcTraceEntry[];
  duplicateIpcBursts: Array<{ cmd: string; count: number }>;
  consoleErrors: ConsoleLogEntry[];
  consoleWarnings: ConsoleLogEntry[];
  snapshotText: string;
  performance?: PerformanceMetricsSnapshot;
  a11ySummary?: UxA11yAuditSummary;
}

export interface AppAuditReport {
  target: string;
  auditedAt: string;
  durationMs: number;
  views: AuditViewReport[];
  startupIpcCalls: IpcTraceEntry[];
  startupDuplicateIpcBursts: Array<{ cmd: string; count: number }>;
  processStderr: string[];
  processStdoutWarnings: string[];
  performance?: PerformanceMetricsSnapshot;
  memoryGrowth?: MemoryGrowthSummary;
}

export interface AuditGateBudget {
  maxNewIpcErrors?: number;
  maxNewConsoleErrors?: number;
  maxNewLayoutIssues?: number;
  maxNewUnlabeled?: number;
  maxStartupIpcIncreasePct?: number;
  failOnNewDuplicateBursts?: boolean;
  maxLcpMs?: number;
  maxCls?: number;
  maxInpMs?: number;
  maxLongTasks?: number;
  maxHeapGrowthMb?: number;
  maxDomNodeGrowth?: number;
  maxIpcP95Ms?: number;
  maxNewA11yIssues?: number;
}

export interface AuditViewDelta {
  viewName: string;
  ipcBefore: number;
  ipcAfter: number;
  ipcErrorsBefore: number;
  ipcErrorsAfter: number;
  slowIpcBefore: number;
  slowIpcAfter: number;
  layoutIssuesBefore: number;
  layoutIssuesAfter: number;
  unlabeledBefore: number;
  unlabeledAfter: number;
  newDuplicateBursts: Array<{ cmd: string; count: number }>;
  resolvedDuplicateBursts: Array<{ cmd: string; count: number }>;
}

export interface AuditBaselineDiff {
  baselineAuditedAt: string;
  currentAuditedAt: string;
  startupIpcBefore: number;
  startupIpcAfter: number;
  startupIpcDeltaPct: number;
  startupNewBursts: Array<{ cmd: string; count: number }>;
  startupResolvedBursts: Array<{ cmd: string; count: number }>;
  viewDeltas: AuditViewDelta[];
  newProcessWarnings: string[];
  resolvedProcessWarnings: string[];
  perfDelta?: {
    lcpBefore?: number;
    lcpAfter?: number;
    clsBefore?: number;
    clsAfter?: number;
    inpBefore?: number;
    inpAfter?: number;
    longTasksBefore?: number;
    longTasksAfter?: number;
    heapGrowthMb?: number;
    domNodeGrowth?: number;
    ipcP95Before?: number;
    ipcP95After?: number;
    a11yBefore?: number;
    a11yAfter?: number;
  };
  gatePassed: boolean;
  violations: string[];
}

export interface ExplorationTransition {
  fromView: string;
  action: string;
  toView: string;
  newIpcCommands: string[];
  openedDialogs: string[];
  errors: string[];
}

export interface ExplorationDiscoveredView {
  name: string;
  pageKey?: string;
  path?: string;
  depth?: number;
  parentView?: string;
  route: string;
  interactiveCount: number;
  keyHeadings: string[];
  ipcCommands: string[];
  layoutIssueCount: number;
  errorCount?: number;
  uxScore?: number;
}

export type DrillCandidateKind =
  | 'nav'
  | 'sub_nav'
  | 'tab'
  | 'disclosure'
  | 'popup'
  | 'dialog'
  | 'detail_item'
  | 'control';

export interface DrillCandidate {
  ref: string;
  name: string;
  role: string;
  kind: DrillCandidateKind;
  locator: SemanticLocator;
  priority: number;
  intentScore: number;
  clusterKey?: string;
  clusterSize?: number;
  rationale: string;
}

export interface DrillDownDecision {
  pageTitle: string;
  pageKey: string;
  depth: number;
  shouldDrillDown: boolean;
  source: 'llm' | 'heuristic';
  rationale: string;
  selectedTargets: DrillCandidate[];
  skippedTargets: Array<{
    ref?: string;
    name: string;
    kind: DrillCandidateKind;
    reason: string;
    score?: number;
  }>;
}

export interface ExplorationUnvisitedCandidate {
  name: string;
  kind: DrillCandidateKind;
  parentView?: string;
  reason: string;
}

export interface ExplorationCoverageSummary {
  visitedViews: number;
  maxDepthReached: number;
  discoveredNavCount: number;
  visitedNavCount: number;
  unvisitedNavCount: number;
  totalErrors: number;
}

export interface ExplorationReport {
  projectRoot?: string;
  exploredAt: string;
  durationMs: number;
  discoveredViews: ExplorationDiscoveredView[];
  transitions: ExplorationTransition[];
  generatedSmokeYaml: string;
  unvisitedCandidates?: ExplorationUnvisitedCandidate[];
  skippedNoise?: string[];
  coverage?: ExplorationCoverageSummary;
  intentSummary?: string;
  stopReason?: string;
  prunedByIntent?: Array<{
    name: string;
    kind: DrillCandidateKind;
    parentView?: string;
    score: number;
    reason: string;
  }>;
  drillDecisions?: DrillDownDecision[];
  frontier?: DrillCandidate[];
}

export type TestIntentMode =
  | 'targeted_action'
  | 'feature_verify'
  | 'change_impact'
  | 'ux_audit'
  | 'full_smoke';

export type IntentVerificationNeed =
  | 'state_change'
  | 'ipc_ok'
  | 'no_console_errors'
  | 'layout_check'
  | 'ux_audit'
  | 'form_roundtrip';

export interface IntentDrillPolicy {
  depthMode: 'auto' | 'fixed';
  maxDepthBudget: number;
  maxViewsBudget: number;
  relevanceThreshold: number;
  includeDialogs: boolean;
  allowDestructive: boolean;
  auditUx: boolean;
  exploreNeeded: boolean;
}

export interface IntentProfile {
  rawIntent: string;
  mode: TestIntentMode;
  summary: string;
  targetKeywords: string[];
  expandedKeywords: string[];
  targetModules: string[];
  changedFiles: string[];
  excludePatterns: string[];
  requiredVerifications: IntentVerificationNeed[];
  stopConditions: string[];
  drillPolicy: IntentDrillPolicy;
  source: 'llm' | 'heuristic';
  createdAt: number;
}

export interface ElementRelevanceScore {
  ref: string;
  role: string;
  name: string;
  score: number;
  matchedKeywords: string[];
  decision: 'target' | 'explore' | 'skip';
  reason: string;
}

export interface IntentPlanResult {
  profile: IntentProfile;
  recommendedActions: string[];
  skipGuidance: string[];
  currentPageAssessment?: {
    pageTitle: string;
    route: string;
    matchedTargets: ElementRelevanceScore[];
    skippedElements: ElementRelevanceScore[];
    shouldExplore: boolean;
    rationale: string;
  };
}
