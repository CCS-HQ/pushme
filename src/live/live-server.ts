import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { SessionManager } from '../session/session-manager.js';
import { PUSHME_VERSION } from '../version.js';
import { renderLiveViewerHtml } from './live-ui.js';
import { extractLogicalPageInfo, normalizePageSegment } from './page-tracker.js';
import { renderLiveReplayHtml, writeLiveReplayHtml } from './replay-export.js';
import type {
  LiveAgentMeta,
  LiveCursorPoint,
  LiveDiscoveredNavItem,
  LiveEvent,
  LiveHydratedState,
  LiveIngestMessage,
  LivePageCoverageEntry,
  LiveServerOptions,
  LiveSurfaceMeta,
  LiveSurfaceState,
  LiveSurfaceSwitchPayload,
  LiveTimelineFrame,
  LiveViewerServerMessage,
} from './types.js';
import type { ConsoleLogEntry, IpcTraceEntry, RawUiSnapshot } from '../types.js';

const ROLE_COLORS: Record<string, string> = {
  actuator: '#a855f7',
  healer: '#f59e0b',
  explorer: '#06b6d4',
  auditor: '#22c55e',
  inspector: '#38bdf8',
  agent: '#a855f7',
};

const SWARM_PALETTE = ['#a855f7', '#06b6d4', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8', '#84cc16', '#f97316'];
const CONTENTION_WINDOW_MS = 2000;

function buildSurfaceKey(sessionId: string, surface: LiveSurfaceMeta): string {
  if (surface.kind === 'web' && surface.url) {
    try {
      const parsed = new URL(surface.url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `web:${parsed.origin}${parsed.pathname}`;
      }
    } catch {}
  }
  return `${sessionId}:${surface.surfaceId}`;
}

function boxesOverlap(
  a?: { x: number; y: number; width: number; height: number },
  b?: { x: number; y: number; width: number; height: number }
): boolean {
  if (!a || !b) return false;
  const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return ox > 0 && oy > 0;
}

export class PushmeLiveServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxTimelineFrames: number;
  private readonly maxScreenshots: number;
  private readonly maxScreenshotBytes: number;
  private readonly startedAt = Date.now();
  private httpServer: http.Server | null = null;
  private viewerWss: WebSocketServer | null = null;
  private ingestWss: WebSocketServer | null = null;
  private viewerClients = new Set<WebSocket>();
  private ingestClients = new Set<WebSocket>();
  private ingestSocketAgents = new Map<WebSocket, Set<string>>();
  private boundPort = 0;
  private idleSinceAllAgentsLeft = false;

  private seq = 0;
  private screenshotSeq = 0;
  private screenshotTotalBytes = 0;
  private activeSurfaceKey: string | undefined;
  private agents = new Map<string, LiveAgentMeta>();
  private cursors = new Map<string, LiveCursorPoint>();
  private surfaces = new Map<string, LiveSurfaceState>();
  private timeline: LiveTimelineFrame[] = [];
  private screenshots = new Map<string, { data: Buffer; mimeType: string; bytes: number }>();
  private captureIdToFrame = new Map<string, { seq: number; surfaceKey: string }>();
  private pages = new Map<string, LivePageCoverageEntry>();
  private discoveredNav = new Map<string, LiveDiscoveredNavItem>();
  private currentPageBySurface = new Map<string, { pageKey: string; title: string }>();
  private attachedCleanups = new Set<() => void>();

  constructor(options: LiveServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 19888;
    this.maxTimelineFrames = options.maxTimelineFrames ?? 400;
    this.maxScreenshots = Math.max(1, options.maxScreenshots ?? 120);
    this.maxScreenshotBytes = Math.max(64 * 1024, options.maxScreenshotBytes ?? 48 * 1024 * 1024);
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

  get ingestUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws/ingest`;
  }

  get clientCount(): number {
    return this.viewerClients.size;
  }

  async start(): Promise<{ url: string; wsUrl: string; ingestUrl: string; port: number }> {
    if (this.httpServer) {
      return { url: this.url, wsUrl: this.wsUrl, ingestUrl: this.ingestUrl, port: this.boundPort };
    }

    const viewerWss = new WebSocketServer({ noServer: true });
    const ingestWss = new WebSocketServer({ noServer: true });
    this.viewerWss = viewerWss;
    this.ingestWss = ingestWss;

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

    ingestWss.on('connection', (ws) => {
      this.ingestClients.add(ws);
      const ownedAgents = new Set<string>();
      this.ingestSocketAgents.set(ws, ownedAgents);

      ws.on('message', (raw) => {
        let msg: LiveIngestMessage;
        try {
          msg = JSON.parse(raw.toString()) as LiveIngestMessage;
        } catch {
          return;
        }
        if (msg.type === 'register' && msg.agent?.agentId) {
          ownedAgents.add(msg.agent.agentId);
          this.registerAgent(msg.agent);
        } else if (msg.type === 'event' && msg.event) {
          if (msg.event.agent?.agentId) {
            ownedAgents.add(msg.event.agent.agentId);
          }
          this.ingestEvent(msg.event);
        } else if (msg.type === 'unregister' && msg.agentId) {
          ownedAgents.delete(msg.agentId);
          this.unregisterAgent(msg.agentId);
        }
      });

      const cleanupSocket = () => {
        this.ingestClients.delete(ws);
        const agents = this.ingestSocketAgents.get(ws);
        this.ingestSocketAgents.delete(ws);
        if (agents) {
          for (const agentId of agents) {
            this.unregisterAgent(agentId);
          }
        }
      };

      ws.on('close', cleanupSocket);
      ws.on('error', cleanupSocket);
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
      if (reqUrl.pathname === '/ws/ingest') {
        ingestWss.handleUpgrade(req, socket, head, (ws) => {
          ingestWss.emit('connection', ws, req);
        });
        return;
      }
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        this.viewerWss = null;
        this.ingestWss = null;
        viewerWss.close(() => {});
        ingestWss.close(() => {});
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
    return { url: this.url, wsUrl: this.wsUrl, ingestUrl: this.ingestUrl, port: this.boundPort };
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

    if (req.method === 'GET' && reqUrl.pathname === '/api/replay.json') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="pushme-replay.json"',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(this.getHydratedState('replay')));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname.startsWith('/api/screenshots/')) {
      const m = reqUrl.pathname.match(/^\/api\/screenshots\/([a-zA-Z0-9_-]+)$/);
      const entry = m ? this.screenshots.get(m[1]) : undefined;
      if (entry) {
        res.writeHead(200, {
          'Content-Type': entry.mimeType,
          'Content-Length': String(entry.bytes),
          'Cache-Control': 'private, max-age=3600',
        });
        res.end(entry.data);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Screenshot not found');
      }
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
          version: PUSHME_VERSION,
          pid: process.pid,
          startedAt: this.startedAt,
          url: this.url,
          ingestUrl: this.ingestUrl,
          clients: this.viewerClients.size,
          ingestClients: this.ingestClients.size,
          agents: this.agents.size,
          surfaces: this.surfaces.size,
          pages: this.pages.size,
          timelineLength: this.timeline.length,
          screenshots: this.screenshots.size,
          capabilities: {
            screenshots: true,
            clear: true,
          },
        })
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/clear') {
      this.resetState();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/pages') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(this.buildPagesSnapshot()));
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

  private resolveAgentColor(agent: LiveAgentMeta): string {
    const existing = this.agents.get(agent.agentId);
    if (existing?.color) return existing.color;
    const usedColors = new Set([...this.agents.values()].map((a) => a.color));
    if (agent.color && !usedColors.has(agent.color)) {
      return agent.color;
    }
    const free = SWARM_PALETTE.find((c) => !usedColors.has(c));
    return free ?? agent.color ?? SWARM_PALETTE[this.agents.size % SWARM_PALETTE.length];
  }

  resetState(): void {
    this.seq = 0;
    this.activeSurfaceKey = undefined;
    this.cursors.clear();
    this.surfaces.clear();
    this.timeline = [];
    this.pages.clear();
    this.discoveredNav.clear();
    this.currentPageBySurface.clear();
    this.screenshots.clear();
    this.screenshotTotalBytes = 0;
    this.captureIdToFrame.clear();
    this.idleSinceAllAgentsLeft = false;
    this.broadcast({
      type: 'init',
      state: this.getHydratedState('live'),
    });
  }

  registerAgent(agent: LiveAgentMeta): void {
    if (
      this.idleSinceAllAgentsLeft &&
      this.agents.size === 0 &&
      (this.timeline.length > 0 || this.surfaces.size > 0)
    ) {
      this.resetState();
    }
    this.idleSinceAllAgentsLeft = false;
    const color = this.resolveAgentColor(agent);
    this.agents.set(agent.agentId, { ...agent, color });
  }

  unregisterAgent(agentId: string): void {
    if (!this.agents.has(agentId)) return;
    this.agents.delete(agentId);
    for (const [key, cursor] of this.cursors.entries()) {
      if (cursor.agentId === agentId) {
        this.cursors.delete(key);
      }
    }
    if (this.agents.size === 0) {
      this.idleSinceAllAgentsLeft = true;
    }
    this.broadcast({ type: 'agent:left', agentId, timestamp: Date.now() });
  }

  private applyContention(surfaceKey: string, activeCursor: LiveCursorPoint): void {
    const contended: string[] = [];
    for (const other of this.cursors.values()) {
      if (other.agentId === activeCursor.agentId) continue;
      if (other.surfaceKey !== surfaceKey) continue;
      if (Math.abs(activeCursor.timestamp - other.timestamp) > CONTENTION_WINDOW_MS) continue;
      const sameRef = Boolean(activeCursor.ref && other.ref && activeCursor.ref === other.ref);
      const overlap = boxesOverlap(activeCursor.bbox, other.bbox);
      if (sameRef || overlap) {
        contended.push(other.agentId);
        const prevOther = other.contendedWith ?? [];
        if (!prevOther.includes(activeCursor.agentId)) {
          other.contendedWith = [...prevOther, activeCursor.agentId];
        }
      }
    }
    activeCursor.contendedWith = contended.length > 0 ? contended : undefined;
  }

  private deleteEphemeralScreenshot(id: string): void {
    const entry = this.screenshots.get(id);
    if (!entry) return;
    this.screenshots.delete(id);
    this.screenshotTotalBytes = Math.max(0, this.screenshotTotalBytes - entry.bytes);
    for (const frame of this.timeline) {
      if (frame.screenshotId === id) {
        delete frame.screenshotId;
      }
    }
    for (const surf of this.surfaces.values()) {
      if (surf.screenshotId === id) {
        delete surf.screenshotId;
      }
    }
  }

  private storeEphemeralScreenshot(base64: string, mimeType: string): string | null {
    const buf = Buffer.from(base64, 'base64');
    if (buf.length === 0 || buf.length > this.maxScreenshotBytes) {
      return null;
    }
    while (
      this.screenshots.size > 0 &&
      (this.screenshots.size >= this.maxScreenshots ||
        this.screenshotTotalBytes + buf.length > this.maxScreenshotBytes)
    ) {
      const oldestKey = this.screenshots.keys().next().value;
      if (!oldestKey) break;
      this.deleteEphemeralScreenshot(oldestKey);
    }
    const id = `ss-${++this.screenshotSeq}`;
    this.screenshots.set(id, { data: buf, mimeType, bytes: buf.length });
    this.screenshotTotalBytes += buf.length;
    return id;
  }

  ingestEvent(event: LiveEvent): void {
    const agentColor = this.resolveAgentColor(event.agent);
    const normalizedAgent: LiveAgentMeta = { ...event.agent, color: agentColor };
    this.agents.set(normalizedAgent.agentId, normalizedAgent);

    if (event.type === 'frame:screenshot') {
      const id = this.storeEphemeralScreenshot(event.screenshot.base64, event.screenshot.mimeType);
      if (!id) return;
      const mapped = this.captureIdToFrame.get(event.captureId);
      const fallbackSurfaceKey = buildSurfaceKey(normalizedAgent.sessionId, event.surface);
      let targetFrame: LiveTimelineFrame | undefined;
      if (mapped) {
        targetFrame = this.timeline.find((f) => f.seq === mapped.seq);
      }
      if (!targetFrame) {
        for (let i = this.timeline.length - 1; i >= 0; i--) {
          const candidate = this.timeline[i];
          if (
            candidate.surfaceKey === fallbackSurfaceKey &&
            (candidate.kind === 'snapshot' || candidate.kind === 'action:end')
          ) {
            targetFrame = candidate;
            break;
          }
        }
      }
      if (!targetFrame) {
        this.deleteEphemeralScreenshot(id);
        return;
      }
      targetFrame.screenshotId = id;
      const surf = this.surfaces.get(targetFrame.surfaceKey);
      if (surf) {
        let latestSnapshotSeq = targetFrame.seq;
        for (let i = this.timeline.length - 1; i >= 0; i--) {
          const item = this.timeline[i];
          if (item.surfaceKey === targetFrame.surfaceKey && item.snapshot) {
            latestSnapshotSeq = item.seq;
            break;
          }
        }
        if (targetFrame.seq >= latestSnapshotSeq || !surf.screenshotId) {
          surf.screenshotId = id;
        }
      }
      this.broadcast({
        type: 'frame:screenshot',
        seq: targetFrame.seq,
        surfaceKey: targetFrame.surfaceKey,
        screenshotId: id,
      });
      return;
    }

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
    const frameSeq = ++this.seq;

    if (event.type === 'snapshot:captured') {
      surf.snapshot = event.snapshot;
      surf.formatted = event.formatted;
      surf.diff = event.diff;
      surf.updatedAt = event.timestamp;
      const pageRef = this.recordSnapshotPage(surfaceKey, event.snapshot, frameSeq, event.timestamp);
      if (surf.uxReport && (!pageRef || surf.uxReportPageKey !== pageRef.pageKey)) {
        delete surf.uxReport;
        delete surf.uxReportPageKey;
      }
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'snapshot',
        summary: `Snapshot ${event.surface.title || event.surface.surfaceId} (${event.snapshot.stats.totalInteractive} controls)`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        snapshot: event.snapshot,
        formatted: event.formatted,
        diff: event.diff,
        pageKey: pageRef?.pageKey,
        pageTitle: pageRef?.title,
      };
    } else if (event.type === 'action:start') {
      const hasCoords = Boolean(event.center || event.bbox);
      if (hasCoords) {
        const x = event.center?.x ?? Math.round(event.bbox!.x + event.bbox!.width / 2);
        const y = event.center?.y ?? Math.round(event.bbox!.y + event.bbox!.height / 2);
        const roleColor = this.agents.size > 1 ? agentColor : ROLE_COLORS.actuator;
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
        this.applyContention(surfaceKey, cursor);
        this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      }
      const curPage = this.currentPageBySurface.get(surfaceKey);
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'action:start',
        summary: `${event.action} ${event.target ?? event.ref ?? ''}`.trim(),
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        ...(cursor ? { cursor } : {}),
        pageKey: curPage?.pageKey,
        pageTitle: curPage?.title,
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

      const hasCoords = Boolean(event.center || event.bbox);
      if (hasCoords) {
        const x = event.center?.x ?? Math.round(event.bbox!.x + event.bbox!.width / 2);
        const y = event.center?.y ?? Math.round(event.bbox!.y + event.bbox!.height / 2);
        const roleColor = this.agents.size > 1 ? agentColor : ROLE_COLORS.actuator;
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
        this.applyContention(surfaceKey, cursor);
        this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      }
      const summaryText = `${event.ok ? '✓' : '✗'} ${event.action} ${event.target ?? event.ref ?? ''}`.trim();
      const pageRef = this.recordSnapshotPage(surfaceKey, event.snapshot, frameSeq, event.timestamp, {
        isActionEnd: true,
        actionSummary: summaryText,
        newIpc: event.newIpc,
        newErrors: event.newErrors,
        ok: event.ok,
      });
      if (surf.uxReport && (!pageRef || surf.uxReportPageKey !== pageRef.pageKey)) {
        delete surf.uxReport;
        delete surf.uxReportPageKey;
      }
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'action:end',
        summary: summaryText,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        snapshot: event.snapshot,
        formatted: event.formatted,
        diff: event.diff,
        diffText: event.diffText,
        ...(cursor ? { cursor } : {}),
        newIpc: event.newIpc,
        newErrors: event.newErrors,
        pageKey: pageRef?.pageKey,
        pageTitle: pageRef?.title,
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
      this.applyContention(surfaceKey, cursor);
      this.cursors.set(`${cursor.agentId}:${cursor.role}`, cursor);
      const curPage = this.currentPageBySurface.get(surfaceKey);
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'cursor',
        summary: `[${event.role}] ${event.label ?? event.ref ?? ''}`.trim(),
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        cursor,
        pageKey: curPage?.pageKey,
        pageTitle: curPage?.title,
      };
    } else if (event.type === 'surface:switch') {
      surfaceSwitchPatch = event;
      const curPage = this.currentPageBySurface.get(surfaceKey);
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'surface:switch',
        summary: `Switch surface → [${event.toSurface.kind}] ${event.toSurface.title}`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.toSurface,
        pageKey: curPage?.pageKey,
        pageTitle: curPage?.title,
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
      const curPage = this.currentPageBySurface.get(surfaceKey);
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'flow:step',
        summary: `Step ${event.stepIndex}/${event.totalSteps} [${event.status}] ${event.name}`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        flowStep: flowStepPatch,
        pageKey: curPage?.pageKey,
        pageTitle: curPage?.title,
        ok: event.status !== 'failed',
        error: event.error,
      };
    } else if (event.type === 'audit:ux') {
      const curPage = this.currentPageBySurface.get(surfaceKey);
      surf.uxReport = event.report;
      surf.uxReportPageKey = curPage?.pageKey;
      surf.updatedAt = event.timestamp;
      if (curPage) {
        const entry = this.pages.get(curPage.pageKey);
        if (entry) {
          entry.uxScore = event.report.score;
          entry.layoutIssueCount = event.report.issues.length;
          entry.lastSeq = frameSeq;
          entry.lastSeenAt = event.timestamp;
        }
      }
      frame = {
        seq: frameSeq,
        timestamp: event.timestamp,
        kind: 'audit:ux',
        summary: `UX Audit: ${event.report.score}/100 (${event.report.issues.length} issues)`,
        surfaceKey,
        agent: normalizedAgent,
        surface: event.surface,
        uxReport: event.report,
        pageKey: curPage?.pageKey,
        pageTitle: curPage?.title,
      };
    }

    if (!frame) {
      this.seq--;
      return;
    }
    if ((event.type === 'snapshot:captured' || event.type === 'action:end') && event.captureId) {
      this.captureIdToFrame.set(event.captureId, { seq: frameSeq, surfaceKey });
      if (this.captureIdToFrame.size > this.maxTimelineFrames * 2) {
        const oldestCapture = this.captureIdToFrame.keys().next().value;
        if (oldestCapture) this.captureIdToFrame.delete(oldestCapture);
      }
    }
    this.timeline.push(frame);
    if (this.timeline.length > this.maxTimelineFrames) {
      const evicted = this.timeline.shift();
      if (evicted?.screenshotId) {
        const stillReferenced =
          this.timeline.some((f) => f.screenshotId === evicted.screenshotId) ||
          [...this.surfaces.values()].some((s) => s.screenshotId === evicted.screenshotId);
        if (!stillReferenced) {
          this.deleteEphemeralScreenshot(evicted.screenshotId);
        }
      }
    }

    const { pages, unvisitedNavItems } = this.buildPagesSnapshot();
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
        pages,
        unvisitedNavItems,
      },
    });
  }

  private recordSnapshotPage(
    surfaceKey: string,
    snapshot: RawUiSnapshot,
    frameSeq: number,
    timestamp: number,
    opts?: {
      isActionEnd?: boolean;
      actionSummary?: string;
      newIpc?: IpcTraceEntry[];
      newErrors?: ConsoleLogEntry[];
      ok?: boolean;
    }
  ): { pageKey: string; title: string } | null {
    const info = extractLogicalPageInfo(snapshot);
    if (info.isLoading) {
      return null;
    }

    const prevPage = this.currentPageBySurface.get(surfaceKey);
    let entry = this.pages.get(info.pageKey);
    const ipcDelta = opts?.newIpc?.length ?? 0;
    const errDelta =
      (opts?.newErrors?.length ?? 0) +
      (opts?.ok === false ? 1 : 0) +
      (opts?.newIpc?.filter((t) => t.status === 'error').length ?? 0);

    if (!entry) {
      entry = {
        pageKey: info.pageKey,
        title: info.title,
        segments: info.segments,
        depth: info.depth,
        route: info.route,
        surfaceKey,
        firstSeq: frameSeq,
        lastSeq: frameSeq,
        firstFrameIndex: -1,
        lastFrameIndex: -1,
        visitCount: 1,
        actionCount: opts?.isActionEnd ? 1 : 0,
        interactiveCount: snapshot.stats.totalInteractive,
        ipcCount: ipcDelta,
        errorCount: errDelta,
        layoutIssueCount: snapshot.layoutIssues.length,
        lastAction: opts?.actionSummary,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
      };
      this.pages.set(info.pageKey, entry);
    } else {
      if (prevPage?.pageKey !== info.pageKey) {
        entry.visitCount += 1;
      }
      if (info.title.length >= entry.title.length) {
        entry.title = info.title;
        entry.segments = info.segments;
      }
      entry.surfaceKey = surfaceKey;
      entry.lastSeq = frameSeq;
      entry.lastSeenAt = timestamp;
      entry.interactiveCount = snapshot.stats.totalInteractive;
      entry.layoutIssueCount = snapshot.layoutIssues.length;
      if (opts?.isActionEnd) {
        entry.actionCount += 1;
        entry.ipcCount += ipcDelta;
        entry.errorCount += errDelta;
        if (opts.actionSummary) entry.lastAction = opts.actionSummary;
      }
    }

    this.currentPageBySurface.set(surfaceKey, { pageKey: entry.pageKey, title: entry.title });

    for (const item of info.discoveredNavItems) {
      const parentNorm = item.parentTitle ? normalizePageSegment(item.parentTitle) : '';
      const navKey = `${item.kind}::${parentNorm}::${item.normalizedName}`;
      if (!this.discoveredNav.has(navKey)) {
        this.discoveredNav.set(navKey, {
          name: item.name,
          kind: item.kind,
          ...(item.parentTitle ? { parentTitle: item.parentTitle } : {}),
          visited: false,
        });
      }
    }

    for (const navItem of this.discoveredNav.values()) {
      const itemNorm = normalizePageSegment(navItem.name);
      const parentNorm = navItem.parentTitle ? normalizePageSegment(navItem.parentTitle) : undefined;
      let matched: LivePageCoverageEntry | undefined;
      for (const p of this.pages.values()) {
        const segNorms = p.segments.map(normalizePageSegment);
        const hasItem = segNorms.includes(itemNorm);
        if (!hasItem) continue;
        if (parentNorm && !segNorms.includes(parentNorm)) continue;
        matched = p;
        break;
      }
      navItem.visited = Boolean(matched);
      navItem.pageKey = matched?.pageKey;
    }

    return { pageKey: entry.pageKey, title: entry.title };
  }

  private buildPagesSnapshot(): {
    pages: LivePageCoverageEntry[];
    unvisitedNavItems: LiveDiscoveredNavItem[];
  } {
    const pages = [...this.pages.values()]
      .sort((a, b) => a.firstSeq - b.firstSeq)
      .map((entry) => {
        let firstFrameIndex = -1;
        let lastFrameIndex = -1;
        let lastSnapshotIndex = -1;
        for (let i = 0; i < this.timeline.length; i++) {
          const f = this.timeline[i];
          if (f.pageKey === entry.pageKey) {
            if (firstFrameIndex === -1) firstFrameIndex = i;
            lastFrameIndex = i;
            if (f.snapshot) lastSnapshotIndex = i;
          }
        }
        return {
          ...entry,
          firstFrameIndex,
          lastFrameIndex: lastSnapshotIndex >= 0 ? lastSnapshotIndex : lastFrameIndex,
        };
      });

    const unvisitedNavItems = [...this.discoveredNav.values()]
      .filter((item) => !item.visited)
      .map((item) => ({ ...item }));

    return { pages, unvisitedNavItems };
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
    for (const [k, v] of this.surfaces.entries()) {
      if (mode === 'replay' && v.screenshotId !== undefined) {
        const { screenshotId: _omitted, ...cleanSurface } = v;
        surfacesObj[k] = cleanSurface;
      } else {
        surfacesObj[k] = v;
      }
    }
    const cursorsObj: Record<string, LiveCursorPoint> = {};
    for (const [k, v] of this.cursors.entries()) cursorsObj[k] = v;
    const { pages, unvisitedNavItems } = this.buildPagesSnapshot();
    const timeline =
      mode === 'replay'
        ? this.timeline.map((f) => {
            if (f.screenshotId === undefined) return f;
            const { screenshotId: _omitted, ...cleanFrame } = f;
            return cleanFrame;
          })
        : [...this.timeline];
    return {
      mode,
      exportedAt: mode === 'replay' ? new Date().toISOString() : undefined,
      serverUrl: this.boundPort ? this.url : undefined,
      activeSurfaceKey: this.activeSurfaceKey,
      agents: [...this.agents.values()],
      cursors: cursorsObj,
      surfaces: surfacesObj,
      timeline,
      pages,
      unvisitedNavItems,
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

    for (const ws of [...this.ingestClients]) {
      try {
        ws.terminate();
      } catch {}
    }
    this.ingestClients.clear();
    this.ingestSocketAgents.clear();

    const closeWithTimeout = (fn: (done: () => void) => void): Promise<void> =>
      new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 1000);
        timer.unref?.();
        try {
          fn(finish);
        } catch {
          finish();
        }
      });

    if (this.viewerWss) {
      const wss = this.viewerWss;
      this.viewerWss = null;
      await closeWithTimeout((done) => wss.close(done));
    }

    if (this.ingestWss) {
      const wss = this.ingestWss;
      this.ingestWss = null;
      await closeWithTimeout((done) => wss.close(done));
    }

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      try {
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      } catch {}
      await closeWithTimeout((done) => server.close(done));
    }
    this.screenshots.clear();
    this.screenshotTotalBytes = 0;
    this.captureIdToFrame.clear();
    this.boundPort = 0;
  }
}
