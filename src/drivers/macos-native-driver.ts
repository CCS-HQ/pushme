import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionRequest,
  ElementStyleInspection,
  OsUiaElement,
  OsWindowInfo,
  RawUiSnapshot,
  ScreenshotResult,
  SemanticElement,
  SemanticLocator,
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
import { NATIVE_SURFACE_CAPABILITIES } from './windows-native-driver.js';

const READY_MARKER = '__PUSHME_AX_READY__';
const RES_PREFIX = '__PUSHME_AX_RES__';

export interface MacosWorkerSpawnSpec {
  command: string;
  args: string[];
}

interface PendingAxReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function resolveDefaultMacosHelperSpec(): MacosWorkerSpawnSpec {
  if (process.platform !== 'darwin') {
    throw new Error('macOS AXUIElement driver is only available on macOS.');
  }
  const envBin = process.env.PUSHME_MACOS_AX_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) {
    return { command: envBin, args: [] };
  }
  const pkgRoot = path.resolve(import.meta.dirname, '../../crates/pushme-macos-ax');
  const releaseBin = path.join(pkgRoot, '.build', 'release', 'pushme-macos-ax');
  if (fs.existsSync(releaseBin)) {
    return { command: releaseBin, args: [] };
  }
  const debugBin = path.join(pkgRoot, '.build', 'debug', 'pushme-macos-ax');
  if (fs.existsSync(debugBin)) {
    return { command: debugBin, args: [] };
  }
  return {
    command: 'swift',
    args: ['run', '--package-path', pkgRoot, 'pushme-macos-ax'],
  };
}

export class PersistentMacosAxWorker {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingAxReq>();
  private stdoutBuf = '';
  private stderrBuf = '';
  private ready = false;
  private isWarm = false;
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private exitHooked = false;
  private spawnSpec?: MacosWorkerSpawnSpec;

  constructor(spawnSpec?: MacosWorkerSpawnSpec) {
    this.spawnSpec = spawnSpec;
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(err);
    }
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  private ensureStarted(): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    const spec = this.spawnSpec ?? resolveDefaultMacosHelperSpec();
    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.unref();

    this.ready = false;
    this.stdoutBuf = '';
    this.stderrBuf = '';

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        this.handleLine(line);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuf = (this.stderrBuf + chunk).slice(-2000);
    });

    child.once('error', (err) => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.isWarm = false;
      }
      this.rejectAll(new Error(`Failed to spawn macOS AX helper: ${err.message}`));
    });

    child.once('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.isWarm = false;
      }
      this.rejectAll(
        new Error(`macOS AX helper exited (code=${code})${this.stderrBuf ? `: ${this.stderrBuf.trim()}` : ''}`)
      );
    });

    this.child = child;
    if (!this.exitHooked) {
      this.exitHooked = true;
      process.once('exit', () => this.dispose());
    }
    return child;
  }

  private handleLine(line: string): void {
    if (line === READY_MARKER) {
      this.ready = true;
      this.isWarm = true;
      for (const w of this.readyWaiters.splice(0)) w.resolve();
      return;
    }
    if (!line.startsWith(RES_PREFIX)) return;
    let msg: { id?: number; ok?: boolean; result?: unknown; error?: string };
    try {
      msg = JSON.parse(line.slice(RES_PREFIX.length));
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    this.isWarm = true;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    clearTimeout(req.timer);
    if (!msg.ok) {
      req.reject(new Error(`macOS AX command failed: ${msg.error ?? 'unknown error'}`));
    } else {
      req.resolve(msg.result);
    }
  }

  private async waitUntilReady(timeoutMs: number, op: string): Promise<void> {
    if (this.ready) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(waiter);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        this.dispose();
        reject(new Error(`macOS AX ${op} timed out waiting for worker startup after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.readyWaiters.push(waiter);
    });
  }

  async call<T>(
    op: 'check_trust' | 'list' | 'inspect' | 'act',
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    const effectiveTimeoutMs = timeoutMs ?? (this.isWarm ? 10_000 : 25_000);
    const deadline = Date.now() + effectiveTimeoutMs;
    const child = this.ensureStarted();
    if (!this.ready) {
      await this.waitUntilReady(Math.max(100, deadline - Date.now()), op);
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ id, op, args });
    const remainingMs = Math.max(100, deadline - Date.now());

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.dispose();
        reject(new Error(`macOS AX ${op} timed out after ${effectiveTimeoutMs}ms`));
      }, remainingMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      child.stdin?.write(payload + '\n', 'utf8', (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  dispose(): void {
    this.ready = false;
    this.isWarm = false;
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin?.end();
        child.kill();
      } catch {}
    }
    this.rejectAll(new Error('macOS AX worker disposed'));
  }
}

const defaultAxWorker = new PersistentMacosAxWorker();

export function disposeMacosAxWorker(): void {
  defaultAxWorker.dispose();
}

export async function checkMacosAccessibilityTrust(
  worker: PersistentMacosAxWorker = defaultAxWorker
): Promise<{ trusted: boolean; guidance?: string }> {
  const res = await worker.call<{ trusted: boolean }>('check_trust', {});
  return res.trusted
    ? { trusted: true }
    : {
        trusted: false,
        guidance:
          'Grant Accessibility access to your terminal/IDE/Node binary in System Settings -> Privacy & Security -> Accessibility.',
      };
}

export async function listMacosWindows(
  filter: { pid?: number; titleIncludes?: string } = {},
  worker: PersistentMacosAxWorker = defaultAxWorker
): Promise<OsWindowInfo[]> {
  const res = await worker.call<{ items?: OsWindowInfo[] }>('list', filter);
  return Array.isArray(res.items) ? res.items : [];
}

export async function inspectMacosWindow(
  options: {
    handle?: string;
    pid?: number;
    titleIncludes?: string;
    maxElements?: number;
    maxDepth?: number;
  },
  worker: PersistentMacosAxWorker = defaultAxWorker
): Promise<{ window: OsWindowInfo; elements: OsUiaElement[]; formatted: string }> {
  const res = await worker.call<{ window: OsWindowInfo; elements: OsUiaElement[] }>('inspect', options);
  const elements = Array.isArray(res.elements) ? res.elements : [];
  const lines: string[] = [
    `os_window: "${res.window.title}" (${res.window.className}, handle=${res.window.handle}, pid=${res.window.pid}, ${res.window.bbox.width}x${res.window.bbox.height})`,
    `controls (${elements.length}):`,
  ];
  for (const el of elements) {
    const pad = '  '.repeat(Math.min(el.depth + 1, 8));
    const meta: string[] = [el.ref];
    if (el.automationId) meta.push(`id=${el.automationId}`);
    if (el.value) meta.push(`value=${JSON.stringify(el.value)}`);
    if (!el.enabled) meta.push('disabled');
    if (el.patterns.length > 0) meta.push(`actions=${el.patterns.join('|')}`);
    lines.push(`${pad}${el.controlType} ${JSON.stringify(el.name)} [${meta.join(', ')}]`);
  }
  return { window: res.window, elements, formatted: lines.join('\n') };
}

export async function actMacosControl(
  options: {
    handle?: string;
    pid?: number;
    titleIncludes?: string;
    name?: string;
    automationId?: string;
    controlType?: string;
    index?: number;
    action: string;
    value?: string;
  },
  worker: PersistentMacosAxWorker = defaultAxWorker
): Promise<{ ok: boolean; matched?: string; detail: string }> {
  return await worker.call<{ ok: boolean; matched?: string; detail: string }>('act', options);
}

function windowToSurfaceInfo(w: OsWindowInfo): SurfaceInfo {
  return {
    id: w.handle,
    kind: 'native',
    title: w.title || w.className || 'macOS Window',
    pid: w.pid,
    className: w.className,
    handle: w.handle,
    bbox: w.bbox,
  };
}

export class MacosNativeDriver implements SurfaceDriver {
  readonly driverKind = 'native-macos' as const;
  readonly capabilities = NATIVE_SURFACE_CAPABILITIES;

  private worker: PersistentMacosAxWorker;
  private activeWindow: OsWindowInfo | null = null;
  private lastSnapshot: RawUiSnapshot | null = null;
  private lastRefMap = new Map<string, OsUiaElement>();
  private launchedChild: ChildProcess | null = null;

  constructor(worker: PersistentMacosAxWorker = defaultAxWorker) {
    this.worker = worker;
  }

  get connected(): boolean {
    return Boolean(this.activeWindow);
  }

  get activeSurface(): SurfaceInfo | null {
    return this.activeWindow ? windowToSurfaceInfo(this.activeWindow) : null;
  }

  async connect(selector: SurfaceSelector): Promise<SurfaceInfo> {
    const trust = await checkMacosAccessibilityTrust(this.worker);
    if (!trust.trusted) {
      throw new Error(trust.guidance!);
    }
    const wins = await listMacosWindows(
      { pid: selector.pid, titleIncludes: selector.titleIncludes },
      this.worker
    );
    const chosen = selector.handle
      ? wins.find((w) => w.handle === selector.handle)
      : wins[0];

    if (!chosen) {
      throw new Error('No matching visible macOS window found.');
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
    startupTimeoutMs?: number;
  }): Promise<{ pid: number; surface: SurfaceInfo; surfaces: SurfaceInfo[] }> {
    await this.close();
    if (!options.exePath && !options.command) {
      throw new Error('Native launch requires exePath or command.');
    }

    const trust = await checkMacosAccessibilityTrust(this.worker);
    if (!trust.trusted) {
      throw new Error(trust.guidance!);
    }

    const cwd = options.cwd ?? (options.exePath ? path.dirname(options.exePath) : process.cwd());
    const env = { ...process.env, ...(options.env ?? {}) };
    const child = options.exePath
      ? spawn(options.exePath, options.args ?? [], { cwd, env, stdio: 'ignore', detached: true })
      : spawn(options.command!, { cwd, env, shell: true, stdio: 'ignore', detached: true });
    this.launchedChild = child;

    const pid = child.pid ?? -1;
    const deadline = Date.now() + (options.startupTimeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      const wins = await listMacosWindows(
        { pid: options.exePath ? pid : undefined, titleIncludes: options.titleIncludes },
        this.worker
      ).catch(() => [] as OsWindowInfo[]);
      if (wins.length > 0) {
        this.activeWindow = wins[0];
        await this.snapshot({ includeLayoutAudit: true });
        return {
          pid,
          surface: windowToSurfaceInfo(wins[0]),
          surfaces: wins.map(windowToSurfaceInfo),
        };
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    await this.close();
    throw new Error(`Timed out waiting for macOS AX window (pid=${pid}).`);
  }

  async snapshot(
    options: {
      maxElements?: number;
      maxTextNodes?: number;
      includeLayoutAudit?: boolean;
      includeTreeBbox?: boolean;
      maxDepth?: number;
    } = {}
  ): Promise<RawUiSnapshot> {
    if (!this.activeWindow) {
      throw new Error('No active macOS native surface connected.');
    }
    const res = await inspectMacosWindow(
      {
        handle: this.activeWindow.handle,
        pid: this.activeWindow.pid,
        maxElements: options.maxElements ?? 180,
        maxDepth: options.maxDepth ?? 8,
      },
      this.worker
    );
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

  async act(req: ActionRequest, resolvedLocator?: SemanticLocator): Promise<DriverActionResult> {
    if (!this.activeWindow) {
      throw new Error('No active macOS native surface connected.');
    }
    const snap = this.lastSnapshot ?? (await this.snapshot({ includeLayoutAudit: false }));
    const loc = resolvedLocator ?? req.locator;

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

    if (targetEl.states.disabled) {
      return {
        ok: false,
        target: `${targetEl.role} "${targetEl.name}"`,
        error: `Target element is disabled (${targetEl.ref}).`,
        newIpc: [],
        snapshot: snap,
      };
    }

    const ctrl = this.lastRefMap.get(targetEl.ref);
    const lookup = {
      handle: this.activeWindow.handle,
      pid: this.activeWindow.pid,
      automationId: ctrl?.automationId || undefined,
      name: !ctrl?.automationId ? (ctrl?.name || targetEl.name || undefined) : undefined,
      controlType: ctrl?.controlType,
      index: loc?.index,
    };

    if (req.action === 'check' && targetEl.states.checked === true) {
      return { ok: true, target: `${targetEl.role} "${targetEl.name}"`, newIpc: [], snapshot: snap };
    }
    if (req.action === 'uncheck' && targetEl.states.checked === false) {
      return { ok: true, target: `${targetEl.role} "${targetEl.name}"`, newIpc: [], snapshot: snap };
    }

    let axAction = 'press';
    if (req.action === 'fill' || req.action === 'type' || req.action === 'editor_set') {
      axAction = 'set_value';
    } else if (req.action === 'clear') {
      axAction = 'clear';
    } else if (req.action === 'click' || req.action === 'check' || req.action === 'uncheck') {
      axAction = 'press';
    } else {
      throw new Error(`Action "${req.action}" is not supported on macOS AX driver.`);
    }

    await actMacosControl(
      {
        ...lookup,
        action: axAction,
        value: req.value,
      },
      this.worker
    );

    await new Promise((r) => setTimeout(r, req.settleMs ?? 80));
    const targetDesc = `${targetEl.role}${targetEl.name ? ` "${targetEl.name}"` : ''}`;
    try {
      const next = await this.snapshot({ includeLayoutAudit: req.includeLayoutAudit ?? false });
      return {
        ok: true,
        target: targetDesc,
        locator: targetEl.locator,
        newIpc: [],
        snapshot: next,
      };
    } catch {
      const prevWin = this.activeWindow;
      this.activeWindow = null;
      this.lastRefMap.clear();
      const closedSnap = buildNativeSnapshot(prevWin, [], false).snapshot;
      this.lastSnapshot = closedSnap;
      return {
        ok: true,
        target: targetDesc,
        locator: targetEl.locator,
        warning: 'Target native window closed after action.',
        newIpc: [],
        snapshot: closedSnap,
      };
    }
  }

  async queryElements(query: {
    text?: string;
    role?: string;
    testId?: string;
    limit?: number;
  }): Promise<{ total: number; matches: SemanticElement[]; error?: string }> {
    const snap = await this.snapshot({ includeLayoutAudit: false });
    const all = matchNativeElements(snap.elements, query);
    return {
      total: all.length,
      matches: all.slice(0, query.limit ?? 20),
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
      throw new Error('No active macOS native surface connected.');
    }
    return auditNativeSnapshot(this.activeWindow, snap);
  }

  async screenshot(): Promise<ScreenshotResult> {
    throw new Error(
      `Screenshot capture is not supported on native driver "${this.driverKind}" (capabilities.screenshot=false). Switch to a web surface first.`
    );
  }

  async listSurfaces(): Promise<SurfaceInfo[]> {
    const wins = await listMacosWindows({}, this.worker);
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
      await new Promise<void>((resolve) => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
        execFile('pkill', ['-P', String(pid)], () => resolve());
      });
    }
  }
}
