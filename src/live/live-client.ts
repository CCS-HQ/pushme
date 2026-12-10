import { WebSocket } from 'ws';
import type { SessionManager } from '../session/session-manager.js';
import type { LiveIngestMessage } from './types.js';

export function normalizeIngestWsUrl(rawUrl: string): string {
  let trimmed = rawUrl.trim();
  if (!/^[a-zA-Z]+:\/\//.test(trimmed)) {
    trimmed = `ws://${trimmed}`;
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';

  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/ws/ingest';
  } else if (!parsed.pathname.endsWith('/ws/ingest')) {
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/ws/ingest`;
  }
  return parsed.toString();
}

export interface LiveHubClientOptions {
  agentId?: string;
  agentLabel?: string;
  color?: string;
  connectTimeoutMs?: number;
  onDisconnect?: () => void;
}

export class LiveHubClient {
  readonly wsUrl: string;
  private readonly options: LiveHubClientOptions;
  private ws: WebSocket | null = null;
  private connected = false;
  private closed = false;
  private queue: string[] = [];
  private attachedAgentIds = new Set<string>();
  private cleanups = new Set<() => void>();

  constructor(hubUrl: string, options: LiveHubClientOptions = {}) {
    this.wsUrl = normalizeIngestWsUrl(hubUrl);
    this.options = options;
  }

  get isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<boolean> {
    if (this.closed) return false;
    if (this.isConnected) return true;

    const timeoutMs = this.options.connectTimeoutMs ?? 4000;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.wsUrl);
      } catch (err) {
        console.error(
          `[pushme-live] Failed to initialize hub connection (${this.wsUrl}):`,
          err instanceof Error ? err.message : err
        );
        finish(false);
        return;
      }

      const timer = setTimeout(() => {
        console.error(`[pushme-live] Timed out connecting to hub ${this.wsUrl}`);
        try {
          ws.terminate();
        } catch {}
        finish(false);
      }, timeoutMs);
      timer.unref();

      ws.once('open', () => {
        if (this.closed) {
          try {
            ws.close();
          } catch {}
          finish(false);
          return;
        }
        this.ws = ws;
        this.connected = true;
        this.flushQueue();
        finish(true);
      });

      ws.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        if (this.ws === ws) this.ws = null;
        if (!this.closed && wasConnected) {
          try {
            this.options.onDisconnect?.();
          } catch {}
        }
      });

      ws.on('error', (err) => {
        this.connected = false;
        if (!settled) {
          console.error(`[pushme-live] Hub connection warning (${this.wsUrl}): ${err.message}`);
          finish(false);
        }
      });
    });
  }

  private sendMessage(msg: LiveIngestMessage): void {
    if (this.closed) return;
    const raw = JSON.stringify(msg);
    if (this.isConnected && this.ws) {
      try {
        this.ws.send(raw);
        return;
      } catch {}
    }
    this.queue.push(raw);
    if (this.queue.length > 60) {
      this.queue.shift();
    }
  }

  private flushQueue(): void {
    if (!this.isConnected || !this.ws) return;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      try {
        this.ws.send(next);
      } catch {
        break;
      }
    }
  }

  attachSession(session: SessionManager): { detach: () => void } {
    const httpBase = this.wsUrl
      .replace(/^ws:/i, 'http:')
      .replace(/^wss:/i, 'https:')
      .replace(/\/ws\/ingest\/?$/i, '');

    session.configureLive({
      enabled: true,
      includeTreeBbox: true,
      agentId: this.options.agentId,
      agentLabel: this.options.agentLabel,
      color: this.options.color,
      liveUrl: httpBase,
    });

    const agent = session.getLiveAgentMeta('agent');
    this.attachedAgentIds.add(agent.agentId);
    this.sendMessage({ type: 'register', agent });

    const unsub = session.onLiveEvent((event) => {
      this.sendMessage({ type: 'event', event });
    });

    const detach = () => {
      unsub();
      this.cleanups.delete(detach);
      if (this.attachedAgentIds.has(agent.agentId)) {
        this.attachedAgentIds.delete(agent.agentId);
        this.sendMessage({ type: 'unregister', agentId: agent.agentId });
      }
    };
    this.cleanups.add(detach);
    return { detach };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    for (const detach of [...this.cleanups]) {
      detach();
    }
    this.cleanups.clear();

    if (this.isConnected && this.ws) {
      this.flushQueue();
      const ws = this.ws;
      this.closed = true;
      this.connected = false;
      this.ws = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            ws.terminate();
          } catch {}
          resolve();
        }, 250);
        timer.unref();
        ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ws.close();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    } else {
      this.closed = true;
      this.connected = false;
      if (this.ws) {
        try {
          this.ws.terminate();
        } catch {}
        this.ws = null;
      }
    }
    this.queue = [];
  }
}
