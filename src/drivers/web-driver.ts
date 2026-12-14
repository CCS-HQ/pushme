import fs from 'node:fs/promises';
import path from 'node:path';
import type { PageTransport } from '../cdp/transport.js';
import type {
  ActionRequest,
  BoundingBox,
  CdpTarget,
  ElementStyleInspection,
  LayoutIssue,
  RawUiSnapshot,
  ScreenshotOptions,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
  SurfaceCapabilities,
  SurfaceInfo,
  UxA11yAuditSummary,
  UxAuditReport,
} from '../types.js';
import type { DriverActionResult, SurfaceDriver, SurfaceSelector } from './types.js';

export const WEB_SURFACE_CAPABILITIES: SurfaceCapabilities = {
  cssInspect: true,
  wcagContrast: true,
  networkMock: true,
  viewportEmulation: true,
  screenshot: true,
  focusFreeActions: true,
};

export interface WebDriverBridge {
  getTransport(): PageTransport | null;
  getTarget(): CdpTarget | null;
  evalProbe<T>(expression: string, awaitPromise?: boolean): Promise<T>;
  enrichLocator(loc?: SemanticLocator): SemanticLocator | undefined;
  executeWebAction(req: ActionRequest, resolvedLocator?: SemanticLocator): Promise<DriverActionResult>;
  listWebWindows(): Promise<CdpTarget[]>;
  switchWebWindow(selector: SurfaceSelector): Promise<{ window: CdpTarget }>;
  closeWeb(): Promise<void>;
}

export class WebSurfaceDriver implements SurfaceDriver {
  readonly driverKind = 'web' as const;
  readonly capabilities = WEB_SURFACE_CAPABILITIES;

  constructor(private readonly bridge: WebDriverBridge) {}

  get connected(): boolean {
    return Boolean(this.bridge.getTransport()?.connected);
  }

  get activeSurface(): SurfaceInfo | null {
    const target = this.bridge.getTarget();
    if (!target) return null;
    return {
      id: target.id,
      kind: 'web',
      title: target.title,
      url: target.url,
    };
  }

  async snapshot(
    options: {
      scope?: string;
      preferTopLayer?: boolean;
      maxElements?: number;
      maxTextNodes?: number;
      includeLayoutAudit?: boolean;
      includeTreeBbox?: boolean;
      maxDepth?: number;
    } = {}
  ): Promise<RawUiSnapshot> {
    return await this.bridge.evalProbe<RawUiSnapshot>(
      `window.__PUSHME__.snapshot(${JSON.stringify({
        scope: options.scope,
        preferTopLayer: options.preferTopLayer,
        maxElements: options.maxElements,
        maxTextNodes: options.maxTextNodes,
        includeLayoutAudit: options.includeLayoutAudit ?? true,
        includeTreeBbox: options.includeTreeBbox ?? false,
      })})`,
      false
    );
  }

  async act(req: ActionRequest, resolvedLocator?: SemanticLocator): Promise<DriverActionResult> {
    return await this.bridge.executeWebAction(req, resolvedLocator);
  }

  async queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    css?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }> {
    return await this.bridge.evalProbe(
      `window.__PUSHME__.queryElements(${JSON.stringify(query)})`,
      false
    );
  }

  async inspectElement(options: {
    ref?: string;
    locator?: SemanticLocator;
    compareWith?: { ref?: string; locator?: SemanticLocator };
    checkHover?: boolean;
    checkFocus?: boolean;
  }): Promise<ElementStyleInspection> {
    const targetPayload = {
      ref: options.ref,
      locator: this.bridge.enrichLocator(options.locator),
    };
    const comparePayload = options.compareWith
      ? {
          ref: options.compareWith.ref,
          locator: this.bridge.enrichLocator(options.compareWith.locator),
        }
      : undefined;

    const info = await this.bridge.evalProbe<ElementStyleInspection>(
      `window.__PUSHME__.inspectElement(${JSON.stringify(targetPayload)}, ${JSON.stringify({
        compareWith: comparePayload,
      })})`,
      false
    );

    if (!info.found || !info.bbox) {
      return info;
    }

    const transport = this.bridge.getTransport();
    if (!transport || !transport.connected) {
      throw new Error('No active WebView2 CDP or PushMe Bridge session connected.');
    }

    const cx = Math.round(info.bbox.x + info.bbox.width / 2);
    const cy = Math.round(info.bbox.y + info.bbox.height / 2);

    if (options.checkHover) {
      const before = await this.bridge.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await transport.dispatchMouseMove(cx, cy);
      await new Promise((r) => setTimeout(r, 40));
      const after = await this.bridge.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await transport.dispatchMouseMove(0, 0).catch(() => {});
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
      const before = await this.bridge.evalProbe<Record<string, string> | null>(
        `window.__PUSHME__.captureVisualSnapshot(${JSON.stringify(targetPayload)})`,
        false
      );
      await this.bridge.evalProbe(
        `window.__PUSHME__.focusElement(${JSON.stringify(targetPayload)})`,
        false
      );
      await new Promise((r) => setTimeout(r, 30));
      const after = await this.bridge.evalProbe<Record<string, string> | null>(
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

  async auditUx(
    options: {
      scope?: string;
      preferTopLayer?: boolean;
      includeA11yDeep?: boolean;
      maxTabSteps?: number;
    } = {}
  ): Promise<UxAuditReport> {
    const report = await this.bridge.evalProbe<UxAuditReport>(
      `window.__PUSHME__.auditUx(${JSON.stringify({
        scope: options.scope,
        preferTopLayer: options.preferTopLayer,
      })})`,
      false
    );

    if (!options.includeA11yDeep) {
      return report;
    }

    const transport = this.bridge.getTransport();
    const maxTabSteps = Math.max(4, Math.min(50, options.maxTabSteps ?? 20));
    const deepIssues: LayoutIssue[] = [];
    const tabOrderSample: string[] = [];
    const visitedKeys = new Set<string>();
    const stepKeys: string[] = [];
    const focusTrapElements: string[] = [];
    let focusTrapDetected = false;
    let missingFocusIndicatorCount = 0;

    // 1. Keyboard reachability check (non-focusable interactive elements / tabindex=-1)
    const unreachableIssues = await this.bridge
      .evalProbe<LayoutIssue[]>('window.__PUSHME__.auditKeyboardReachability()', false)
      .catch(() => [] as LayoutIssue[]);
    deepIssues.push(...unreachableIssues);

    // 2. Real Tab traversal for focus-trap & focus-indicator check
    if (transport && transport.connected) {
      try {
        const snapBefore = await this.snapshot({ includeLayoutAudit: false }).catch(() => null);
        const inModal = Boolean(snapBefore?.activeTopLayer);
        await this.bridge.evalProbe('window.__PUSHME__.focusBodyStart()', false).catch(() => {});

        let consecutiveSame = 0;
        let lastKey = '';
        for (let step = 0; step < maxTabSteps; step++) {
          await transport.dispatchKey('Tab');
          await new Promise((r) => setTimeout(r, 15));
          const info = await this.bridge
            .evalProbe<{
              isBody: boolean;
              key: string;
              ref?: string;
              tag?: string;
              role?: string;
              name?: string;
              css?: string;
              bbox?: BoundingBox;
              hasFocusVisual?: boolean;
            }>('window.__PUSHME__.getActiveFocusInfo()', false)
            .catch(() => null);
          if (!info || info.isBody) {
            break;
          }

          stepKeys.push(info.key);
          if (!inModal) {
            if (info.key === lastKey) {
              consecutiveSame++;
              if (consecutiveSame >= 2) {
                focusTrapDetected = true;
                const desc = `${info.role ?? info.tag ?? 'element'}${info.name ? ` "${info.name}"` : ''}`;
                if (!focusTrapElements.includes(desc)) focusTrapElements.push(desc);
              }
            } else {
              consecutiveSame = 0;
            }
          }
          lastKey = info.key;

          if (!visitedKeys.has(info.key)) {
            visitedKeys.add(info.key);
            const label = `${info.role ?? info.tag ?? 'el'}${info.name ? ` "${info.name}"` : ''}${
              info.ref ? ` (${info.ref})` : ''
            }`;
            if (tabOrderSample.length < 25) tabOrderSample.push(label);

            if (!info.hasFocusVisual) {
              missingFocusIndicatorCount++;
              deepIssues.push({
                type: 'missing_focus_indicator',
                severity: 'warning',
                ref: info.ref,
                target: label,
                detail: 'Element receives keyboard focus without a visible outline or box-shadow indicator',
                bbox: info.bbox,
                suggestion: 'Add a visible :focus-visible outline or ring style meeting WCAG 2.2 AA.',
              });
            }
          } else if (step >= 3 && visitedKeys.size <= 2 && !inModal) {
            const visibleEnabledCount =
              snapBefore?.elements.filter((e) => !e.states.disabled && e.states.inViewport).length ?? 0;
            if (visibleEnabledCount > visitedKeys.size + 1) {
              focusTrapDetected = true;
              const desc = `${info.role ?? info.tag ?? 'element'}${info.name ? ` "${info.name}"` : ''}`;
              if (!focusTrapElements.includes(desc)) focusTrapElements.push(desc);
              break;
            }
          }
        }

        if (focusTrapDetected) {
          deepIssues.push({
            type: 'focus_trap',
            severity: 'error',
            target: focusTrapElements.join(', ') || 'document',
            detail: `Keyboard Tab focus trapped in non-modal region (${focusTrapElements.join(', ') || 'repeated cycle'})`,
            suggestion: 'Allow Tab / Shift+Tab / Escape to leave the widget cleanly.',
          });
        }
      } finally {
        await this.bridge.evalProbe('window.__PUSHME__.cleanupBodyStart()', false).catch(() => {});
      }
    }

    // 3. Emulated prefers-reduced-motion & forced-colors / high-contrast checks
    let reducedMotionViolations = 0;
    let highContrastViolations = 0;
    if (transport?.setEmulatedMedia) {
      try {
        await transport.setEmulatedMedia({ reducedMotion: 'reduce' });
        await new Promise((r) => setTimeout(r, 25));
        const motionIssues = await this.bridge
          .evalProbe<LayoutIssue[]>('window.__PUSHME__.auditReducedMotion()', false)
          .catch(() => [] as LayoutIssue[]);
        reducedMotionViolations = motionIssues.length;
        deepIssues.push(...motionIssues);
      } finally {
        await transport.setEmulatedMedia({ reducedMotion: 'no-preference' }).catch(() => {});
      }

      try {
        await transport.setEmulatedMedia({ forcedColors: 'active', prefersContrast: 'more' });
        await new Promise((r) => setTimeout(r, 25));
        const hcIssues = await this.bridge
          .evalProbe<LayoutIssue[]>('window.__PUSHME__.auditHighContrast()', false)
          .catch(() => [] as LayoutIssue[]);
        highContrastViolations = hcIssues.length;
        deepIssues.push(...hcIssues);
      } finally {
        await transport
          .setEmulatedMedia({ forcedColors: 'none', prefersContrast: 'no-preference' })
          .catch(() => {});
      }
    }

    for (const iss of deepIssues) {
      report.issues.push(iss);
      report.issueCounts[iss.type] = (report.issueCounts[iss.type] ?? 0) + 1;
    }

    if (deepIssues.length > 0) {
      const extraPenalty = Math.min(
        35,
        deepIssues.reduce((acc, iss) => acc + (iss.severity === 'error' ? 8 : 3), 0)
      );
      report.score = Math.max(0, report.score - extraPenalty);
    }

    const a11y: UxA11yAuditSummary = {
      tabOrderCount: visitedKeys.size,
      tabOrderSample,
      focusTrapDetected,
      focusTrapElements,
      missingFocusIndicatorCount,
      keyboardUnreachableCount: unreachableIssues.length,
      reducedMotionViolations,
      highContrastViolations,
      wcag22AaPassed:
        !focusTrapDetected &&
        missingFocusIndicatorCount === 0 &&
        unreachableIssues.length === 0 &&
        reducedMotionViolations === 0 &&
        highContrastViolations === 0 &&
        report.summary.lowContrastCount === 0,
    };
    report.a11y = a11y;
    return report;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const transport = this.bridge.getTransport();
    if (!transport || !transport.connected) {
      throw new Error('No active WebView2 CDP or PushMe Bridge session connected.');
    }
    if (!transport.captureScreenshot) {
      throw new Error(`Screenshot capture is not supported on transport "${transport.kind}".`);
    }

    const format = options.format ?? 'jpeg';
    const quality = format === 'png' ? undefined : (options.quality ?? 80);
    let clip = options.clip;

    if (!clip && (options.ref || options.locator)) {
      const info = await this.bridge.evalProbe<{
        found: boolean;
        bbox?: BoundingBox;
      }>(
        `window.__PUSHME__.prepareForInteraction(${JSON.stringify({
          ref: options.ref,
          locator: this.bridge.enrichLocator(options.locator),
        })})`,
        false
      );
      if (!info.found || !info.bbox) {
        throw new Error(
          `Screenshot target not found (${options.ref ?? JSON.stringify(options.locator)}).`
        );
      }
      const pad = options.padding ?? 8;
      const vp = await this.bridge.evalProbe<{ w: number; h: number }>(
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

    const base64 = await transport.captureScreenshot({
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

  async listSurfaces(): Promise<SurfaceInfo[]> {
    const wins = await this.bridge.listWebWindows();
    return wins.map((w) => ({
      id: w.id,
      kind: 'web' as const,
      title: w.title,
      url: w.url,
    }));
  }

  async switchSurface(selector: SurfaceSelector): Promise<SurfaceInfo> {
    const res = await this.bridge.switchWebWindow(selector);
    return {
      id: res.window.id,
      kind: 'web',
      title: res.window.title,
      url: res.window.url,
    };
  }

  async close(): Promise<void> {
    await this.bridge.closeWeb();
  }
}
