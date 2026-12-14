import { spawn, execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import {
  actOsControl,
  inspectOsWindow,
  listOsWindows,
  type OsActAction,
} from '../os/windows-uia.js';
import type {
  ActionRequest,
  ElementStyleInspection,
  OsUiaElement,
  OsWindowInfo,
  RawUiSnapshot,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
  SurfaceCapabilities,
  SurfaceInfo,
  UxAuditReport,
} from '../types.js';
import {
  auditNativeSnapshot,
  buildNativeSnapshot,
  inspectNativeElement,
  matchNativeElements,
  resolveNativeElement,
} from './native-common.js';
import type { DriverActionResult, SurfaceDriver, SurfaceSelector } from './types.js';

export const NATIVE_SURFACE_CAPABILITIES: SurfaceCapabilities = {
  cssInspect: false,
  wcagContrast: false,
  networkMock: false,
  viewportEmulation: false,
  screenshot: false,
  focusFreeActions: true,
};

function windowToSurfaceInfo(w: OsWindowInfo): SurfaceInfo {
  return {
    id: w.handle,
    kind: 'native',
    title: w.title || w.className || 'Native Window',
    pid: w.pid,
    className: w.className,
    handle: w.handle,
    bbox: w.bbox,
  };
}

function killProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/pid', String(pid), '/t', '/f'], () => resolve());
    });
  }
  return new Promise((resolve) => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    resolve();
  });
}

export class WindowsNativeDriver implements SurfaceDriver {
  readonly driverKind = 'native-win' as const;
  readonly capabilities = NATIVE_SURFACE_CAPABILITIES;

  private activeWindow: OsWindowInfo | null = null;
  private lastSnapshot: RawUiSnapshot | null = null;
  private lastRefMap = new Map<string, OsUiaElement>();
  private launchedChild: ChildProcess | null = null;

  get connected(): boolean {
    return Boolean(this.activeWindow);
  }

  get activeSurface(): SurfaceInfo | null {
    return this.activeWindow ? windowToSurfaceInfo(this.activeWindow) : null;
  }

  async connect(selector: SurfaceSelector): Promise<SurfaceInfo> {
    const waitMs = selector.timeoutMs ?? 3000;
    const deadline = Date.now() + waitMs;
    let wins: OsWindowInfo[] = [];

    while (true) {
      wins = await listOsWindows({
        pid: selector.pid,
        titleIncludes: selector.titleIncludes,
        className: selector.className,
      });
      const hit = selector.handle
        ? wins.find((w) => w.handle.toLowerCase() === selector.handle!.toLowerCase())
        : wins[0];
      if (hit || Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const chosen = selector.handle
      ? wins.find((w) => w.handle.toLowerCase() === selector.handle!.toLowerCase())
      : wins[0];

    if (!chosen) {
      // Fallback: inspectOsWindow can also locate nested #32770 child dialogs directly
      if (selector.handle || selector.pid || selector.titleIncludes || selector.className) {
        const inspected = await inspectOsWindow({
          handle: selector.handle,
          pid: selector.pid,
          titleIncludes: selector.titleIncludes,
          maxElements: 120,
          maxDepth: 8,
        });
        this.activeWindow = inspected.window;
        const built = buildNativeSnapshot(inspected.window, inspected.elements, true);
        this.lastSnapshot = built.snapshot;
        this.lastRefMap = built.refToControl;
        return windowToSurfaceInfo(inspected.window);
      }
      throw new Error('No matching visible Windows UIA window found.');
    }

    this.activeWindow = chosen;
    await this.snapshot({ includeLayoutAudit: true });
    return windowToSurfaceInfo(chosen);
  }

  async launch(options: {
    exePath?: string;
    command?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    titleIncludes?: string;
    className?: string;
    startupTimeoutMs?: number;
  }): Promise<{ pid: number; surface: SurfaceInfo; surfaces: SurfaceInfo[] }> {
    await this.close();
    if (!options.exePath && !options.command) {
      throw new Error('Native launch requires exePath or command.');
    }

    const cwd = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());
    const env = { ...process.env, ...(options.env ?? {}) };
    const child = options.exePath
      ? spawn(options.exePath, options.args ?? [], { cwd, env, stdio: 'ignore', windowsHide: false })
      : spawn(options.command!, { cwd, env, shell: true, stdio: 'ignore', windowsHide: false });

    this.launchedChild = child;
    const pid = child.pid ?? -1;
    const deadline = Date.now() + (options.startupTimeoutMs ?? 20_000);

    while (Date.now() < deadline) {
      const wins = await listOsWindows({
        pid: options.exePath ? pid : undefined,
        titleIncludes: options.titleIncludes,
        className: options.className,
      }).catch(() => [] as OsWindowInfo[]);

      if (wins.length > 0) {
        this.activeWindow = wins[0];
        await this.snapshot({ includeLayoutAudit: true });
        return {
          pid,
          surface: windowToSurfaceInfo(wins[0]),
          surfaces: wins.map(windowToSurfaceInfo),
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    await this.close();
    throw new Error(`Timed out waiting for native Windows UIA window (pid=${pid}).`);
  }

  async snapshot(
    options: {
      scope?: string;
      maxElements?: number;
      maxTextNodes?: number;
      includeLayoutAudit?: boolean;
      includeTreeBbox?: boolean;
      maxDepth?: number;
    } = {}
  ): Promise<RawUiSnapshot> {
    if (!this.activeWindow) {
      throw new Error('No active Windows native surface connected.');
    }
    const rawScope = options.scope?.trim();
    const scopeAutomationId = rawScope?.startsWith('automationId:')
      ? rawScope.slice('automationId:'.length).trim()
      : rawScope && !rawScope.startsWith('name:')
      ? rawScope
      : undefined;
    const scopeName = rawScope?.startsWith('name:')
      ? rawScope.slice('name:'.length).trim()
      : undefined;

    const res = await inspectOsWindow({
      handle: this.activeWindow.handle,
      maxElements: options.maxElements ?? 180,
      maxDepth: options.maxDepth ?? 8,
      ...(scopeAutomationId ? { scopeAutomationId } : {}),
      ...(scopeName ? { scopeName } : {}),
      adaptiveDepth: options.maxDepth === undefined,
    });
    this.activeWindow = res.window;
    const built = buildNativeSnapshot(
      res.window,
      res.elements,
      options.includeLayoutAudit ?? true,
      options.includeTreeBbox ?? false
    );
    this.lastSnapshot = built.snapshot;
    this.lastRefMap = built.refToControl;
    return built.snapshot;
  }

  private async safePostActionResult(
    target: string,
    locator: SemanticLocator | undefined,
    includeLayoutAudit: boolean
  ): Promise<DriverActionResult> {
    try {
      const next = await this.snapshot({ includeLayoutAudit });
      return {
        ok: true,
        target,
        ...(locator ? { locator } : {}),
        newIpc: [],
        snapshot: next,
      };
    } catch {
      // Submitting/closing a modal (e.g. #32770 Open/OK/Cancel) destroys the window immediately
      const prevWin = this.activeWindow;
      this.activeWindow = null;
      this.lastRefMap.clear();
      const closedSnap = prevWin
        ? buildNativeSnapshot(prevWin, [], false).snapshot
        : this.lastSnapshot ?? {
            capturedAt: Date.now(),
            title: '',
            url: 'native://closed',
            route: '/native/closed',
            viewport: { width: 0, height: 0 },
            tree: [],
            elements: [],
            scrollables: [],
            layoutIssues: [],
            stats: { totalInteractive: 0, visibleInteractive: 0, totalNodes: 0 },
          };
      this.lastSnapshot = closedSnap;
      return {
        ok: true,
        target,
        ...(locator ? { locator } : {}),
        warning: 'Target native window closed after action.',
        newIpc: [],
        snapshot: closedSnap,
      };
    }
  }

  async act(req: ActionRequest, resolvedLocator?: SemanticLocator): Promise<DriverActionResult> {
    if (!this.activeWindow) {
      throw new Error('No active Windows native surface connected.');
    }
    const snap = this.lastSnapshot ?? (await this.snapshot({ includeLayoutAudit: false }));
    const loc = resolvedLocator ?? req.locator;

    if (req.action === 'click_point') {
      if (typeof req.x !== 'number' || typeof req.y !== 'number') {
        throw new Error('Action "click_point" requires numeric "x" and "y".');
      }
      await actOsControl({
        handle: this.activeWindow.handle,
        action: 'click_point',
        x: req.x,
        y: req.y,
        button: req.button ?? 'left',
        clickCount: req.clickCount ?? 1,
        coordSpace: 'window',
      });
      await new Promise((r) => setTimeout(r, req.settleMs ?? 25));
      return await this.safePostActionResult(
        `point(${req.x},${req.y})`,
        undefined,
        req.includeLayoutAudit ?? false
      );
    }

    if (req.action === 'drag_point') {
      if (
        typeof req.x !== 'number' ||
        typeof req.y !== 'number' ||
        typeof req.toX !== 'number' ||
        typeof req.toY !== 'number'
      ) {
        throw new Error('Action "drag_point" requires numeric "x", "y", "toX", and "toY".');
      }
      await actOsControl({
        handle: this.activeWindow.handle,
        action: 'drag_point',
        x: req.x,
        y: req.y,
        toX: req.toX,
        toY: req.toY,
        coordSpace: 'window',
      });
      await new Promise((r) => setTimeout(r, req.settleMs ?? 25));
      return await this.safePostActionResult(
        `drag(${req.x},${req.y}->${req.toX},${req.toY})`,
        undefined,
        req.includeLayoutAudit ?? false
      );
    }

    if (req.action === 'scroll_until_visible') {
      const maxScrolls = req.maxScrolls ?? 15;
      const dir = req.direction ?? 'down';
      const searchLocator = req.targetLocator ?? loc;
      const searchText = req.text ?? req.value;
      if (!searchLocator && !searchText) {
        throw new Error('scroll_until_visible requires targetLocator/locator or text.');
      }
      const containerEl = req.ref || loc ? resolveNativeElement(snap, { ref: req.ref, locator: loc }) : null;
      const containerCtrl = containerEl ? this.lastRefMap.get(containerEl.ref) : undefined;
      let curSnap = snap;
      for (let s = 0; s <= maxScrolls; s++) {
        const hit = searchLocator
          ? resolveNativeElement(curSnap, { locator: searchLocator })
          : curSnap.elements.find((e) =>
              e.name.toLowerCase().includes((searchText ?? '').toLowerCase())
            );
        if (hit && hit.states.inViewport) {
          return {
            ok: true,
            target: `${hit.role}${hit.name ? ` "${hit.name}"` : ''}`,
            locator: hit.locator,
            newIpc: [],
            snapshot: curSnap,
          };
        }
        await actOsControl({
          handle: this.activeWindow.handle,
          automationId: containerCtrl?.automationId || undefined,
          name: !containerCtrl?.automationId ? containerCtrl?.name || undefined : undefined,
          controlType: containerCtrl?.controlType,
          action: 'scroll',
          direction: dir,
        });
        await new Promise((r) => setTimeout(r, 40));
        curSnap = await this.snapshot({ includeLayoutAudit: false });
      }
      return {
        ok: false,
        error: `Target did not become visible after scrolling (${searchText ?? JSON.stringify(searchLocator)}).`,
        newIpc: [],
        snapshot: curSnap,
      };
    }

    if (req.action === 'press_key') {
      if (!req.key) throw new Error('Action "press_key" requires "key".');
      const targetEl = req.ref || loc ? resolveNativeElement(snap, { ref: req.ref, locator: loc }) : null;
      const ctrl = targetEl ? this.lastRefMap.get(targetEl.ref) : undefined;
      await actOsControl({
        handle: this.activeWindow.handle,
        automationId: ctrl?.automationId,
        name: !ctrl?.automationId ? ctrl?.name : undefined,
        controlType: ctrl?.controlType,
        action: 'post_key',
        value: req.key,
        modifiers: req.modifiers,
      });
      await new Promise((r) => setTimeout(r, req.settleMs ?? 25));
      return await this.safePostActionResult(
        req.key,
        targetEl?.locator ?? loc,
        req.includeLayoutAudit ?? false
      );
    }

    const targetEl = resolveNativeElement(snap, { ref: req.ref, locator: loc });
    if (!targetEl) {
      const fresh = await this.snapshot({ includeLayoutAudit: false });
      return {
        ok: false,
        error: `Target element not found (${req.ref ?? JSON.stringify(loc)}).`,
        newIpc: [],
        snapshot: fresh,
      };
    }

    if (targetEl.states.disabled && req.action !== 'hover' && req.action !== 'scroll') {
      return {
        ok: false,
        target: `${targetEl.role} "${targetEl.name}"`,
        error: `Target element is disabled (${targetEl.ref}).`,
        newIpc: [],
        snapshot: snap,
      };
    }

    const ctrl = this.lastRefMap.get(targetEl.ref);
    const osLookup = {
      handle: this.activeWindow.handle,
      automationId: ctrl?.automationId || undefined,
      name: !ctrl?.automationId ? (ctrl?.name || targetEl.name || undefined) : undefined,
      controlType: ctrl?.controlType,
      index: loc?.index,
    };

    if (req.action === 'drag_and_drop') {
      const fromX = Math.round(targetEl.bbox.x + targetEl.bbox.width / 2);
      const fromY = Math.round(targetEl.bbox.y + targetEl.bbox.height / 2);
      let toX = fromX + (req.offsetX ?? 0);
      let toY = fromY + (req.offsetY ?? 0);
      if (req.targetRef || req.targetLocator) {
        const destEl = resolveNativeElement(snap, { ref: req.targetRef, locator: req.targetLocator });
        if (!destEl) {
          return {
            ok: false,
            error: `Drag target not found (${req.targetRef ?? JSON.stringify(req.targetLocator)}).`,
            newIpc: [],
            snapshot: snap,
          };
        }
        toX = Math.round(destEl.bbox.x + destEl.bbox.width / 2);
        toY = Math.round(destEl.bbox.y + destEl.bbox.height / 2);
      } else if (req.offsetX === undefined && req.offsetY === undefined) {
        throw new Error('drag_and_drop requires targetRef/targetLocator or offsetX/offsetY.');
      }
      await actOsControl({
        handle: this.activeWindow.handle,
        action: 'drag_point',
        x: fromX,
        y: fromY,
        toX,
        toY,
        coordSpace: 'screen',
      });
      await new Promise((r) => setTimeout(r, req.settleMs ?? 25));
      return await this.safePostActionResult(
        `${targetEl.role}${targetEl.name ? ` "${targetEl.name}"` : ''}`,
        targetEl.locator,
        req.includeLayoutAudit ?? false
      );
    }

    let osAction: OsActAction;
    let value: string | undefined = req.value;
    switch (req.action) {
      case 'click':
      case 'dblclick':
        osAction = 'click';
        break;
      case 'right_click':
        osAction = 'right_click';
        break;
      case 'hover':
        osAction = 'hover';
        break;
      case 'fill':
      case 'type':
      case 'editor_set':
        osAction = 'set_value';
        value = req.value ?? '';
        break;
      case 'clear':
        osAction = 'clear';
        break;
      case 'check':
        osAction = 'check';
        break;
      case 'uncheck':
        osAction = 'uncheck';
        break;
      case 'select_option':
        osAction = 'select_option';
        value = req.value ?? '';
        break;
      case 'scroll':
        osAction = 'scroll';
        break;
      case 'focus':
        osAction = 'focus';
        break;
      default:
        throw new Error(`Action "${req.action}" is not supported on Windows native UIA driver.`);
    }

    let fallbackWarning: string | undefined;
    try {
      await actOsControl({
        ...osLookup,
        action: osAction,
        direction: req.direction,
        value,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        (req.action === 'click' || req.action === 'dblclick') &&
        msg.includes('does not support focus-free UIA click patterns') &&
        targetEl.bbox.width > 0 &&
        targetEl.bbox.height > 0
      ) {
        const cx = Math.round(targetEl.bbox.x + targetEl.bbox.width / 2);
        const cy = Math.round(targetEl.bbox.y + targetEl.bbox.height / 2);
        await actOsControl({
          handle: this.activeWindow.handle,
          action: 'click_point',
          x: cx,
          y: cy,
          button: 'left',
          clickCount: req.action === 'dblclick' ? 2 : 1,
          coordSpace: 'screen',
        });
        fallbackWarning = 'Used focus-free coordinate fallback click_point for custom native control.';
      } else {
        throw err;
      }
    }

    await new Promise((r) => setTimeout(r, req.settleMs ?? 25));
    const result = await this.safePostActionResult(
      `${targetEl.role}${targetEl.name ? ` "${targetEl.name}"` : ''}`,
      targetEl.locator,
      req.includeLayoutAudit ?? false
    );
    if (fallbackWarning) {
      result.warning = result.warning ? `${result.warning} | ${fallbackWarning}` : fallbackWarning;
    }
    return result;
  }

  async queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    css?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }> {
    const snap = await this.snapshot({ includeLayoutAudit: false });
    const all = matchNativeElements(snap.elements, {
      text: query.text,
      role: query.role,
      testId: query.testId,
    });
    const limit = query.limit ?? 20;
    return {
      total: all.length,
      matches: all.slice(0, limit),
    };
  }

  async inspectElement(options: {
    ref?: string;
    locator?: SemanticLocator;
    compareWith?: { ref?: string; locator?: SemanticLocator };
  }): Promise<ElementStyleInspection> {
    const snap = this.lastSnapshot ?? (await this.snapshot({ includeLayoutAudit: true }));
    return inspectNativeElement(snap, options);
  }

  async auditUx(): Promise<UxAuditReport> {
    const snap = await this.snapshot({ includeLayoutAudit: true });
    if (!this.activeWindow) {
      throw new Error('No active Windows native surface connected.');
    }
    return auditNativeSnapshot(this.activeWindow, snap);
  }

  async screenshot(): Promise<ScreenshotResult> {
    throw new Error(
      `Screenshot capture is not supported on native driver "${this.driverKind}" (capabilities.screenshot=false). Switch to a web surface first.`
    );
  }

  async listSurfaces(): Promise<SurfaceInfo[]> {
    const wins = await listOsWindows({});
    return wins.map(windowToSurfaceInfo);
  }

  async switchSurface(selector: SurfaceSelector): Promise<SurfaceInfo> {
    return await this.connect(selector);
  }

  async close(): Promise<void> {
    this.activeWindow = null;
    this.lastSnapshot = null;
    this.lastRefMap.clear();
    if (this.launchedChild?.pid) {
      const pid = this.launchedChild.pid;
      this.launchedChild = null;
      await killProcessTree(pid);
    }
  }
}
