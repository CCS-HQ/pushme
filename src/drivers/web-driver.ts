import fs from 'node:fs/promises';
import path from 'node:path';
import type { PageTransport } from '../cdp/transport.js';
import type {
  ActionRequest,
  BoundingBox,
  CdpTarget,
  ElementStyleInspection,
  RawUiSnapshot,
  ScreenshotOptions,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
  SurfaceCapabilities,
  SurfaceInfo,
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

  async auditUx(options: { scope?: string; preferTopLayer?: boolean } = {}): Promise<UxAuditReport> {
    return await this.bridge.evalProbe<UxAuditReport>(
      `window.__PUSHME__.auditUx(${JSON.stringify({
        scope: options.scope,
        preferTopLayer: options.preferTopLayer,
      })})`,
      false
    );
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
