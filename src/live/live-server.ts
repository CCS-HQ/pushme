import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { SessionManager } from '../session/session-manager.js';
import { renderLiveViewerHtml } from './live-ui.js';
import { renderLiveReplayHtml, writeLiveReplayHtml } from './replay-export.js';
import type {
  LiveAgentMeta,
  LiveCursorPoint,
  LiveEvent,
  LiveHydratedState,
  LiveServerOptions,
  LiveSurfaceMeta,
  LiveSurfaceState,
  LiveSurfaceSwitchPayload,
  LiveTimelineFrame,
  LiveViewerServerMessage,
} from './types.js';

const ROLE_COLORS: Record<string, string> = {
  actuator: '#a855f7',
  healer: '#f59e0b',
  explorer: '#06b6d4',
  auditor: '#22c55e',
  inspector: '#38bdf8',
  agent: '#a855f7',
};

const SWARM_PALETTE = ['#a855f7', '#06b6d4', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8', '#84cc16', '#f97316'];

function buildSurfaceKey(sessionId: string, surface: LiveSurfaceMeta): string {
  return `${sessionId}:${surface.surfaceId}`;
}

export class PushmeLiveServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxTimelineFrames: number;
  private httpServer: http.Server | null = null;
  private viewerWss: WebSocketServer | null = null;
  private viewerClients = new Set<WebSocket>();
  private boundPort = 0;

  private seq = 0;
  private activeSurfaceKey: string | undefined;
  private agents = new Map<string, LiveAgentMeta>();
  private cursors = new Map<string, LiveCursorPoint>();
  private surfaces = new Map<string, LiveSurfaceState>();
  private timeline: LiveTimelineFrame[] = [];
  private attachedCleanups = new Set<() => void>();

  constructor(options: LiveServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 19888;
    this.maxTimelineFrames = options.maxTimelineFrames ?? 120;
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  get clientCount(): number {
    return this.viewerClients.size;
  }

  async start(): Promise<{ url: string; wsUrl: string; port: number }> {
    if (this.httpServer) {
      return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort };
    }

    const viewerWss = new WebSocketServer({ noServer: true });
    this.viewerWss = viewerWss;

    viewerWss.on('connection', (ws) => {
      this.viewerClients.add(ws);
      const initMsg: LiveViewerServerMessage = {
        type: 'init',
        state: this.getHydratedState(),
      };
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(initMsg));
      }
      ws.on('close', () => {
        this.viewerClients.delete(ws);
      });
      ws.on('error', () => {
        this.viewerClients.delete(ws);
      });
    });

    const server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    server.on('upgrade', (req, socket, head) => {
      const reqUrl = new URL(req.url ?? '/', `http://${this.host}`);
      if (reqUrl.pathname === '/ws') {
        viewerWss.handleUpgrade(req, socket, head, (ws) => {
          viewerWss.emit('connection', ws, req);
        });
        return;
      }
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? this.requestedPort;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, this.host);
    });

    this.httpServer = server;
    return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort };
  }

  protected handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const reqUrl = new URL(req.url ?? '/', `http://${this.host}`);
    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const html = renderLiveViewerHtml({ mode: 'live', enableExport: true });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/export.html') {
      const html = renderLiveReplayHtml(this.getHydratedState('replay'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': 'attachment; filename="pushme-replay.html"',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          ok: true,
          url: this.url,
          clients: this.viewerClients.size,
          agents: this.agents.size,
          surfaces: this.surfaces.size,
          timelineLength: this.timeline.length,
        })
      );
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(this.getHydratedState()));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }

  attachSession(session: SessionManager): { detach: () => void } {
    if (this.boundPort > 0) {
      session.configureLive({
        enabled: true,
        includeTreeBbox: true,
        liveUrl: this.url,
      });
    } else {
      session.configureLive({
        enabled: true,
        includeTreeBbox: true,
      });
    }
    const agent = session.getLiveAgentMeta('agent');
    this.registerAgent(agent);

    const unsub = session.onLiveEvent((ev) => {
      this.ingestEvent(ev);
    });

    const detach = () => {
      unsub();
      this.attachedCleanups.delete(detach);
    };
    this.attachedCleanups.add(detach);
    return { detach };
  }

  registerAgent(agent: LiveAgentMeta): void {
    const color = agent.color || SWARM_PALETTE[this.agents.size % SWARM_PALETTE.length];
    this.agents.set(agent.agentId, { ...agent, color });
  }

  unregisterAgent(agentId: string): void {
    this.agents.delete(agentId);
    for (const [key, cursor] of this.cursors.entries()) {
      if (cursor.agentId === agentId) {
        this.cursors.delete(key);
      }
    }
    this.broadcast({ type: 'agent:left', agentId, timestamp: Date.now() });
  }

  ingestEvent(event: LiveEvent): void {
    const existingAgent = this.agents.get(event.agent.agentId);
    const agentColor = existingAgent?.color ?? event.agent.color ?? SWARM_PALETTE[this.agents.size % SWARM_PALETTE.length];
    const normalizedAgent: LiveAgentMeta = { ...event.agent, color: agentColor };
    this.agents.set(normalizedAgent.agentId, normalizedAgent);

    if (event.type === 'session:status') {
      if (event.surface) {
        const sk = buildSurfaceKey(normalizedAgent.sessionId, event.surface);
        this.ensureSurfaceState(sk, event.surface, event.timestamp);
        this.activeSurfaceKey = sk;
      }
      return;
    }

    if (event.type === 'diagnostics:update') {
      const sk = buildSurfaceKey(normalizedAgent.sessionId, event.surface);
      const surf = this.ensureSurfaceState(sk, event.surface, event.timestamp);
      surf.ipcTraces = event.ipcTraces.slice(-80);
      surf.consoleLogs = event.consoleLogs.slice(-80);
      surf.updatedAt = event.timestamp;
      return;
    }

    const eventSurface = event.type === 'surface:switch' ? event.toSurface : event.surface;
    const surfaceKey = buildSurfaceKey(normalizedAgent.sessionId, eventSurface);
    const surf = this.ensureSurfaceState(surfaceKey, eventSurface, event.timestamp);
    this.activeSurfaceKey = surfaceKey;

    let frame: LiveTimelineFrame | null = null;
    let cursor: LiveCursorPoint | undefined;
    let flowStepPatch: LiveTimelineFrame['flowStep'] | undefined;
    let surfaceSwitchPatch: LiveSurfaceSwitchPayload | undefined;

    if (event.type === 'snapshot:captured') {
      surf.snapshot = event.snapshot;
      surf.formatted = event.formatted;
      surf.diff = event.diff;
      surf.updatedAt = event.timestamp;
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'snapshot',
        summary: `Snapshot ${event.surface.title || event.surface.surfaceId} (${event.snapshot.stats.totalInteractive} controls)`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        snapshot: event.snapshot,
        formatted: event.formatted,
        diff: event.diff,
      };
    } else if (event.type === 'action:start') {
      const x = event.center?.x ?? (event.bbox ? Math.round(event.bbox.x + event.bbox.width / 2) : 0);
      const y = event.center?.y ?? (event.bbox ? Math.round(event.bbox.y + event.bbox.height / 2) : 0);
      const roleColor = ROLE_COLORS.actuator;
      cursor = {
        x,
        y,
        bbox: event.bbox,
        ref: event.ref,
        label: event.target ?? event.action,
        action: event.action,
        role: 'actuator',
        agentId: normalizedAgent.agentId,
        agentLabel: normalizedAgent.label,
        color: roleColor,
        status: 'acting',
        fromPoint: event.fromCenter,
        textPreview:
          event.value !== undefined || event.text !== undefined
            ? { before: event.beforeValue, input: event.value ?? event.text }
            : undefined,
        surfaceId: event.surface.surfaceId,
        surfaceKey,
        timestamp: event.timestamp,
      };
      this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'action:start',
        summary: `${event.action} ${event.target ?? event.ref ?? ''}`.trim(),
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        cursor,
      };
    } else if (event.type === 'action:end') {
      surf.snapshot = event.snapshot;
      surf.formatted = event.formatted;
      surf.diff = event.diff;
      surf.diffText = event.diffText;
      if (event.newIpc.length > 0) {
        surf.ipcTraces = [...surf.ipcTraces, ...event.newIpc].slice(-80);
      }
      if (event.newErrors.length > 0) {
        surf.consoleLogs = [...surf.consoleLogs, ...event.newErrors].slice(-80);
      }
      surf.updatedAt = event.timestamp;

      const x = event.center?.x ?? (event.bbox ? Math.round(event.bbox.x + event.bbox.width / 2) : 0);
      const y = event.center?.y ?? (event.bbox ? Math.round(event.bbox.y + event.bbox.height / 2) : 0);
      cursor = {
        x,
        y,
        bbox: event.bbox,
        ref: event.ref,
        label: event.target ?? event.action,
        action: event.action,
        role: 'actuator',
        agentId: normalizedAgent.agentId,
        agentLabel: normalizedAgent.label,
        color: ROLE_COLORS.actuator,
        status: event.ok ? 'ok' : 'error',
        detail: event.error ?? event.warning,
        textPreview:
          event.afterValue !== undefined || event.beforeValue !== undefined
            ? { before: event.beforeValue, after: event.afterValue }
            : undefined,
        surfaceId: event.surface.surfaceId,
        surfaceKey,
        timestamp: event.timestamp,
      };
      this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'action:end',
        summary: `${event.ok ? '✓' : '✗'} ${event.action} ${event.target ?? event.ref ?? ''}`.trim(),
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        snapshot: event.snapshot,
        formatted: event.formatted,
        diff: event.diff,
        diffText: event.diffText,
        cursor,
        newIpc: event.newIpc,
        newErrors: event.newErrors,
        ok: event.ok,
        error: event.error,
      };
    } else if (event.type === 'cursor:activity') {
      const x = event.center?.x ?? (event.bbox ? Math.round(event.bbox.x + event.bbox.width / 2) : 0);
      const y = event.center?.y ?? (event.bbox ? Math.round(event.bbox.y + event.bbox.height / 2) : 0);
      cursor = {
        x,
        y,
        bbox: event.bbox,
        ref: event.ref,
        label: event.label,
        role: event.role,
        agentId: normalizedAgent.agentId,
        agentLabel: `${normalizedAgent.label} (${event.role})`,
        color: ROLE_COLORS[event.role] ?? agentColor,
        status: event.status,
        detail: event.detail,
        surfaceId: event.surface.surfaceId,
        surfaceKey,
        timestamp: event.timestamp,
      };
      this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'cursor',
        summary: `[${event.role}] ${event.label ?? event.ref ?? ''}`.trim(),
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        cursor,
      };
    } else if (event.type === 'surface:switch') {
      surfaceSwitchPatch = event;
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'surface:switch',
        summary: `Switch surface → [${event.toSurface.kind}] ${event.toSurface.title}`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.toSurface,
      };
    } else if (event.type === 'flow:step') {
      flowStepPatch = {
        flowName: event.flowName,
        stepIndex: event.stepIndex,
        totalSteps: event.totalSteps,
        action: event.action,
        name: event.name,
        status: event.status,
        durationMs: event.durationMs,
        error: event.error,
      };
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'flow:step',
        summary: `Step ${event.stepIndex}/${event.totalSteps} [${event.status}] ${event.name}`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        flowStep: flowStepPatch,
        ok: event.status !== 'failed',
        error: event.error,
      };
    } else if (event.type === 'audit:ux') {
      surf.uxReport = event.report;
      surf.updatedAt = event.timestamp;
      frame = {
        seq: ++this.seq,
        timestamp: event.timestamp,
        kind: 'audit:ux',
        summary: `UX Audit: ${event.report.score}/100 (${event.report.issues.length} issues)`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        uxReport: event.report,
      };
    }

    if (!frame) return;
    this.timeline.push(frame);
    if (this.timeline.length > this.maxTimelineFrames) {
      this.timeline.shift();
    }

    this.broadcast({
      type: 'frame',
      frame,
      statePatch: {
        surfaceState: surf,
        cursor,
        activeSurfaceKey: this.activeSurfaceKey,
        agent: normalizedAgent,
        flowStep: event.type === 'flow:step' ? event : undefined,
        surfaceSwitch: surfaceSwitchPatch,
      },
    });
  }

  private ensureSurfaceState(surfaceKey: string, surface: LiveSurfaceMeta, timestamp: number): LiveSurfaceState {
    let existing = this.surfaces.get(surfaceKey);
    if (!existing) {
      existing = {
        surfaceKey,
        surface,
        ipcTraces: [],
        consoleLogs: [],
        updatedAt: timestamp,
      };
      this.surfaces.set(surfaceKey, existing);
    } else {
      existing.surface = surface;
      existing.updatedAt = timestamp;
    }
    return existing;
  }

  getHydratedState(mode: 'live' | 'replay' = 'live'): LiveHydratedState {
    const surfacesObj: Record<string, LiveSurfaceState> = {};
    for (const [k, v] of this.surfaces.entries()) surfacesObj[k] = v;
    const cursorsObj: Record<string, LiveCursorPoint> = {};
    for (const [k, v] of this.cursors.entries()) cursorsObj[k] = v;
    return {
      mode,
      exportedAt: mode === 'replay' ? new Date().toISOString() : undefined,
      serverUrl: this.boundPort ? this.url : undefined,
      activeSurfaceKey: this.activeSurfaceKey,
      agents: [...this.agents.values()],
      cursors: cursorsObj,
      surfaces: surfacesObj,
      timeline: [...this.timeline],
    };
  }

  private broadcast(msg: LiveViewerServerMessage): void {
    if (this.viewerClients.size === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of this.viewerClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload);
        } catch {}
      }
    }
  }

  async exportReplayToFile(filePath: string, title?: string): Promise<string> {
    return await writeLiveReplayHtml(filePath, this.getHydratedState('replay'), title);
  }

  async close(): Promise<void> {
    for (const cleanup of [...this.attachedCleanups]) {
      cleanup();
    }
    this.attachedCleanups.clear();

    for (const ws of [...this.viewerClients]) {
      try {
        ws.terminate();
      } catch {}
    }
    this.viewerClients.clear();

    if (this.viewerWss) {
      const wss = this.viewerWss;
      this.viewerWss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      try {
        server.closeAllConnections?.();
      } catch {}
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.boundPort = 0;
  }
}
