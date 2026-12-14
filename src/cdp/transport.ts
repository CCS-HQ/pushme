import type { ConsoleLogEntry, IpcMockRule, NetworkConditionConfig, SessionSeedCookie } from '../types.js';

export type ConsoleEventListener = (entry: ConsoleLogEntry) => void;

export interface PageTransport {
  readonly kind: 'cdp' | 'bridge';
  readonly connected: boolean;
  close(): Promise<void>;
  enableDomains(): Promise<void>;
  addInitScript(source: string): Promise<string>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
  dispatchMouseMove(x: number, y: number): Promise<void>;
  dispatchMouseClick(
    x: number,
    y: number,
    options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }
  ): Promise<void>;
  dispatchMouseWheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  dispatchDragAndDrop(fromX: number, fromY: number, toX: number, toY: number, steps?: number): Promise<void>;
  dispatchInsertText(text: string): Promise<void>;
  dispatchKey(key: string, modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): Promise<void>;
  onConsole?(listener: ConsoleEventListener): void;
  onNavigate?(listener: () => void): void;
  setIpcMocks?(mocks: IpcMockRule[]): Promise<void>;
  captureScreenshot?(options?: {
    format?: 'jpeg' | 'png' | 'webp';
    quality?: number;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
  }): Promise<string>;
  setViewport?(config: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>;
  clearViewport?(): Promise<void>;
  setEmulatedMedia?(options: {
    colorScheme?: 'light' | 'dark' | 'no-preference';
    reducedMotion?: 'reduce' | 'no-preference';
    forcedColors?: 'active' | 'none';
    prefersContrast?: 'more' | 'less' | 'no-preference';
  }): Promise<void>;
  getCookies?(): Promise<SessionSeedCookie[]>;
  setCookies?(cookies: SessionSeedCookie[]): Promise<void>;
  setNetworkCondition?(cond: NetworkConditionConfig): Promise<void>;
  getPerformanceMetrics?(options?: { collectGc?: boolean }): Promise<{
    jsHeapUsedMb?: number;
    domNodes?: number;
    jsEventListeners?: number;
    documents?: number;
  }>;
  navigate?(url: string): Promise<void>;
  goBack?(): Promise<void>;
  goForward?(): Promise<void>;
  reload?(ignoreCache?: boolean): Promise<void>;
  evaluateObjectId?(expression: string): Promise<string | null>;
  setFileInputFiles?(target: { objectId?: string; cssSelector?: string }, files: string[]): Promise<void>;
}
