import WebSocket from 'ws';
import type { PageTransport } from '../cdp/transport.js';

interface BridgePending {
  method: string;
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeWindowInfo {
  label: string;
  title: string;
  url: string;
  visible: boolean;
  focused: boolean;
}

export class BridgeClient implements PageTransport {
  readonly kind = 'bridge' as const;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, BridgePending>();
  private _connected = false;
  private _wsUrl: string;
  private _windowLabel: string;

  constructor(wsUrl = 'ws://127.0.0.1:19876', windowLabel = 'main') {
    this._wsUrl = wsUrl;
    this._windowLabel = windowLabel;
  }

  get connected(): boolean {
    return this._connected;
  }

  get wsUrl(): string {
    return this._wsUrl;
  }

  get windowLabel(): string {
    return this._windowLabel;
  }

  setWindowLabel(label: string): void {
    this._windowLabel = label;
  }

  async connect(timeoutMs = 10_000): Promise<void> {
    if (this._connected) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this._wsUrl, { perMessageDeflate: false });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`Bridge WebSocket connect timed out after ${timeoutMs}ms (${this._wsUrl})`));
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this._connected = true;
        resolve();
      });

      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Bridge WebSocket error: ${err.message}`));
      });

      ws.on('message', (data) => {
        this.handleMessage(data.toString('utf8'));
      });

      ws.on('close', () => {
        this._connected = false;
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(new Error('Bridge WebSocket closed'));
          this.pending.delete(id);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    this._connected = false;
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error('Bridge client closed'));
      this.pending.delete(id);
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
        setTimeout(resolve, 1000);
      });
    }
  }

  private handleMessage(raw: string): void {
    let msg: { id?: number; ok?: boolean; result?: unknown; error?: string };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    clearTimeout(req.timer);
    if (msg.ok === false || msg.error) {
      req.reject(new Error(`Bridge ${req.method} error: ${msg.error ?? 'unknown'}`));
    } else {
      req.resolve(msg.result);
    }
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<T> {
    if (!this.ws || !this._connected) {
      throw new Error(`Bridge not connected (cannot call ${method})`);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bridge ${method} timed out after ${timeoutMs}ms`));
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

  async ping(): Promise<{ version: string; platform: string }> {
    return await this.request('ping');
  }

  async listWindows(): Promise<BridgeWindowInfo[]> {
    return await this.request<BridgeWindowInfo[]>('window_list');
  }

  async focusWindow(label: string): Promise<void> {
    await this.request('window_focus', { window: label });
    this._windowLabel = label;
  }

  async enableDomains(): Promise<void> {
    await this.ping();
  }

  async addInitScript(source: string): Promise<string> {
    await this.request('set_init_script', { source }).catch(() => {});
    return 'bridge-init';
  }

  async evaluate<T = unknown>(expression: string, _awaitPromise = true): Promise<T> {
    return await this.request<T>('eval', {
      window: this._windowLabel,
      expression,
    });
  }

  async dispatchMouseMove(x: number, y: number): Promise<void> {
    await this.evaluate(`window.__PUSHME__.dispatchDomMouse('mousemove', ${x}, ${y})`, false);
  }

  async dispatchMouseClick(
    x: number,
    y: number,
    options: { button?: 'left' | 'right' | 'middle'; clickCount?: number } = {}
  ): Promise<void> {
    const btn = JSON.stringify(options.button ?? 'left');
    const cnt = options.clickCount ?? 1;
    await this.evaluate(
      `window.__PUSHME__.dispatchDomMouse('mousemove', ${x}, ${y}, ${btn}, ${cnt});` +
        `window.__PUSHME__.dispatchDomMouse('mousedown', ${x}, ${y}, ${btn}, ${cnt});` +
        `window.__PUSHME__.dispatchDomMouse('mouseup', ${x}, ${y}, ${btn}, ${cnt});`,
      false
    );
  }

  async dispatchDragAndDrop(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps = 10
  ): Promise<void> {
    await this.evaluate(
      `window.__PUSHME__.dispatchDomMouse('mousemove', ${fromX}, ${fromY}, 'left', 1);` +
        `window.__PUSHME__.dispatchDomMouse('mousedown', ${fromX}, ${fromY}, 'left', 1);`,
      false
    );
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cx = Math.round(fromX + (toX - fromX) * t);
      const cy = Math.round(fromY + (toY - fromY) * t);
      await this.evaluate(
        `window.__PUSHME__.dispatchDomMouse('mousemove', ${cx}, ${cy}, 'left', 1);`,
        false
      );
      await new Promise((r) => setTimeout(r, 15));
    }
    await this.evaluate(
      `window.__PUSHME__.dispatchDomMouse('mouseup', ${toX}, ${toY}, 'left', 1);`,
      false
    );
  }

  async dispatchMouseWheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.evaluate(
      `(() => { const el = document.elementFromPoint(${x}, ${y}) || document.scrollingElement || document.documentElement; el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: ${deltaX}, deltaY: ${deltaY}, clientX: ${x}, clientY: ${y} })); })()`,
      false
    );
  }

  async dispatchInsertText(text: string): Promise<void> {
    await this.evaluate(`window.__PUSHME__.insertDomText(${JSON.stringify(text)})`, false);
  }

  async dispatchKey(
    key: string,
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>
  ): Promise<void> {
    await this.evaluate(
      `window.__PUSHME__.dispatchDomKey(${JSON.stringify(key)}, ${JSON.stringify(modifiers ?? [])})`,
      false
    );
  }
}
