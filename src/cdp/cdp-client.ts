import WebSocket from 'ws';
import type { IpcMockRule } from '../types.js';
import type { ConsoleEventListener, PageTransport } from './transport.js';

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type EventListener = (params: Record<string, unknown>) => void;

const KEY_DEFINITIONS: Record<
  string,
  { key: string; code: string; windowsVirtualKeyCode: number; text?: string }
> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  F1: { key: 'F1', code: 'F1', windowsVirtualKeyCode: 112 },
  F2: { key: 'F2', code: 'F2', windowsVirtualKeyCode: 113 },
  F5: { key: 'F5', code: 'F5', windowsVirtualKeyCode: 116 },
  F12: { key: 'F12', code: 'F12', windowsVirtualKeyCode: 123 },
};

function computeModifierBitmask(modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    if (mod === 'Alt') mask |= 1;
    else if (mod === 'Control') mask |= 2;
    else if (mod === 'Meta') mask |= 4;
    else if (mod === 'Shift') mask |= 8;
  }
  return mask;
}

function matchSubset(actual: unknown, expected: Record<string, unknown>): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const obj = actual as Record<string, unknown>;
  for (const [k, v] of Object.entries(expected)) {
    if (obj[k] !== v) return false;
  }
  return true;
}

export class CdpClient implements PageTransport {
  readonly kind = 'cdp' as const;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private listeners = new Map<string, Set<EventListener>>();
  private _connected = false;
  private _wsUrl: string;
  private ipcMocks: IpcMockRule[] = [];
  private fetchInterceptionEnabled = false;
  private fetchListenerAttached = false;

  constructor(wsUrl: string) {
    this._wsUrl = wsUrl;
  }

  get connected(): boolean {
    return this._connected;
  }

  get wsUrl(): string {
    return this._wsUrl;
  }

  async connect(timeoutMs = 10_000): Promise<void> {
    if (this._connected) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this._wsUrl, {
        perMessageDeflate: false,
      });

      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms (${this._wsUrl})`));
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this._connected = true;
        resolve();
      });

      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err.message}`));
      });

      ws.on('message', (data) => {
        this.handleMessage(data.toString('utf8'));
      });

      ws.on('close', () => {
        this._connected = false;
        this.fetchInterceptionEnabled = false;
        this.rejectAllPending(new Error('CDP WebSocket closed'));
        this.emit('__disconnected__', {});
      });
    });
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    this._connected = false;
    this.fetchInterceptionEnabled = false;
    this.rejectAllPending(new Error('CDP client closed'));
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
        setTimeout(resolve, 1000);
      });
    }
  }

  on(event: string, listener: EventListener): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  off(event: string, listener: EventListener): void {
    this.listeners.get(event)?.delete(listener);
  }

  onConsole(listener: ConsoleEventListener): void {
    this.on('Runtime.consoleAPICalled', (params) => {
      const levelRaw = String(params.type ?? 'log');
      const level =
        levelRaw === 'warning'
          ? 'warn'
          : levelRaw === 'error' || levelRaw === 'info' || levelRaw === 'debug' || levelRaw === 'log'
          ? levelRaw
          : 'log';
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map((a: Record<string, unknown>) => {
          if (a.value !== undefined) return String(a.value);
          if (a.description !== undefined) return String(a.description);
          return String(a.type ?? '');
        })
        .join(' ')
        .slice(0, 300);

      listener({ level, text, timestamp: Date.now() });
    });

    this.on('Runtime.exceptionThrown', (params) => {
      const details = (params.exceptionDetails ?? {}) as {
        text?: string;
        url?: string;
        exception?: { description?: string };
      };
      const text = (details.exception?.description || details.text || 'Uncaught exception').slice(0, 350);
      listener({
        level: 'exception',
        text,
        source: details.url,
        timestamp: Date.now(),
      });
    });
  }

  onNavigate(listener: () => void): void {
    this.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { parentId?: string } | undefined;
      if (!frame || !frame.parentId) {
        listener();
      }
    });
    this.on('Runtime.executionContextDestroyed', () => {
      listener();
    });
  }

  private emit(event: string, params: Record<string, unknown>): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(params);
      } catch {
        // Ignore listener errors so CDP loop stays healthy
      }
    }
  }

  private handleMessage(raw: string): void {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: number; message?: string; data?: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.error) {
        req.reject(
          new Error(
            `CDP ${req.method} failed (${msg.error.code ?? 'err'}): ${msg.error.message ?? 'unknown'}${
              msg.error.data ? ` — ${msg.error.data}` : ''
            }`
          )
        );
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    if (msg.method) {
      this.emit(msg.method, msg.params ?? {});
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<T> {
    if (!this.ws || !this._connected) {
      throw new Error(`CDP not connected (cannot call ${method})`);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async enableDomains(): Promise<void> {
    await Promise.all([this.send('Runtime.enable'), this.send('Page.enable')]);
  }

  async setIpcMocks(mocks: IpcMockRule[]): Promise<void> {
    this.ipcMocks = [...mocks];
    if (!this._connected) return;

    const hasTauriMocks = this.ipcMocks.some(
      (m) => !m.transport || m.transport === 'auto' || m.transport === 'tauri'
    );

    if (!hasTauriMocks) {
      if (this.fetchInterceptionEnabled) {
        await this.send('Fetch.disable').catch(() => {});
        this.fetchInterceptionEnabled = false;
      }
      return;
    }

    if (!this.fetchListenerAttached) {
      this.fetchListenerAttached = true;
      this.on('Fetch.requestPaused', (params) => {
        void this.handlePausedIpcRequest(params);
      });
    }

    if (!this.fetchInterceptionEnabled) {
      await this.send('Fetch.enable', {
        patterns: [
          { urlPattern: 'http://ipc.localhost/*', requestStage: 'Request' },
          { urlPattern: 'https://ipc.localhost/*', requestStage: 'Request' },
        ],
      }).catch(() => {});
      this.fetchInterceptionEnabled = true;
    }
  }

  private async handlePausedIpcRequest(params: Record<string, unknown>): Promise<void> {
    const requestId = String(params.requestId ?? '');
    if (!requestId) return;

    const req = (params.request ?? {}) as {
      url?: string;
      method?: string;
      postData?: string;
    };

    try {
      const method = (req.method ?? 'POST').toUpperCase();
      if (method === 'OPTIONS') {
        await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }

      const urlStr = req.url ?? '';
      const parsedUrl = new URL(urlStr);
      const cmd = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ''));

      let parsedArgs: unknown = undefined;
      if (req.postData) {
        try {
          parsedArgs = JSON.parse(req.postData);
        } catch {
          parsedArgs = undefined;
        }
      }

      const matchIdx = this.ipcMocks.findIndex((m) => {
        if (m.command !== cmd) return false;
        if (m.matchArgs && !matchSubset(parsedArgs, m.matchArgs)) return false;
        return true;
      });

      if (matchIdx === -1) {
        await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }

      const rule = this.ipcMocks[matchIdx];
      if (rule.once) {
        this.ipcMocks.splice(matchIdx, 1);
      }

      if (rule.delayMs && rule.delayMs > 0) {
        await new Promise((r) => setTimeout(r, rule.delayMs));
      }

      const bodyJson = JSON.stringify(rule.error ? rule.error : rule.response ?? null);
      const bodyBase64 = Buffer.from(bodyJson, 'utf8').toString('base64');

      await this.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: rule.error ? 400 : 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Access-Control-Expose-Headers', value: 'Tauri-Response' },
          { name: 'Tauri-Response', value: rule.error ? 'error' : 'ok' },
        ],
        body: bodyBase64,
      });
    } catch {
      await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  }

  async addInitScript(source: string): Promise<string> {
    const res = await this.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source,
    });
    return res.identifier;
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = true): Promise<T> {
    const res = await this.send<{
      result?: { type: string; value?: T; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string; value?: unknown };
      };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });

    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown JS evaluation exception';
      throw new Error(`Page evaluation error: ${detail}`);
    }

    return res.result?.value as T;
  }

  async dispatchMouseMove(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
  }

  async dispatchMouseClick(
    x: number,
    y: number,
    options: { button?: 'left' | 'right' | 'middle'; clickCount?: number } = {}
  ): Promise<void> {
    const button = options.button ?? 'left';
    const clickCount = options.clickCount ?? 1;
    const buttons = button === 'left' ? 1 : button === 'right' ? 2 : 4;

    const batch: Array<Promise<unknown>> = [
      this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
      }),
    ];
    for (let i = 1; i <= clickCount; i++) {
      batch.push(
        this.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button,
          buttons,
          clickCount: i,
        }),
        this.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button,
          buttons: 0,
          clickCount: i,
        })
      );
    }
    await Promise.all(batch);
  }

  async dispatchDragAndDrop(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps = 8
  ): Promise<void> {
    const numSteps = Math.max(4, steps);
    await Promise.all([
      this.dispatchMouseMove(fromX, fromY),
      this.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: fromX,
        y: fromY,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      }),
    ]);
    await new Promise((r) => setTimeout(r, 12));

    for (let i = 1; i <= numSteps; i++) {
      const t = i / numSteps;
      const cx = Math.round(fromX + (toX - fromX) * t);
      const cy = Math.round(fromY + (toY - fromY) * t);
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: cx,
        y: cy,
        button: 'left',
        buttons: 1,
      });
      await new Promise((r) => setTimeout(r, 6));
    }

    await new Promise((r) => setTimeout(r, 12));
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: toX,
      y: toY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async dispatchMouseWheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
  }

  async dispatchInsertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  async dispatchKey(
    key: string,
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>
  ): Promise<void> {
    const modifierMask = computeModifierBitmask(modifiers);
    const known = KEY_DEFINITIONS[key];

    if (known) {
      await Promise.all([
        this.send('Input.dispatchKeyEvent', {
          type: known.text && modifierMask === 0 ? 'keyDown' : 'rawKeyDown',
          key: known.key,
          code: known.code,
          windowsVirtualKeyCode: known.windowsVirtualKeyCode,
          nativeVirtualKeyCode: known.windowsVirtualKeyCode,
          modifiers: modifierMask,
          text: modifierMask === 0 ? known.text : undefined,
          unmodifiedText: modifierMask === 0 ? known.text : undefined,
        }),
        this.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: known.key,
          code: known.code,
          windowsVirtualKeyCode: known.windowsVirtualKeyCode,
          nativeVirtualKeyCode: known.windowsVirtualKeyCode,
          modifiers: modifierMask,
        }),
      ]);
      return;
    }

    if (key.length === 1) {
      const upper = key.toUpperCase();
      const vk = upper.charCodeAt(0);
      const code = /^[A-Z]$/.test(upper)
        ? `Key${upper}`
        : /^[0-9]$/.test(upper)
        ? `Digit${upper}`
        : undefined;

      await Promise.all([
        this.send('Input.dispatchKeyEvent', {
          type: modifierMask === 0 ? 'keyDown' : 'rawKeyDown',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          modifiers: modifierMask,
          text: modifierMask === 0 ? key : undefined,
          unmodifiedText: modifierMask === 0 ? key : undefined,
        }),
        this.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode: vk,
          nativeVirtualKeyCode: vk,
          modifiers: modifierMask,
        }),
      ]);
      return;
    }

    await this.dispatchInsertText(key);
  }

  async captureScreenshot(
    options: {
      format?: 'jpeg' | 'png' | 'webp';
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number; scale?: number };
    } = {}
  ): Promise<string> {
    const format = options.format ?? 'jpeg';
    const params: Record<string, unknown> = {
      format,
      fromSurface: true,
    };
    if (format !== 'png' && options.quality !== undefined) {
      params.quality = options.quality;
    }
    if (options.clip) {
      params.clip = {
        x: options.clip.x,
        y: options.clip.y,
        width: options.clip.width,
        height: options.clip.height,
        scale: options.clip.scale ?? 1,
      };
    }
    const res = await this.send<{ data: string }>('Page.captureScreenshot', params);
    return res.data;
  }

  async setViewport(config: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
  }): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: config.width,
      height: config.height,
      deviceScaleFactor: config.deviceScaleFactor ?? 1,
      mobile: false,
    });
  }

  async clearViewport(): Promise<void> {
    await this.send('Emulation.clearDeviceMetricsOverride');
  }

  async setEmulatedMedia(options: {
    colorScheme?: 'light' | 'dark' | 'no-preference';
    reducedMotion?: 'reduce' | 'no-preference';
  }): Promise<void> {
    const features: Array<{ name: string; value: string }> = [];
    if (options.colorScheme) {
      features.push({
        name: 'prefers-color-scheme',
        value: options.colorScheme === 'no-preference' ? '' : options.colorScheme,
      });
    }
    if (options.reducedMotion) {
      features.push({
        name: 'prefers-reduced-motion',
        value: options.reducedMotion === 'no-preference' ? '' : options.reducedMotion,
      });
    }
    await this.send('Emulation.setEmulatedMedia', { features });
  }
}
