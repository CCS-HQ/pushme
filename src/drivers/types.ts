import type {
  ActionRequest,
  ElementStyleInspection,
  IpcTraceEntry,
  RawUiSnapshot,
  ScreenshotOptions,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
  SurfaceCapabilities,
  SurfaceInfo,
  UxAuditReport,
} from '../types.js';

export interface SurfaceSelector {
  id?: string;
  surface?: 'web' | 'native';
  targetId?: string;
  titleIncludes?: string;
  urlIncludes?: string;
  handle?: string;
  pid?: number;
  className?: string;
  timeoutMs?: number;
}

export interface DriverActionResult {
  ok: boolean;
  target?: string;
  locator?: SemanticLocator;
  warning?: string;
  error?: string;
  newIpc: IpcTraceEntry[];
  snapshot: RawUiSnapshot;
}

export interface SurfaceDriver {
  readonly driverKind: 'web' | 'native-win' | 'native-macos';
  readonly connected: boolean;
  readonly capabilities: SurfaceCapabilities;
  readonly activeSurface: SurfaceInfo | null;

  snapshot(options?: {
    scope?: string;
    preferTopLayer?: boolean;
    maxElements?: number;
    maxTextNodes?: number;
    includeLayoutAudit?: boolean;
    includeTreeBbox?: boolean;
    maxDepth?: number;
  }): Promise<RawUiSnapshot>;

  act(req: ActionRequest, resolvedLocator?: SemanticLocator): Promise<DriverActionResult>;

  queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    css?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }>;

  inspectElement(options: {
    ref?: string;
    locator?: SemanticLocator;
    compareWith?: { ref?: string; locator?: SemanticLocator };
    checkHover?: boolean;
    checkFocus?: boolean;
  }): Promise<ElementStyleInspection>;

  auditUx(options?: {
    scope?: string;
    preferTopLayer?: boolean;
    includeA11yDeep?: boolean;
    maxTabSteps?: number;
  }): Promise<UxAuditReport>;

  screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult>;

  listSurfaces(): Promise<SurfaceInfo[]>;

  switchSurface(selector: SurfaceSelector): Promise<SurfaceInfo>;

  close(): Promise<void>;
}
